"""
GearCargo - Calendar Sync Service
Supports: Nextcloud, Baikal, Radicale, Generic CalDAV
"""

from datetime import datetime, timedelta, timezone
from flask import current_app
from typing import Optional, Dict, List, Any, Tuple
import logging
import ipaddress
import socket
from urllib.parse import urlparse, urlunparse
import caldav
import requests
from requests.adapters import HTTPAdapter
from icalendar import Calendar, Event, Alarm
import uuid
from app.services.calendar_outbox import (
    OUTCOME_ALREADY_APPLIED, OUTCOME_ALREADY_PENDING, OUTCOME_INELIGIBLE, OUTCOME_NO_DESTINATION, OUTCOME_QUEUED,
)

logger = logging.getLogger(__name__)


# ============================================================
# CALENDAR PROVIDERS CONFIGURATION
# ============================================================

# Google's CalDAV service accepts OAuth 2.0 only and answers a password with 401,
# so it is no longer offered. A source saved under it earlier is kept as it is.
RETIRED_PROVIDERS = frozenset({'google'})

CALENDAR_PROVIDERS = {
    'nextcloud': {
        'name': 'Nextcloud',
        'caldav_url': '{server}/remote.php/dav/calendars/{username}/',
        'requires_oauth': False,
        'help_url': 'https://docs.nextcloud.com/server/latest/user_manual/en/groupware/calendar.html',
        'setup_guide': '''
            <h4>Nextcloud Calendar Setup</h4>
            <ol>
                <li>Log in to your Nextcloud instance</li>
                <li>Go to Settings → Security</li>
                <li>Create a new App Password for "GearCargo"</li>
                <li>Enter your Nextcloud server URL (e.g., https://cloud.example.com)</li>
                <li>Use your Nextcloud username</li>
                <li>Use the generated app password</li>
            </ol>
            <p><strong>CalDAV URL format:</strong> https://your-server/remote.php/dav/calendars/username/</p>
        '''
    },
    'baikal': {
        'name': 'Baïkal',
        'caldav_url': '{server}/dav.php/calendars/{username}/',
        'requires_oauth': False,
        'help_url': 'https://sabre.io/baikal/',
        'setup_guide': '''
            <h4>Baïkal Calendar Setup</h4>
            <ol>
                <li>Log in to your Baïkal admin panel</li>
                <li>Create a user if you haven't already</li>
                <li>Note your Baïkal server URL</li>
                <li>Enter your Baïkal username and password</li>
            </ol>
            <p><strong>CalDAV URL format:</strong> https://your-server/dav.php/calendars/username/</p>
        '''
    },
    'radicale': {
        'name': 'Radicale',
        'caldav_url': '{server}/{username}/',
        'requires_oauth': False,
        'help_url': 'https://radicale.org/v3.html',
        'setup_guide': '''
            <h4>Radicale Calendar Setup</h4>
            <ol>
                <li>Ensure Radicale is running on your server</li>
                <li>Enter your Radicale server URL (e.g., https://cal.example.com)</li>
                <li>Enter your Radicale username and password</li>
                <li>The calendar will be auto-created if it doesn't exist</li>
            </ol>
            <p><strong>CalDAV URL format:</strong> https://your-server/username/</p>
        '''
    },
    'caldav': {
        'name': 'Generic CalDAV',
        'caldav_url': '',
        'requires_oauth': False,
        'help_url': '',
        'setup_guide': '''
            <h4>Generic CalDAV Setup</h4>
            <ol>
                <li>Find your CalDAV server URL from your provider</li>
                <li>Enter the full CalDAV URL to your calendar</li>
                <li>Enter your username and password</li>
                <li>Test the connection to verify settings</li>
            </ol>
            <p><strong>Common CalDAV URL patterns:</strong></p>
            <ul>
                <li>Fastmail: https://caldav.fastmail.com/dav/calendars/user/{email}/</li>
                <li>iCloud: https://caldav.icloud.com/</li>
                <li>Synology: https://your-nas:5001/caldav/username/</li>
            </ul>
        '''
    }
}


# ============================================================
# ENCRYPTION HELPERS
# ============================================================

def encrypt_password(password: str) -> str:
    """Encrypt a CalDAV credential for storage.

    S06: delegates to the shared field-encryption module so CalDAV credentials
    use the same versioned, rotatable HKDF scheme as all other PII. Previously
    this had its own duplicate SHA-256→Fernet derivation.
    """
    if not password:
        return ''
    from app.utils.encryption import encrypt_field
    return encrypt_field(password)


def decrypt_password(encrypted: str) -> str:
    """Decrypt a stored CalDAV credential.

    Handles current (v2 HKDF), legacy (pre-S06 SHA-256) and rotation keys via the
    shared module. Falls back to treating the value as plaintext for very old rows
    written before any field-level encryption existed, so CalDAV auth keeps
    working; such values are re-encrypted on the next save via _ensure_encrypted.
    """
    if not encrypted:
        return ''
    from app.utils.encryption import decrypt_field
    result = decrypt_field(encrypted)
    if result:
        return result
    # decrypt_field returned '' for non-empty input → not a known ciphertext.
    # Treat as legacy plaintext credential (pre-encryption era).
    logger.warning(
        '[Security] CalDAV credential could not be decrypted — '
        'treating as legacy plaintext. Re-save calendar settings to encrypt.'
    )
    return encrypted


def _ensure_encrypted(value: str) -> str:
    """Return *value* stored as current-scheme ciphertext.

    Idempotent for values already in the current (v2) scheme. Legacy ciphertext
    is upgraded to v2; plaintext is encrypted. Acts as a transparent on-write
    migration so values are upgraded without a separate script.
    """
    if not value:
        return ''
    from app.utils.encryption import decrypt_field, encrypt_field, is_versioned
    decrypted = decrypt_field(value)
    if decrypted and is_versioned(value):
        return value  # already current-scheme ciphertext — leave unchanged
    if decrypted:
        return encrypt_field(decrypted)  # legacy ciphertext → upgrade to v2
    return encrypt_field(value)  # plaintext → encrypt


# R9: cloud metadata endpoints — never a legitimate CalDAV host, and reachable
# by NAME as well as by IP. `metadata.google.internal` would otherwise be waved
# through by the '.internal' suffix allowance below. 169.254.0.0/16 is handled
# by the link-local rule; these are the out-of-range extras.
_METADATA_HOSTS = frozenset({
    'metadata',                 # GCP short name
    'metadata.google.internal',
    'metadata.goog',
    '100.100.100.200',          # Alibaba Cloud
})


def _host_is_private_or_local(host: str) -> bool:
    """True for loopback/LAN hosts where plaintext http is acceptable (the
    traffic never leaves the local network): localhost, RFC-1918 / loopback /
    link-local IP literals, and the usual local TLDs."""
    h = (host or '').lower().rstrip('.')
    if not h:
        return False
    if h == 'localhost' or h.endswith(('.local', '.lan', '.internal', '.home')):
        return True
    try:
        ip = ipaddress.ip_address(h)
        # R9: link-local (169.254.0.0/16, fe80::/10) is NOT a LAN CalDAV host —
        # it is where cloud metadata lives (169.254.169.254). RFC-1918 and
        # loopback stay allowed: self-hosted servers genuinely live there.
        return (ip.is_private or ip.is_loopback) and not ip.is_link_local
    except ValueError:
        return False


def _is_allowed_caldav_url(url: str) -> bool:
    """Validate a CalDAV URL.

    GearCargo is self-hosted and users frequently run CalDAV servers
    (Nextcloud, Radicale, Baikal) on their local network, so we allow private/
    LAN hosts. But CalDAV carries credentials, so we require HTTPS for any
    PUBLIC host — plaintext http is only accepted for loopback/LAN hosts where
    the traffic stays on the local network. Non-HTTP(S) schemes are rejected.
    """
    if not url:
        return False

    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    if not host:
        return False

    # R9: metadata endpoints are rejected for BOTH schemes — https to a metadata
    # IP is no more legitimate than http, and this keeps the policy aligned with
    # backup.py's SSRF guard (which blocks the same targets at its front door).
    if host.rstrip('.') in _METADATA_HOSTS:
        return False
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_link_local or ip.is_multicast or ip.is_unspecified:
            return False
    except ValueError:
        pass

    if parsed.scheme == 'https':
        return True
    if parsed.scheme == 'http':
        # Plaintext only for local/LAN hosts; public http would leak credentials.
        return _host_is_private_or_local(host)
    return False


# Audit L-8: CalDAV servers on the local network. With several accounts, the three answers of a
# connection test (authentication failed / not found / unavailable) would let any account look
# around the operator's network, so CALDAV_ALLOW_LOCAL_NETWORK decides: empty or 'auto' allows them
# while the instance has a single account, 'true' always, any other value never.
AUTOMATIC_LOCAL_NETWORK = ('', 'auto')
ALLOW_LOCAL_NETWORK = 'true'
SINGLE_ACCOUNT = 1
DEFAULT_PORTS = {'http': 80, 'https': 443}
LOCAL_NETWORK_DISABLED_KEY = 'calendar.source.local_network_disabled'
LOCAL_NETWORK_DISABLED_MESSAGE = 'Calendar servers on the local network are turned off on this instance.'


def local_network_allowed() -> bool:
    from app.models import User
    setting = str(current_app.config.get('CALDAV_ALLOW_LOCAL_NETWORK') or '').strip().lower()
    if setting == ALLOW_LOCAL_NETWORK:
        return True
    if setting not in AUTOMATIC_LOCAL_NETWORK:
        return False
    return User.query.count() <= SINGLE_ACCOUNT


def _url_port(parsed) -> Optional[int]:
    try:
        return parsed.port or DEFAULT_PORTS.get(parsed.scheme)
    except ValueError:
        return None


def _resolved_addresses(host: str, port: Optional[int]) -> List[str]:
    try:
        return [info[4][0] for info in socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)]
    except (OSError, UnicodeError, ValueError):
        return []  # Unresolvable: connecting to it fails anyway.


def _targets_local_network(url: str) -> bool:
    """A local name, or an address that is not public, also when a name resolves to one."""
    from app.routes.backup import _ip_is_internal
    parsed = urlparse(url or '')
    host = (parsed.hostname or '').lower().rstrip('.')
    if _host_is_private_or_local(host):
        return True
    return any(_ip_is_internal(address) for address in _resolved_addresses(host, _url_port(parsed)))


def local_network_refused(url: str) -> bool:
    return not local_network_allowed() and _targets_local_network(url)


# Finding acf_a568fbed: the address check resolved the name and the CalDAV client resolved it again when it
# connected, so a name could answer the check with a public address and the client with an internal one (DNS
# rebinding), and the client followed redirects to any host.
UNRESOLVABLE_MESSAGE = "The calendar server's name could not be resolved."
ADDRESS_REFUSED_MESSAGE = "The calendar server's address is not one this instance connects to."
OTHER_HOST_REFUSED_MESSAGE = 'The calendar server sent the connection on to another host, which is refused.'
PINNED_SCHEMES = ('https://', 'http://')


def _url_host(url: str) -> str:
    return (urlparse(url or '').hostname or '').lower().rstrip('.')


def _never_connected(address: str) -> bool:
    """Link-local (cloud metadata lives at 169.254.169.254), multicast and unspecified addresses."""
    ip = ipaddress.ip_address(address)
    ip = getattr(ip, 'ipv4_mapped', None) or ip
    return ip.is_link_local or ip.is_multicast or ip.is_unspecified


def connection_address(url: str) -> Tuple[Optional[str], Optional[str]]:
    """The one address a CalDAV connection to `url` goes to: (address, None), or (None, why not).

    Every address the name resolves to is checked, so a name answering with a public and an internal address
    cannot pass. The connection then goes to the address checked (pin_to_address), whatever the name answers
    by the time the client connects.
    """
    from app.routes.backup import _ip_is_internal
    parsed = urlparse(url or '')
    host = _url_host(url)
    local_network = local_network_allowed()
    if not local_network and _host_is_private_or_local(host):
        return None, LOCAL_NETWORK_DISABLED_MESSAGE
    addresses = _resolved_addresses(host, _url_port(parsed))
    if not addresses:
        return None, UNRESOLVABLE_MESSAGE
    if any(_never_connected(address) for address in addresses):
        return None, ADDRESS_REFUSED_MESSAGE
    if not local_network and any(_ip_is_internal(address) for address in addresses):
        return None, LOCAL_NETWORK_DISABLED_MESSAGE
    return addresses[0], None


def _netloc(host: str, port: Optional[int]) -> str:
    bracketed = f'[{host}]' if ':' in host else host
    return f'{bracketed}:{port}' if port else bracketed


class _PinnedAddressAdapter(HTTPAdapter):
    """Sends a CalDAV client's requests to the address checked for its host, and only for that host.

    The client keeps the host name in its URLs. Each request goes to the checked address, with the name kept in
    the Host header and, over TLS, for SNI and the certificate check. A request for any other host, as a
    redirect elsewhere would make, is refused.
    """

    def __init__(self, host: str, address: str):
        self._host = host
        self._address = address
        super().__init__()

    def init_poolmanager(self, connections, maxsize, block=False, **pool_kwargs):
        # urllib3 drops both for plain-http pools, which CalDAV allows on the local network.
        pool_kwargs['server_hostname'] = self._host
        pool_kwargs['assert_hostname'] = self._host
        super().init_poolmanager(connections, maxsize, block=block, **pool_kwargs)

    def send(self, request, **kwargs):
        target = urlparse(request.url)
        if (target.hostname or '').lower().rstrip('.') != self._host:
            raise requests.exceptions.ConnectionError(OTHER_HOST_REFUSED_MESSAGE)
        pinned = request.copy()
        pinned.url = urlunparse(target._replace(netloc=_netloc(self._address, target.port)))
        pinned.headers['Host'] = _netloc(self._host, target.port)
        response = super().send(pinned, **kwargs)
        # Redirects, cookies and authentication retries go on from the request the client made.
        response.url = request.url
        response.request = request
        return response


def pin_to_address(session: requests.Session, host: str, address: str) -> None:
    adapter = _PinnedAddressAdapter(host, address)
    for scheme in PINNED_SCHEMES:
        session.mount(scheme, adapter)


def get_user_calendar_sources(user, include_secrets: bool = False) -> List[Dict[str, Any]]:
    """Return normalized calendar sources for the user with legacy fallback."""
    preferences = user.preferences or {}
    raw_sources = preferences.get('calendar_sources')
    sources: List[Dict[str, Any]] = []

    if isinstance(raw_sources, list):
        for source in raw_sources:
            if not isinstance(source, dict):
                continue
            normalized = {
                'id': str(source.get('id') or 'legacy_' + uuid.uuid5(uuid.NAMESPACE_URL, '|'.join(str(source.get(key) or '') for key in ('provider', 'url', 'username', 'calendar_id'))).hex),
                'name': str(source.get('name') or source.get('provider') or 'caldav').strip()[:120],
                'provider': str(source.get('provider') or 'caldav').strip().lower(),
                'url': str(source.get('url') or '').strip(),
                'username': str(source.get('username') or '').strip(),
                'calendar_id': str(source.get('calendar_id') or '').strip(),
                'enabled': bool(source.get('enabled', True)),
                'has_password': bool(source.get('password')),
            }
            if include_secrets and source.get('password'):
                normalized['password'] = source.get('password')
            sources.append(normalized)

    # Backward compatibility with legacy single-source columns.
    if not sources and user.calendar_provider and user.calendar_url and user.calendar_username:
        legacy_source = {
            'id': 'legacy_primary',
            'name': user.calendar_provider.capitalize(),
            'provider': user.calendar_provider,
            'url': user.calendar_url,
            'username': user.calendar_username,
            'calendar_id': user.calendar_id or '',
            'enabled': bool(user.calendar_enabled),
            'has_password': bool(user.calendar_password),
        }
        if include_secrets and user.calendar_password:
            legacy_source['password'] = user.calendar_password
        sources.append(legacy_source)

    return sources


def set_user_calendar_sources(user, sources: List[Dict[str, Any]]) -> None:
    """Persist calendar sources and keep legacy fields synchronized."""
    preferences = dict(user.preferences or {})
    preferences['calendar_sources'] = sources
    user.preferences = preferences

    primary = next((source for source in sources if source.get('enabled')), None) or (sources[0] if sources else None)
    if primary:
        user.calendar_enabled = bool(primary.get('enabled', True))
        user.calendar_provider = primary.get('provider')
        user.calendar_url = primary.get('url')
        user.calendar_username = primary.get('username')
        # Passwords in `sources` are already encrypted by build_source_for_storage.
        # _ensure_encrypted is an extra safety net for any future caller that
        # bypasses build_source_for_storage (S04).
        user.calendar_password = _ensure_encrypted(primary.get('password', '')) or None
        user.calendar_id = primary.get('calendar_id')
    else:
        user.calendar_enabled = False
        user.calendar_provider = None
        user.calendar_url = None
        user.calendar_username = None
        user.calendar_password = None
        user.calendar_id = None


def validate_calendar_source(source: Dict[str, Any]) -> Optional[str]:
    """Validate a single calendar source payload. Returns an error key."""
    provider = str(source.get('provider') or '').strip().lower()
    url = str(source.get('url') or '').strip()
    username = str(source.get('username') or '').strip()
    source_id = str(source.get('id') or '').strip()

    if not source_id:
        return 'calendar.source.invalid_id'
    if provider not in CALENDAR_PROVIDERS and provider not in RETIRED_PROVIDERS:
        return 'calendar.source.invalid_provider'
    if not url or len(url) > 500:
        return 'calendar.source.invalid_url'
    if not _is_allowed_caldav_url(url):
        return 'calendar.source.https_required'
    if local_network_refused(url):
        return LOCAL_NETWORK_DISABLED_KEY
    if not username or len(username) > 255:
        return 'calendar.source.invalid_username'

    return None


def build_source_for_storage(payload: Dict[str, Any], existing: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Build a secure source object for persistence."""
    existing = existing or {}

    incoming_password = str(payload.get('password') or '').strip()
    encrypted_password = incoming_password and encrypt_password(incoming_password)

    # If no new password was supplied, preserve the stored one — but ensure it
    # is encrypted (migrates legacy plaintext values on the first save after S04).
    preserved_password = _ensure_encrypted(existing.get('password', ''))

    return {
        'id': str(payload.get('id') or existing.get('id') or uuid.uuid4()),
        'name': str(payload.get('name') or existing.get('name') or payload.get('provider') or 'caldav').strip()[:120],
        'provider': str(payload.get('provider') or existing.get('provider') or 'caldav').strip().lower(),
        'url': str(payload.get('url') or existing.get('url') or '').strip(),
        'username': str(payload.get('username') or existing.get('username') or '').strip(),
        'calendar_id': str(payload.get('calendar_id') or existing.get('calendar_id') or '').strip(),
        'enabled': bool(payload.get('enabled', existing.get('enabled', True))),
        # Keep current secret when password is omitted from update payload.
        'password': encrypted_password or preserved_password,
    }


# ============================================================
# CALENDAR SERVICE CLASS
# ============================================================

CALENDAR_UNAVAILABLE = "Selected calendar is unavailable"
CALENDAR_AMBIGUOUS = "Several calendars have the selected name. Choose the calendar again in Settings."


def _calendar_id(calendar) -> str:
    return str(calendar.id) if hasattr(calendar, 'id') else str(getattr(calendar, 'url', ''))


def _calendar_name(calendar) -> str:
    return str(calendar.name) if hasattr(calendar, 'name') else ''


def select_calendar(calendars, requested: str):
    """The calendar a source names, and None or the reason none can be used.

    Settings stores a calendar's ID. The first calendar whose ID *or* name matched used to win, so
    another calendar named like the selected ID, listed earlier, received the writes (FIX-256). An
    exact ID anywhere in the list wins now. A name is accepted only when no ID matches and exactly
    one calendar has it, which is how a source saved by name before IDs keeps working.
    """
    by_id = [calendar for calendar in calendars if _calendar_id(calendar) == requested]
    if by_id:
        return by_id[0], None
    by_name = [calendar for calendar in calendars if _calendar_name(calendar) == requested]
    if len(by_name) == 1:
        return by_name[0], None
    return None, (CALENDAR_AMBIGUOUS if by_name else CALENDAR_UNAVAILABLE)


class CalendarService:
    """Service for syncing with CalDAV calendars."""
    
    def __init__(self, user, source: Optional[Dict[str, Any]] = None):
        """Initialize for a specific source; falls back to legacy fields."""
        self.user = user
        self.source = source or {
            'provider': user.calendar_provider,
            'url': user.calendar_url,
            'username': user.calendar_username,
            'password': user.calendar_password,
            'calendar_id': user.calendar_id,
            'enabled': bool(user.calendar_enabled),
            'name': user.calendar_provider or 'caldav',
            'id': 'legacy_primary',
        }
        self.client = None
        self.calendar = None
        self._connected = False
    
    @property
    def is_configured(self) -> bool:
        """Check if calendar is configured for this user."""
        return bool(
            self.source.get('enabled', True) and
            self.source.get('provider') and
            self.source.get('url') and
            self.source.get('username')
        )
    
    def connect(self) -> Tuple[bool, str]:
        """Connect to the CalDAV server."""
        if not self.is_configured:
            return False, "Calendar not configured"
        # Also for saved sources: the setting, the number of accounts or the name's answer may have changed since.
        address, refusal = connection_address(self.source.get('url', ''))
        if refusal:
            return False, refusal

        try:
            password = decrypt_password(self.source.get('password') or '')

            url = self.source.get('url', '').strip()
            provider = self.source.get('provider', '').lower()

            if provider == 'nextcloud':
                # Strip query string — Nextcloud public-share export URLs end with
                # ?export which makes them read-only; we always want the write path.
                if '?' in url:
                    url = url[:url.index('?')]

                dav_marker = '/remote.php/dav'
                dav_idx = url.find(dav_marker)
                if dav_idx >= 0:
                    # Truncate to the DAV base — removes sub-paths like
                    # /public-calendars/<token> that Nextcloud share links contain.
                    url = url[:dav_idx + len(dav_marker)]
                else:
                    # User entered just the server root
                    url = url.rstrip('/') + dav_marker

                # Fix any double slashes in the path (keep https://)
                scheme_end = url.find('://') + 3
                url = url[:scheme_end] + url[scheme_end:].replace('//', '/')

            self.client = caldav.DAVClient(
                url=url,
                username=self.source.get('username'),
                password=password,
                timeout=10,
            )
            pin_to_address(self.client.session, _url_host(url), address)

            # Try to get the principal (validates credentials)
            principal = self.client.principal()
            
            # Get or create calendar
            calendars = principal.calendars()
            
            requested_calendar_id = self.source.get('calendar_id')
            if requested_calendar_id:
                self.calendar, refusal = select_calendar(calendars, requested_calendar_id)
                if refusal:
                    return False, refusal

            if not self.calendar and calendars:
                # Use first available calendar
                self.calendar = calendars[0]
            
            if not self.calendar:
                # Try to create a new calendar
                try:
                    self.calendar = principal.make_calendar(name="GearCargo")
                except Exception as e:
                    logger.warning("Could not create the default calendar")
                    return False, "No calendars found and couldn't create one"
            
            self._connected = True
            calendar_name = self.calendar.name if hasattr(self.calendar, 'name') else 'Default'
            return True, f"Connected to calendar: {calendar_name}"
            
        except caldav.lib.error.AuthorizationError:
            return False, "Authentication failed. Check username and password."
        except caldav.lib.error.NotFoundError:
            return False, "Calendar URL not found. Check the URL."
        except Exception as e:
            logger.warning("Calendar connection failed")
            return False, "Calendar provider unavailable"
    
    def get_calendars(self) -> List[Dict[str, str]]:
        """Get list of available calendars."""
        if not self._connected:
            success, _ = self.connect()
            if not success:
                return []
        
        try:
            principal = self.client.principal()
            calendars = principal.calendars()
            return [
                {
                    'id': _calendar_id(cal),
                    'name': cal.name if hasattr(cal, 'name') else 'Calendar'
                }
                for cal in calendars
            ]
        except Exception as e:
            logger.warning("Calendar listing failed")
            return []
    
    def create_event(
        self,
        title: str,
        start: datetime,
        end: datetime = None,
        description: str = None,
        location: str = None,
        all_day: bool = False,
        reminder_minutes: int = 60,
        uid: str = None
    ) -> Tuple[bool, str]:
        """Create a calendar event."""
        if not self._connected:
            success, msg = self.connect()
            if not success:
                return False, msg
        
        try:
            # Create iCalendar event
            cal = Calendar()
            cal.add('prodid', '-//GearCargo//Vehicle Management//EN')
            cal.add('version', '2.0')
            
            event = Event()
            event.add('uid', uid or str(uuid.uuid4()))
            event.add('dtstamp', datetime.now(timezone.utc))
            event.add('summary', title)
            
            if all_day:
                event.add('dtstart', start.date() if isinstance(start, datetime) else start)
                if end:
                    event.add('dtend', end.date() if isinstance(end, datetime) else end)
            else:
                event.add('dtstart', start)
                event.add('dtend', end or start + timedelta(hours=1))
            
            if description:
                event.add('description', description)
            
            if location:
                event.add('location', location)
            
            # Add reminder/alarm
            if reminder_minutes > 0:
                alarm = Alarm()
                alarm.add('action', 'DISPLAY')
                alarm.add('trigger', timedelta(minutes=-reminder_minutes))
                alarm.add('description', f'Reminder: {title}')
                event.add_component(alarm)
            
            cal.add_component(event)
            
            # Reconcile the existing stable UID before choosing a resource URL.
            # Update in place: never delete the old event before a successful PUT.
            existing = self.calendar.search(uid=uid) if uid else []
            rendered = cal.to_ical().decode('utf-8')
            if existing:
                existing[0].data = rendered
                existing[0].save()
                for duplicate in existing[1:]:
                    duplicate.delete()
            else:
                self.calendar.save_event(rendered)

            logger.info("Calendar event synchronized")
            return True, event['uid']
            
        except Exception as e:
            logger.warning("Calendar event create failed")
            return False, "Calendar provider unavailable"
    
    def update_event(self, uid: str, **kwargs) -> Tuple[bool, str]:
        """Update an existing calendar event."""
        if not self._connected:
            success, msg = self.connect()
            if not success:
                return False, msg
        
        try:
            return self.create_event(uid=uid, **kwargs)
        except Exception as e:
            logger.warning("Calendar event update failed")
            return False, "Calendar provider unavailable"
    
    def delete_event(self, uid: str) -> Tuple[bool, str]:
        """Delete a calendar event."""
        if not self._connected:
            success, msg = self.connect()
            if not success:
                return False, msg
        
        try:
            events = self.calendar.search(uid=uid)
            if events:
                for event in events:
                    event.delete()
                logger.info("Calendar event deleted")
                return True, "Event deleted"
            return True, "Event not found (may already be deleted)"
            
        except Exception as e:
            logger.warning("Calendar event delete failed")
            return False, "Calendar provider unavailable"


# ============================================================
# ENTRY SYNC HELPERS
# ============================================================

# The calendar has, or will have, the entry.
SYNC_REACHED = frozenset({OUTCOME_QUEUED, OUTCOME_ALREADY_PENDING, OUTCOME_ALREADY_APPLIED})
# Work for the calendar exists or was just created.
SYNC_WAITING = frozenset({OUTCOME_QUEUED, OUTCOME_ALREADY_PENDING})
SYNC_OUTCOME_MESSAGES = {
    OUTCOME_QUEUED: 'Calendar change queued',
    OUTCOME_ALREADY_PENDING: 'Calendar change already waiting to be sent',
    OUTCOME_ALREADY_APPLIED: 'Calendar already up to date',
    OUTCOME_NO_DESTINATION: 'No calendar is set up to receive this entry',
    OUTCOME_INELIGIBLE: 'This entry has no calendar event',
}
SYNC_OUTCOME_MESSAGE_KEYS = {
    OUTCOME_QUEUED: 'calendar.sync.entry_success',
    OUTCOME_ALREADY_PENDING: 'calendar.sync.entry_pending',
    OUTCOME_ALREADY_APPLIED: 'calendar.sync.entry_current',
    OUTCOME_NO_DESTINATION: 'calendar.sync.no_destination',
    OUTCOME_INELIGIBLE: 'calendar.sync.entry_ineligible',
}

def sync_entry_to_calendar(user, entry_type: str, entry: Any, action: str = 'create') -> Tuple[bool, str]:
    """
    Sync a vehicle entry to the user's calendar.
    
    Args:
        user: User object with calendar settings
        entry_type: Type of entry ('service', 'repair', 'reminder', 'insurance', 'tax')
        entry: The entry object to sync
        action: 'create', 'update', or 'delete'
    
    Returns:
        Tuple of (success, message)
    """
    if entry_type not in ('fuel', 'service', 'repair', 'insurance', 'tax', 'parking', 'reminder', 'appointment'):
        return False, 'Unsupported entry type'
    outcome = sync_entry_outcome(user, entry_type, entry, action)
    return outcome in SYNC_REACHED, SYNC_OUTCOME_MESSAGES[outcome]


def sync_entry_outcome(user, entry_type: str, entry: Any, action: str = 'create') -> str:
    """Queue one entry and name what that led to: one of the outbox's outcomes."""
    from app.services.calendar_outbox import enqueue_entry
    return enqueue_entry(user, entry_type, entry, action)


def sync_entry_to_calendar_safe(user, entry_type: str, entry: Any,
                                action: str = 'create') -> None:
    """Compatibility wrapper that queues calendar work without remote I/O.

    Calendar sync is a side effect of saving an entry and must never turn a
    successful save into a failed request — a CalDAV server being down is not
    the user's problem when they are editing a tax. Write routes call this
    instead of repeating the enabled-check and try/except at every site.

    Callers deleting an entry must call this BEFORE db.session.delete(): once
    the row is gone the instance is expired and entry.id (which forms the event
    UID) can no longer be read.
    """
    if not getattr(user, 'calendar_enabled', False):
        return
    try:
        sync_entry_to_calendar(user, entry_type, entry, action)
    except Exception as exc:
        current_app.logger.warning('Calendar enqueue failed for %s', entry_type)


def get_event_data_for_entry(entry_type: str, entry: Any, vehicle_name: str) -> Optional[Dict]:
    """Generate event data based on entry type."""
    
    if entry_type == 'appointment':
        return {'title': f'{entry.title} — {entry.status} (owner-reported)',
            'start': entry.start_at.replace(tzinfo=timezone.utc), 'end': entry.end_at.replace(tzinfo=timezone.utc),
            'description': f'{vehicle_name}\n{entry.shop_name or ""}\n/vehicles/{entry.vehicle_id}/appointments',
            'all_day': False, 'reminder_minutes': entry.prepare_minutes if entry.status == 'confirmed' and not entry.dropoff_at else 0}

    if entry_type == 'service':
        # Service entry
        title = f"🔧 Service Due: {vehicle_name}"
        if hasattr(entry, 'service_type') and entry.service_type:
            title = f"🔧 {entry.service_type}: {vehicle_name}"
        
        # R4-08: the column is `next_due_date` — with the phantom name this
        # always fell through, pinning "Service Due" to the past service date.
        event_date = getattr(entry, 'next_due_date', None) or getattr(entry, 'date', None)
        if not event_date:
            return None
        
        description = f"Vehicle: {vehicle_name}\n"
        if getattr(entry, 'service_type', None):
            description += f"Service: {entry.service_type}\n"
        if getattr(entry, 'notes', None):
            description += f"Notes: {entry.notes}\n"
        # R4-08: the column is `odometer` (Entry), not `mileage`.
        if getattr(entry, 'odometer', None):
            description += f"Mileage: {entry.odometer}\n"
        
        return {
            'title': title,
            'start': event_date if isinstance(event_date, datetime) else datetime.combine(event_date, datetime.min.time()),
            'description': description,
            'all_day': True,
            'reminder_minutes': 1440  # 1 day before
        }
    
    elif entry_type == 'repair':
        title = f"🛠️ Repair: {vehicle_name}"
        if hasattr(entry, 'description') and entry.description:
            title = f"🛠️ {entry.description[:30]}: {vehicle_name}"
        
        event_date = getattr(entry, 'date', None)
        if not event_date:
            return None
        
        description = f"Vehicle: {vehicle_name}\n"
        if hasattr(entry, 'description') and entry.description:
            description += f"Repair: {entry.description}\n"
        if getattr(entry, 'amount', None):
            description += f"Cost: {float(entry.amount):.2f}\n"
        if hasattr(entry, 'notes') and entry.notes:
            description += f"Notes: {entry.notes}\n"
        
        return {
            'title': title,
            'start': event_date if isinstance(event_date, datetime) else datetime.combine(event_date, datetime.min.time()),
            'description': description,
            'all_day': True,
            'reminder_minutes': 0  # No reminder for past repairs
        }
    
    elif entry_type == 'reminder':
        title = f"📅 {entry.title}: {vehicle_name}" if vehicle_name else f"📅 {entry.title}"
        
        event_date = getattr(entry, 'due_date', None)
        if not event_date:
            return None
        
        description = f"Reminder: {entry.title}\n"
        # R4-08: Reminder has no `notes` column — its free text is `description`.
        if getattr(entry, 'description', None):
            description += f"Notes: {entry.description}\n"
        if vehicle_name:
            description += f"Vehicle: {vehicle_name}\n"
        
        return {
            'title': title,
            'start': event_date if isinstance(event_date, datetime) else datetime.combine(event_date, datetime.min.time()),
            'description': description,
            'all_day': True,
            'reminder_minutes': 1440
        }
    
    elif entry_type == 'insurance':
        title = f"🛡️ Insurance Expiry: {vehicle_name}"
        
        event_date = getattr(entry, 'end_date', None)
        if not event_date:
            return None
        
        description = f"Vehicle: {vehicle_name}\n"
        description += "Insurance policy expires on this date.\n"
        if hasattr(entry, 'provider') and entry.provider:
            description += f"Provider: {entry.provider}\n"
        if hasattr(entry, 'policy_number') and entry.policy_number:
            description += f"Policy #: {entry.policy_number}\n"
        
        return {
            'title': title,
            'start': event_date if isinstance(event_date, datetime) else datetime.combine(event_date, datetime.min.time()),
            'description': description,
            'all_day': True,
            'reminder_minutes': 10080  # 7 days before
        }
    
    elif entry_type == 'tax':
        title = f"📋 Road Tax Due: {vehicle_name}"
        
        event_date = getattr(entry, 'due_date', None) or getattr(entry, 'end_date', None)
        if not event_date:
            return None
        
        description = f"Vehicle: {vehicle_name}\n"
        description += "Road tax payment due on this date.\n"
        if hasattr(entry, 'amount') and entry.amount:
            description += f"Amount: {entry.amount}\n"
        
        return {
            'title': title,
            'start': event_date if isinstance(event_date, datetime) else datetime.combine(event_date, datetime.min.time()),
            'description': description,
            'all_day': True,
            'reminder_minutes': 10080  # 7 days before
        }

    elif entry_type == 'fuel':
        from app.models.fuel import is_pending_electric
        fuel_type = getattr(entry, 'fuel_type', None)
        liters = None if is_pending_electric(fuel_type) else getattr(entry, 'liters', None)
        total_price = getattr(entry, 'total_price', None)
        if total_price is None:
            total_price = getattr(entry, 'amount', None)
        station = getattr(entry, 'station', None)

        parts = []
        if liters:
            parts.append(f"{float(liters):.1f}L")
        if total_price is not None:
            parts.append(f"{float(total_price):.2f}")
        title = f"⛽ Fuel: {vehicle_name}" + (f" ({', '.join(parts)})" if parts else "")

        event_date = getattr(entry, 'date', None)
        if not event_date:
            return None

        description = f"Vehicle: {vehicle_name}\n"
        if fuel_type:
            description += f"Fuel Type: {fuel_type}\n"
        if liters:
            description += f"Volume: {float(liters):.2f} L\n"
        if total_price is not None:
            description += f"Total Cost: {float(total_price):.2f}\n"
        if station:
            description += f"Station: {station}\n"
        if hasattr(entry, 'notes') and entry.notes:
            description += f"Notes: {entry.notes}\n"

        return {
            'title': title,
            'start': event_date if isinstance(event_date, datetime) else datetime.combine(event_date, datetime.min.time()),
            'description': description,
            'all_day': True,
            'reminder_minutes': 0,
        }

    elif entry_type == 'parking':
        amount = getattr(entry, 'amount', None)
        location = getattr(entry, 'location', None) or getattr(entry, 'title', None)

        title = f"🅿️ Parking: {vehicle_name}"
        if location:
            title += f" @ {location}"
        # Show the cost in the title, mirroring the fuel event (F58 follow-up).
        if amount:
            title += f" ({float(amount):.2f})"

        event_date = getattr(entry, 'date', None)
        if not event_date:
            return None

        description = f"Vehicle: {vehicle_name}\n"
        if location:
            description += f"Location: {location}\n"
        if amount:
            description += f"Cost: {float(amount):.2f}\n"
        parking_type = getattr(entry, 'parking_type', None)
        if parking_type:
            description += f"Type: {parking_type}\n"
        if hasattr(entry, 'notes') and entry.notes:
            description += f"Notes: {entry.notes}\n"

        return {
            'title': title,
            'start': event_date if isinstance(event_date, datetime) else datetime.combine(event_date, datetime.min.time()),
            'description': description,
            'all_day': True,
            'reminder_minutes': 0,
        }

    return None


def sync_all_entries_for_user(user) -> Dict[str, Any]:
    """Persist a reconciliation request; never contact providers in a request."""
    from app.services.calendar_outbox import enqueue_all, retry_pending
    queued = enqueue_all(user)
    queued += retry_pending(user)
    return {'queued': queued, 'synced': 0, 'failed': 0, 'errors': []}


# ============================================================
# PROVIDER HELPERS
# ============================================================

def is_new_retired_source(source: Dict[str, Any], stored: Optional[Dict[str, Any]]) -> bool:
    """A retired provider may stay on a source that already has it, never start on one."""
    provider = str(source.get('provider') or '').strip().lower()
    return provider in RETIRED_PROVIDERS and (stored or {}).get('provider') != provider


def get_provider_info(provider: str) -> Optional[Dict]:
    """Get information about a calendar provider."""
    return CALENDAR_PROVIDERS.get(provider)


def get_all_providers() -> List[Dict]:
    """Get list of all supported providers."""
    return [
        {'id': key, 'setup_guide_key': f'settings.calendarSetupGuide.{key}',
         **{k: v for k, v in val.items() if k != 'setup_guide'}}
        for key, val in CALENDAR_PROVIDERS.items()
    ]


def build_caldav_url(provider: str, server: str, username: str, email: str = None) -> str:
    """Build the CalDAV URL for a provider."""
    provider_info = CALENDAR_PROVIDERS.get(provider)
    if not provider_info:
        return server
    
    url_template = provider_info.get('caldav_url', '')
    if not url_template:
        return server
    
    # Clean up server URL
    server = server.rstrip('/')
    
    return url_template.format(
        server=server,
        username=username,
        email=email or username
    )
