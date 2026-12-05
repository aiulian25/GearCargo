"""Which reverse-proxy hops may set the client address and host (S11/GC-104, audit M-1).

Flask-Limiter, BlockedIP, ActivityLog, the security audit log and sessions all
read request.remote_addr; the ADMIN_DOMAIN/USER_DOMAIN rules read request.host.
This middleware decides whether X-Forwarded-For, -Proto, -Host and -Prefix may
set request.remote_addr, scheme, host and script root, and records under
TRUSTED_PROXY_KEY whether the connecting address is a trusted proxy: without
one, the host is whatever the client sent. Code that reads those headers itself
is not covered, for example Talisman (X-Forwarded-Proto, for HSTS).

Nothing is trusted unless the operator names the proxy: by address in
TRUSTED_PROXIES, or by number in TRUSTED_PROXY_COUNT when nothing but the proxy
can reach the app port. An address range proves nothing: LAN clients and the NAT
of Docker's gateway, Docker Desktop or rootless Docker arrive from private
addresses too.
"""
import ipaddress

from werkzeug.middleware.proxy_fix import ProxyFix

RETIRED_AUTOMATIC_TRUST = 'auto'
DEFAULT_HOPS_FOR_LISTED_PROXIES = 1
PROXY_LIST_SEPARATOR = ','
PEER_ADDRESS_KEY = 'REMOTE_ADDR'
FORWARDED_FOR_KEY = 'HTTP_X_FORWARDED_FOR'
PROXY_FIX_ORIGINAL_KEY = 'werkzeug.proxy_fix.orig'
TRUSTED_PROXY_KEY = 'gearcargo.trusted_proxy'
INVALID_COUNT_MESSAGE = 'TRUSTED_PROXY_COUNT must be a whole number of proxies (0 or more), not %r'
INVALID_PROXY_MESSAGE = 'TRUSTED_PROXIES must list IP addresses or networks separated by commas, not %r'
# The log messages carry no address: RedactionFilter would rewrite any IP literal.
NO_PROXY_STARTUP_MESSAGE = 'Proxy trust: no proxy configured, X-Forwarded-* headers are ignored.'
LISTED_PROXIES_STARTUP_MESSAGE = 'Proxy trust: %d hop(s), only from the %d network(s) in TRUSTED_PROXIES.'
COUNTED_PROXIES_STARTUP_MESSAGE = (
    'Proxy trust: %d hop(s) from every connecting address (TRUSTED_PROXY_COUNT without TRUSTED_PROXIES).'
)
RETIRED_AUTOMATIC_TRUST_WARNING = (
    'TRUSTED_PROXY_COUNT=auto no longer trusts a proxy by its address range: X-Forwarded-* headers are '
    'ignored, so behind a proxy every visitor counts as the proxy. Name the proxy in TRUSTED_PROXIES (its '
    'address or network; add TRUSTED_PROXIES to the compose environment if it is missing), or set '
    'TRUSTED_PROXY_COUNT to the number of proxies when only they can reach the app port. Without a proxy, '
    'leave TRUSTED_PROXY_COUNT empty or set 0.'
)
IGNORED_FORWARDED_FOR_WARNING = (
    'X-Forwarded-For arrived from an address not trusted as a proxy and was ignored; the connecting '
    'address is used as the client IP. With no proxy in front, a client tried to choose its own address '
    'and nothing needs changing. If a reverse proxy or CDN fronts GearCargo, name it in TRUSTED_PROXIES.'
)
UNPROXIED_PUBLIC_PEER_WARNING = (
    'TRUSTED_PROXY_COUNT trusts X-Forwarded-For from every address, but a public address connected '
    'without it: the app port is reachable without the proxy, and on that path a client can choose the IP '
    'used for rate limits, IP blocks and the audit log. Limit the app port to the proxy, or name the proxy '
    'in TRUSTED_PROXIES.'
)
UNREADABLE_FORWARDED_FOR_WARNING = (
    'A trusted proxy sent an X-Forwarded-For entry that is not an IP address; it was ignored and the '
    'connecting address is used as the client IP.'
)


def readable_address(value):
    """The IP address in value (an IPv4-mapped IPv6 address as IPv4), or None, e.g. for a unix socket."""
    try:
        address = ipaddress.ip_address((value or '').strip())
    except ValueError:
        return None
    return getattr(address, 'ipv4_mapped', None) or address


def is_public_address(value):
    address = readable_address(value)
    return address is not None and address.is_global


def is_retired_automatic_trust(configured):
    return str(configured or '').strip().lower() == RETIRED_AUTOMATIC_TRUST


def parse_trusted_proxy_count(configured):
    """A whole number of proxies, or None when none is given (empty, or the retired auto)."""
    setting = '' if configured is None else str(configured).strip().lower()
    if not setting or setting == RETIRED_AUTOMATIC_TRUST:
        return None
    if not setting.isdecimal():
        raise ValueError(INVALID_COUNT_MESSAGE % (configured,))
    return int(setting)


def parse_trusted_proxies(configured):
    networks = []
    for entry in str(configured or '').split(PROXY_LIST_SEPARATOR):
        entry = entry.strip()
        if not entry:
            continue
        try:
            networks.append(ipaddress.ip_network(entry, strict=False))
        except ValueError:
            raise ValueError(INVALID_PROXY_MESSAGE % (entry,)) from None
    return tuple(networks)


class ProxyTrust:
    """Which connecting addresses may set the client address with forwarded headers, over how many hops.

    With TRUSTED_PROXIES only the listed networks are trusted, for TRUSTED_PROXY_COUNT hops (empty or 0
    means one). Without it, a count above 0 trusts every connecting address, which is safe only when
    nothing but the proxy can reach the app port; no count trusts nobody.
    """

    def __init__(self, networks, hops):
        self.networks = networks
        self.hops = hops

    @classmethod
    def from_settings(cls, configured_count, configured_proxies):
        count = parse_trusted_proxy_count(configured_count)
        networks = parse_trusted_proxies(configured_proxies)
        if networks:
            return cls(networks, count or DEFAULT_HOPS_FOR_LISTED_PROXIES)
        return cls(networks, count or 0)

    @property
    def trusts_every_peer(self):
        return bool(self.hops) and not self.networks

    def trusts(self, peer):
        if not self.hops:
            return False
        if not self.networks:
            return True
        address = readable_address(peer)
        return address is not None and any(address in network for network in self.networks)

    def log_startup(self, logger):
        if not self.hops:
            logger.info(NO_PROXY_STARTUP_MESSAGE)
        elif self.networks:
            logger.info(LISTED_PROXIES_STARTUP_MESSAGE, self.hops, len(self.networks))
        else:
            logger.info(COUNTED_PROXIES_STARTUP_MESSAGE, self.hops)


class ProxyTrustMiddleware:
    """Apply ProxyFix only to a request whose connecting address the settings trust as a proxy."""

    def __init__(self, wsgi_app, trust, logger):
        self.trust = trust
        self.direct_app = wsgi_app
        self.proxied_app = ProxyFix(self.keep_readable_client_address, x_for=trust.hops, x_proto=trust.hops,
                                    x_host=trust.hops, x_prefix=trust.hops)
        self.logger = logger
        self.issued_warnings = set()

    def __call__(self, environ, start_response):
        peer = environ.get(PEER_ADDRESS_KEY)
        carries_forwarded_for = bool(environ.get(FORWARDED_FOR_KEY))
        trusted = self.trust.trusts(peer)
        environ[TRUSTED_PROXY_KEY] = trusted
        if carries_forwarded_for and not trusted:
            self.warn_once(IGNORED_FORWARDED_FOR_WARNING)
        if self.trust.trusts_every_peer and is_public_address(peer) and not carries_forwarded_for:
            self.warn_once(UNPROXIED_PUBLIC_PEER_WARNING)
        selected_app = self.proxied_app if trusted else self.direct_app
        return selected_app(environ, start_response)

    def keep_readable_client_address(self, environ, start_response):
        """Runs inside ProxyFix: a forwarded entry that is not an IP address never becomes the client."""
        connecting_address = environ.get(PROXY_FIX_ORIGINAL_KEY, {}).get(PEER_ADDRESS_KEY)
        client_address = environ.get(PEER_ADDRESS_KEY)
        replaced_by_unreadable_entry = (client_address != connecting_address
                                        and readable_address(client_address) is None)
        if replaced_by_unreadable_entry:
            environ[PEER_ADDRESS_KEY] = connecting_address
            self.warn_once(UNREADABLE_FORWARDED_FOR_WARNING)
        return self.direct_app(environ, start_response)

    def warn_once(self, message):
        # ponytail: once per middleware instance, i.e. once per worker process (sync workers fork
        # after preload and are recycled at max_requests); share the set across processes if the
        # repeated lines ever matter.
        if message in self.issued_warnings:
            return
        self.issued_warnings.add(message)
        self.logger.warning(message)


def install_proxy_trust(app):
    configured_count = app.config.get('TRUSTED_PROXY_COUNT')
    trust = ProxyTrust.from_settings(configured_count, app.config.get('TRUSTED_PROXIES'))
    app.wsgi_app = ProxyTrustMiddleware(app.wsgi_app, trust, app.logger)
    trust.log_startup(app.logger)
    if is_retired_automatic_trust(configured_count) and not trust.networks:
        app.logger.warning(RETIRED_AUTOMATIC_TRUST_WARNING)
