"""
GearCargo - Authentication Routes
"""

import io
import os
import re
import json
import base64
import pyotp
import qrcode
import secrets
import hashlib
import requests
from datetime import datetime, timedelta, timezone
from functools import wraps

from flask import Blueprint, request, jsonify, current_app, g
from markupsafe import escape  # M10: HTML-escape user-controlled values in f-string email bodies
from sqlalchemy import Text, cast, or_, select, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
import jwt

from app.utils.timeutils import isoformat_utc
from app import db, redis_client
from app.models import User, ActivityLog, BlockedIP, BlockedDevice
from app.utils.branding import app_mark_path
from app.utils.security_audit import security_audit
from app.services.cookie_csrf import LINK_TOKEN_AUTH
from app.services.administrators import lock_administrators
from app.services.proxy_trust import TRUSTED_PROXY_KEY
from app.services.offline_identity import offline_identity, offline_headers_match
from app.services.session_availability import SessionStoreUnavailable
from app.services import dashboard_layout, passkey_service
from app.utils.entryparse import (
    INVALID_NUMBER_KEY,
    InvalidFieldError,
    invalid_field_response,
    parse_optional_int,
)

auth_bp = Blueprint('auth', __name__)

# R2: these columns are length-limited in Postgres, so unvalidated input raised
# DataError -> 500 (SQLite silently truncates nothing and accepts it, which is
# why the test suite never caught it). Values mirror app/models/user.py.
IDENTITY_MAX_LENGTHS = {
    'username': 80,
    'first_name': 50,
    'last_name': 50,
    'email': 120,
}

# R4-12: the same treatment for the preference columns. Every one of these is a
# length-limited String on models/user.py, and both PUT /auth/me and register
# wrote them verbatim — an over-long value reached the driver as a DataError.
PREFERENCE_MAX_LENGTHS = {
    'language': 10,
    'timezone': 50,
    'theme': 10,
    'currency': 5,
    'distance_unit': 10,
    'volume_unit': 10,
    'date_format': 20,
    'country_preference': 3,
    'location_name': 255,
}

# alert_days_before feeds timedelta(days=...) in services/due.py, the dashboard
# widget and the e-mail digest. Clamped rather than rejected: an out-of-range
# horizon is a slider overshoot, not something worth failing a settings save.
MIN_ALERT_DAYS_BEFORE = 1
MAX_ALERT_DAYS_BEFORE = 365

LATITUDE_RANGE = (-90, 90)
LONGITUDE_RANGE = (-180, 180)

# Same pattern already used by set_notification_email.
EMAIL_PATTERN = re.compile(r'^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$')

# R4: minimum gap between verification emails for the SAME account, independent
# of the per-IP limit applied in create_app().
RESEND_VERIFICATION_COOLDOWN = timedelta(minutes=5)
# R4-04: minimum gap between password-reset emails for ONE account. Same
# value as the verification cooldown, kept separate so either can be tuned
# without silently changing the other.
PASSWORD_RESET_COOLDOWN = timedelta(minutes=5)


def _identity_field_error(email=None, **fields):
    """Return a 400 response for a malformed email / over-long identity field.

    Returns None when everything is acceptable. `message_key` values reuse the
    already-localised `validation.*` namespace so the client renders the reason
    in the user's language.
    """
    if email is not None and not EMAIL_PATTERN.match(email):
        return jsonify({
            'error': 'Invalid email address',
            'message_key': 'validation.invalidEmail',
        }), 400

    candidates = dict(fields)
    if email is not None:
        candidates['email'] = email
    return _max_length_error(IDENTITY_MAX_LENGTHS, candidates)


def _max_length_error(limits, candidates):
    """Return a 400 response for the first over-long value, else None."""
    for name, value in candidates.items():
        limit = limits.get(name)
        if limit and value is not None and len(str(value)) > limit:
            return jsonify({
                'error': f'{name} must be no more than {limit} characters',
                'message_key': 'validation.maxLength',
                'field': name,
                'max_length': limit,
            }), 400
    return None


def _parse_coordinate(value, field, valid_range):
    """Coordinate string/number -> float or None, or InvalidFieldError.

    Accepts the decimal comma some locales' number inputs submit. An empty
    value clears the coordinate; anything unparseable or off the globe is
    rejected rather than silently discarded, which is what the handler used to
    do with a `continue`.
    """
    if value is None or value == '':
        return None

    if isinstance(value, str):
        value = value.replace(',', '.').strip()
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        raise InvalidFieldError(INVALID_NUMBER_KEY, f'{field} must be a number')

    low, high = valid_range
    if not (low <= parsed <= high):
        raise InvalidFieldError(INVALID_NUMBER_KEY,
                                f'{field} must be between {low} and {high}')
    return parsed


def _parse_numeric_preferences(data):
    """Return the numeric preference columns this request would write.

    Raises InvalidFieldError so the caller can reject the whole request before
    any field is applied.
    """
    parsed = {}

    if 'alert_days_before' in data:
        days = parse_optional_int(data['alert_days_before'],
                                  'Alert days must be a number')
        if days is not None:
            days = max(MIN_ALERT_DAYS_BEFORE, min(days, MAX_ALERT_DAYS_BEFORE))
        parsed['alert_days_before'] = days

    if 'location_lat' in data:
        parsed['location_lat'] = _parse_coordinate(
            data['location_lat'], 'location_lat', LATITUDE_RANGE)
    if 'location_lon' in data:
        parsed['location_lon'] = _parse_coordinate(
            data['location_lon'], 'location_lon', LONGITUDE_RANGE)

    return parsed


def _preference_field_error(data):
    """Return a 400 response for an over-long preference value, else None.

    Mirrors _identity_field_error for the columns in PREFERENCE_MAX_LENGTHS, so
    register and update_profile reject the same values the same way.
    """
    candidates = {name: data[name] for name in PREFERENCE_MAX_LENGTHS if name in data}
    return _max_length_error(PREFERENCE_MAX_LENGTHS, candidates)


# Common passwords that should be rejected (top 100 most common)
COMMON_PASSWORDS = {
    'password', 'password1', 'password123', '123456', '12345678', '123456789',
    '1234567890', 'qwerty', 'qwerty123', 'abc123', 'monkey', 'master', 'dragon',
    'letmein', 'login', 'admin', 'welcome', 'welcome1', 'shadow', 'sunshine',
    'princess', 'football', 'baseball', 'iloveyou', 'trustno1', '111111',
    '123123', '654321', 'superman', 'qazwsx', 'michael', 'ashley', 'bailey',
    'passw0rd', 'password!', 'pass1234', 'test', 'test123', 'guest', 'master123',
    'changeme', 'hello', 'hello123', '000000', '666666', '888888', 'password12',
    'qwerty1', '1q2w3e4r', '1qaz2wsx', 'zaq12wsx', 'access', 'starwars',
    'charlie', 'donald', 'whatever', 'killer', 'jordan', 'jennifer', 'hunter',
    'buster', 'soccer', 'harley', 'batman', 'andrew', 'tigger', 'sunshine1',
    'secret', 'freedom', 'computer', 'pepper', 'ginger', 'joshua', 'maggie',
    'summer', 'nicole', 'chelsea', 'biteme', 'yankees', 'dallas', 'austin',
    'thunder', 'matrix', 'corvette', 'mercedes', 'lakers', 'cowboys', 'steelers',
    '1234', '12345', 'abcd1234', 'password2', 'password3', 'admin123', 'root',
    'toor', 'qwe123', 'zxcvbn', 'asdfgh', 'qwertyuiop', 'letmein123', 'gearcargo'
}

# S03: Minimum length for any NEW or changed password. Raised from 8 → 12 as a
# defence-in-depth floor (existing users are unaffected and can still log in with
# their current password; only setting/changing a password enforces this).
# Defined once here and reused by every server-side validator so the policy can
# never drift between endpoints. Keep in sync with the frontend (Register,
# ResetPassword, ForcePasswordChange, Profile) and the i18n strings.
MIN_PASSWORD_LENGTH = 12


def _normalize_host(hostname):
    """Normalize host/domain values for safe comparisons."""
    if not hostname:
        return ''

    # Keep the first value if a proxy provides a comma-separated list.
    value = hostname.split(',')[0].strip().lower()

    # Strip scheme/path if a full URL is provided by mistake.
    value = re.sub(r'^https?://', '', value)
    value = value.split('/')[0]
    return value


def _strip_port(hostname):
    """Return hostname without port when present."""
    if not hostname:
        return ''
    return hostname.split(':')[0]


def _request_host():
    """The host the request was sent to. Only a trusted proxy's X-Forwarded-Host sets it (proxy_trust)."""
    return _normalize_host(request.host)


def _config_domain(key):
    """Read and normalize configured domain from app config."""
    value = current_app.config.get(key, '').strip()
    # Ignore comments and treat them as empty
    if not value or value.startswith('#'):
        return ''
    return _normalize_host(value)


def _is_host_match(request_host, configured_host):
    """Match host with or without explicit ports."""
    if not request_host or not configured_host:
        return False
    return request_host == configured_host or _strip_port(request_host) == _strip_port(configured_host)


def _is_request_on_domain(config_key):
    """Check whether current request is on a configured domain."""
    configured = _config_domain(config_key)
    if not configured:
        return False
    return _is_host_match(_request_host(), configured)


def _enforce_login_domain_policy(user):
    """Enforce admin/user login segregation by configured domains."""
    on_admin_domain = _is_request_on_domain('ADMIN_DOMAIN')
    on_user_domain = _is_request_on_domain('USER_DOMAIN')

    # If domains are not configured, skip policy enforcement.
    if not on_admin_domain and not on_user_domain:
        return None

    if on_admin_domain and not user.is_admin:
        return jsonify({'error': 'This domain is restricted to admin accounts'}), 403

    if on_user_domain and user.is_admin:
        return jsonify({'error': 'Admin accounts must login from the admin domain'}), 403

    return None


def validate_password_strength(password):
    """
    Validate password strength. Returns (is_valid, error_message, strength_score).
    Strength score: 0-100
    """
    errors = []
    score = 0
    breach_count = 0
    
    # Length checks
    if len(password) < MIN_PASSWORD_LENGTH:
        errors.append(f'Password must be at least {MIN_PASSWORD_LENGTH} characters')
    else:
        score += 20
    if len(password) >= 12:
        score += 10
    if len(password) >= 16:
        score += 10
    
    # Character type checks
    has_upper = bool(re.search(r'[A-Z]', password))
    has_lower = bool(re.search(r'[a-z]', password))
    has_digit = bool(re.search(r'\d', password))
    has_special = bool(re.search(r'[!@#$%^&*(),.?":{}|<>_\-+=\[\]\\;\'`~]', password))
    
    if has_upper:
        score += 15
    else:
        errors.append('Password should contain at least one uppercase letter')
    
    if has_lower:
        score += 15
    else:
        errors.append('Password should contain at least one lowercase letter')
    
    if has_digit:
        score += 15
    else:
        errors.append('Password should contain at least one number')
    
    if has_special:
        score += 15
    
    # Check for common passwords
    password_lower = password.lower()
    if password_lower in COMMON_PASSWORDS:
        errors.append('This password is too common. Please choose a more unique password')
        score = min(score, 20)  # Cap score for common passwords
    
    # Check for sequential characters
    sequential_patterns = ['123', '234', '345', '456', '567', '678', '789', 
                          'abc', 'bcd', 'cde', 'def', 'efg', 'qwe', 'wer', 'ert',
                          'asd', 'sdf', 'dfg', 'zxc', 'xcv', 'cvb']
    for pattern in sequential_patterns:
        if pattern in password_lower:
            score = max(0, score - 10)
            break
    
    # Check for repeated characters (e.g., 'aaa', '111')
    if re.search(r'(.)\1{2,}', password):
        score = max(0, score - 10)
    
    # Check Have I Been Pwned database for breached passwords
    breach_count = check_password_breach(password)
    if breach_count > 0:
        if breach_count > 100:
            errors.append(f'This password has been exposed in data breaches {breach_count:,} times. Choose a different password.')
            score = min(score, 10)  # Severely penalize breached passwords
        else:
            errors.append(f'This password has been found in {breach_count} data breach(es). Consider using a different password.')
            score = min(score, 30)
    
    # Determine strength level
    if score >= 70:
        strength = 'strong'
    elif score >= 50:
        strength = 'medium'
    else:
        strength = 'weak'
    
    # Only enforce critical requirements (length, not common, not breached >100 times)
    critical_errors = [e for e in errors if 'at least' in e or 'too common' in e or 'exposed in data breaches' in e]
    
    return len(critical_errors) == 0, errors, score, strength


def check_password_breach(password):
    """
    Check if password has been exposed in data breaches using Have I Been Pwned API.
    Uses k-anonymity model - only sends first 5 chars of SHA1 hash.
    Returns the number of times the password was found in breaches (0 if not found).
    """
    try:
        # SHA1 hash the password
        sha1_hash = hashlib.sha1(password.encode('utf-8')).hexdigest().upper()
        prefix = sha1_hash[:5]
        suffix = sha1_hash[5:]
        
        # Query HIBP API with only the prefix (k-anonymity)
        response = requests.get(
            f'https://api.pwnedpasswords.com/range/{prefix}',
            headers={'User-Agent': 'GearCargo-PasswordChecker/1.0'},
            timeout=3
        )
        
        if response.status_code != 200:
            # API error - fail open (don't block registration)
            current_app.logger.warning(f"HIBP API returned status {response.status_code}")
            return 0
        
        # Check if our hash suffix is in the response
        for line in response.text.splitlines():
            hash_suffix, count = line.split(':')
            if hash_suffix == suffix:
                return int(count)
        
        return 0  # Password not found in breaches
        
    except requests.exceptions.Timeout:
        current_app.logger.warning("HIBP API timeout - skipping breach check")
        return 0
    except Exception as e:
        current_app.logger.warning(f"HIBP API error: {e}")
        return 0  # Fail open on errors


def get_limiter():
    """Get rate limiter from app."""
    return current_app.extensions.get('limiter')


# ============================================================
# ACCOUNT LOCKOUT PROTECTION
# ============================================================

# Security settings
MAX_LOGIN_ATTEMPTS = 5  # Lock after 5 failed attempts
LOCKOUT_DURATION = 30 * 60  # 30 minutes lockout
FAILED_LOGIN_WINDOW = 15 * 60  # Track failures within 15 minutes


def get_failed_login_key(email):
    """Get Redis key for tracking failed logins."""
    return f'failed_login:{email.lower()}'


def get_lockout_key(email):
    """Get Redis key for account lockout."""
    return f'lockout:{email.lower()}'


def _end_expired_lock(user_id, now):
    """Clear the account's lock and its count, but only a lock that has run out by `now`.

    Audit N-04: the condition is checked by the database when it writes. A request that read an
    expired lock used to clear whatever was stored by then, also a lock set since.
    """
    db.session.execute(
        update(User).where(User.id == user_id, User.locked_until <= now)
        .values(locked_until=None, failed_login_attempts=0)
        .execution_options(synchronize_session=False))


def _db_is_account_locked(email):
    """DB-backed lockout check used when Redis is unavailable."""
    try:
        user = User.query.filter_by(email=email.lower()).first()
        if user and user.locked_until:
            # Naive UTC: locked_until is read back tz-naive from the DB, so
            # compare against naive now (mixing aware/naive raises TypeError).
            now = _utcnow_naive()
            if user.locked_until > now:
                remaining = int((user.locked_until - now).total_seconds())
                return True, remaining
            _end_expired_lock(user.id, now)
            db.session.commit()
    except Exception as e:
        current_app.logger.error(f"[Security] DB lockout check failed: {e}")
        db.session.rollback()
    return False, 0


def _db_record_failed_login(email):
    """DB-backed failed login recording used when Redis is unavailable.

    Audit N-04: the database adds the failure to the count it holds. The count used to be the
    number this request had read with the account before its slow password check, plus one, so
    failures that arrived together counted as one. The row stays locked from the increment to
    the commit, which makes one of them the failure that reaches the limit.
    """
    try:
        user_id = db.session.execute(select(User.id).where(User.email == email.lower())).scalar()
        if user_id is None:
            return False, 0, 0

        # Naive UTC throughout so the value we store matches what we read back
        # for comparison (the column is tz-naive).
        now = _utcnow_naive()
        _end_expired_lock(user_id, now)
        attempts = db.session.execute(
            update(User).where(User.id == user_id)
            .values(failed_login_attempts=User.failed_login_attempts + 1)
            .returning(User.failed_login_attempts)
            .execution_options(synchronize_session=False)).scalar_one()
        if attempts < MAX_LOGIN_ATTEMPTS:
            db.session.commit()
            return False, 0, attempts

        db.session.execute(
            update(User).where(User.id == user_id)
            .values(locked_until=now + timedelta(seconds=LOCKOUT_DURATION), failed_login_attempts=0)
            .execution_options(synchronize_session=False))
        db.session.commit()
        current_app.logger.warning(
            '[Security] DB-backed account lock triggered after %d failed attempts: %s '
            '(Redis unavailable — lockout is active but NOT cross-worker)',
            attempts, email
        )
        return True, LOCKOUT_DURATION, attempts
    except Exception as e:
        current_app.logger.error(f"[Security] DB failed-login recording failed: {e}")
        db.session.rollback()
        return False, 0, 0


def is_account_locked(email):
    """Check if account is locked due to too many failed attempts."""
    if redis_client:
        try:
            lockout_key = get_lockout_key(email)
            lockout_until = redis_client.get(lockout_key)
            if lockout_until:
                remaining = redis_client.ttl(lockout_key)
                return True, remaining
            return False, 0
        except Exception as e:
            current_app.logger.error(f"Failed to check account lockout via Redis: {e}")
            # Redis error — fall through to DB fallback

    # Redis unavailable or errored: use DB-backed fallback
    current_app.logger.warning('[Security] Redis unavailable for lockout check — using DB fallback')
    return _db_is_account_locked(email)


def record_failed_login(email):
    """Record a failed login attempt. Returns (is_locked, remaining_time, attempt_count)."""
    if redis_client:
        try:
            failed_key = get_failed_login_key(email)

            # Increment failed attempts
            attempts = redis_client.incr(failed_key)

            # Set expiry on first attempt
            if attempts == 1:
                redis_client.expire(failed_key, FAILED_LOGIN_WINDOW)

            # Check if should lock
            if attempts >= MAX_LOGIN_ATTEMPTS:
                lockout_key = get_lockout_key(email)
                redis_client.setex(lockout_key, LOCKOUT_DURATION, 'locked')
                redis_client.delete(failed_key)  # Reset counter

                # Log the lockout
                current_app.logger.warning(f"Account locked due to {attempts} failed attempts: {email}")

                return True, LOCKOUT_DURATION, attempts

            return False, 0, attempts
        except Exception as e:
            current_app.logger.error(f"Failed to record login attempt via Redis: {e}")
            # Redis error — fall through to DB fallback

    # Redis unavailable or errored: use DB-backed fallback
    current_app.logger.warning('[Security] Redis unavailable for failed-login recording — using DB fallback')
    return _db_record_failed_login(email)


def clear_failed_logins(email):
    """Clear failed login counter on successful login."""
    if redis_client:
        try:
            redis_client.delete(get_failed_login_key(email))
        except Exception as e:
            current_app.logger.error(f"Failed to clear login attempts from Redis: {e}")

    # Always clear DB counter on successful login (belt-and-suspenders)
    try:
        user = User.query.filter_by(email=email.lower()).first()
        if user and (user.failed_login_attempts or user.locked_until):
            user.failed_login_attempts = 0
            user.locked_until = None
            db.session.commit()
    except Exception as e:
        current_app.logger.error(f"Failed to clear login attempts from DB: {e}")
        db.session.rollback()


# ============================================================
# IP GEOLOCATION FOR SUSPICIOUS LOGIN DETECTION
# ============================================================

def get_real_client_ip():
    """
    Return the real client IP address as determined by werkzeug's ProxyFix.

    S11 fix: the previous implementation read X-Forwarded-For / X-Real-IP
    directly from the request, making it trivially spoofable — any client
    can inject arbitrary values into those headers. The correct approach is
    to let app/services/proxy_trust.py settle request.remote_addr per
    TRUSTED_PROXY_COUNT and then read request.remote_addr here.
    ProxyFix rewrites remote_addr to the nth-from-right hop in XFF, so only
    the trusted-proxy chain can influence the value; clients cannot.
    """
    # ProxyFix has already set request.remote_addr to the real client IP.
    # Calling .remote_addr directly is both safe and sufficient after S11 fix.
    return request.remote_addr or 'Unknown'


def get_ip_location(ip_address):
    """
    Get location info for an IP address using the local MaxMind GeoLite2 database.

    S10 fix: the previous implementation made a cleartext HTTP request to
    ip-api.com on every login, exposing the user's IP to a third party and to
    any MITM observer. This version performs an entirely local lookup against
    the MMDB file at GEOIP_DB_PATH — no external network call is made.

    Returns a dict with country/city/lat/lon, or None when the database is not
    configured (GEOIP_DB_PATH unset) or the IP is not found. When None is returned
    suspicious-location detection is silently disabled — login continues normally.
    """
    if not ip_address or ip_address in ('127.0.0.1', 'localhost', '::1'):
        return {'country': 'Local', 'country_code': 'LOCAL', 'city': 'Local',
                'lat': 0, 'lon': 0, 'isp': 'Local', 'ip': ip_address}

    # Reader is opened once at startup in create_app() and stored on the app object.
    reader = getattr(current_app._get_current_object(), 'geoip_reader', None)
    if reader is None:
        # GEOIP_DB_PATH not configured — feature gracefully disabled.
        return None

    try:
        import geoip2.errors
        response = reader.city(ip_address)
        return {
            'country': response.country.name or 'Unknown',
            'country_code': response.country.iso_code or 'XX',
            'city': response.city.name or 'Unknown',
            'lat': response.location.latitude or 0,
            'lon': response.location.longitude or 0,
            'isp': None,  # GeoLite2-City doesn't include ISP/org data
            'ip': ip_address,
        }
    except geoip2.errors.AddressNotFoundError:
        return None  # Private/reserved IPs not in the database — normal
    except Exception as e:
        current_app.logger.warning(f'GeoIP2 lookup failed for {ip_address}: {e}')
        return None


def get_known_locations_key(user_id):
    """Get Redis key for tracking known login locations."""
    return f'known_locations:{user_id}'


def get_user_known_locations(user_id):
    """Get list of countries/cities the user has logged in from before."""
    if not redis_client:
        return set()
    
    try:
        locations_key = get_known_locations_key(user_id)
        locations = redis_client.smembers(locations_key)
        if locations:
            return {loc.decode() if isinstance(loc, bytes) else loc for loc in locations}
        return set()
    except Exception as e:
        current_app.logger.error(f"Failed to get known locations: {e}")
        return set()


def register_user_location(user_id, country_code):
    """Register a country as a known login location for the user."""
    if not redis_client or not country_code:
        return
    
    try:
        locations_key = get_known_locations_key(user_id)
        redis_client.sadd(locations_key, country_code)
        # Keep location history for 1 year
        redis_client.expire(locations_key, 365 * 24 * 60 * 60)
    except Exception as e:
        current_app.logger.error(f"Failed to register user location: {e}")


def is_suspicious_location(user_id, current_location):
    """
    Check if login is from a suspicious (new) location.
    Returns (is_suspicious, location_info, known_locations).
    """
    if not current_location:
        return False, None, set()
    
    country_code = current_location.get('country_code', 'XX')
    known_locations = get_user_known_locations(user_id)
    
    # First login - not suspicious, just new
    if not known_locations:
        return False, current_location, known_locations
    
    # Check if this country is new
    is_new_location = country_code not in known_locations and country_code != 'LOCAL'
    
    return is_new_location, current_location, known_locations


def get_known_devices_key(user_id):
    """Get Redis key for tracking known devices."""
    return f'known_devices:{user_id}'


# iPhone and iPad user agents parsed as macOS until GC-102. Their stored
# known-device signatures keep that family, so no false new-device alert follows;
# device_type still tells them apart from Macs.
FINGERPRINT_OS_FAMILIES = {'iOS': 'macOS'}


def get_device_fingerprint():
    """Generate a *stable* device fingerprint for new-device login alerts (S04).

    IMPORTANT: this is a heuristic for "have we seen this browser before?"
    notification signal only — it is NOT an authentication factor and must never
    gate access (it is trivially spoofable via headers).

    The previous implementation hashed the raw User-Agent, so every browser
    auto-update (which only bumps the version number) produced a brand-new
    fingerprint and a false "new device" alert. We instead hash a NORMALISED
    signature built from the browser family, OS family, device type and the
    primary Accept-Language — all of which are stable across version bumps —
    so genuine new-device alerts are not drowned out by update noise.

    Returns (fingerprint, user_agent). The full user_agent is still returned for
    display/audit purposes.
    """
    user_agent = request.headers.get('User-Agent', 'unknown')

    # Parse to families WITHOUT version numbers (parse_user_agent extracts them
    # but we deliberately ignore *_version fields here for stability).
    info = parse_user_agent(user_agent) if user_agent else {}
    operating_system = info.get('os')

    accept_language = request.headers.get('Accept-Language', '')
    primary_lang = accept_language.split(',')[0].strip().lower() if accept_language else ''

    signature = '|'.join([
        info.get('device_type') or 'unknown',
        info.get('browser') or 'unknown',
        FINGERPRINT_OS_FAMILIES.get(operating_system, operating_system) or 'unknown',
        primary_lang or 'unknown',
    ])
    fingerprint = hashlib.sha256(signature.encode('utf-8')).hexdigest()[:16]
    return fingerprint, user_agent


def is_new_device(user_id):
    """Check if this is a new device for the user."""
    if not redis_client:
        return False, None
    
    try:
        fingerprint, user_agent = get_device_fingerprint()
        devices_key = get_known_devices_key(user_id)
        
        # Get known devices
        known_devices = redis_client.smembers(devices_key)
        if known_devices:
            known_devices = {d.decode() if isinstance(d, bytes) else d for d in known_devices}
        else:
            known_devices = set()
        
        is_new = fingerprint not in known_devices
        
        # Get real client IP (not Docker/proxy IP)
        real_ip = get_real_client_ip()
        
        # Get location info for the email
        location_info = get_ip_location(real_ip)
        
        return is_new, {
            'fingerprint': fingerprint,
            'user_agent': user_agent[:200],
            'ip': real_ip,
            'location': location_info
        }
    except Exception as e:
        current_app.logger.error(f"Failed to check new device: {e}")
        return False, None


def register_device(user_id):
    """Register current device as known for the user."""
    if not redis_client:
        return
    
    try:
        fingerprint, _ = get_device_fingerprint()
        devices_key = get_known_devices_key(user_id)
        
        # Add device to known devices set
        redis_client.sadd(devices_key, fingerprint)
        
        # Keep device fingerprints for 90 days
        redis_client.expire(devices_key, 90 * 24 * 60 * 60)
    except Exception as e:
        current_app.logger.error(f"Failed to register device: {e}")


# ============================================================
# DURABLE SESSION AUTHORITY (GC-026)
# ============================================================
# Every authorization checks the database, including while Redis is healthy.
# Redis stores compatibility/cache data and an additional denylist; its absence
# never establishes authorization. Upgrade migration invalidates legacy sessions
# whose old best-effort mirrors could omit a Redis-only revocation.

_REDIS_DEGRADED_LOG_INTERVAL = 300  # seconds — throttle "Redis down" warnings
_redis_degraded_last_logged = 0.0


def _utcnow_naive():
    """Naive UTC 'now' — matches the naive-UTC columns in user_sessions so
    comparisons never mix aware/naive datetimes."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _to_naive_utc(dt):
    """Coerce an (aware or naive) datetime to naive UTC for DB storage/compare."""
    if dt is None:
        return None
    if dt.tzinfo is not None:
        dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
    return dt


def _warn_redis_degraded(context):
    """Emit a throttled WARNING so a Redis outage is loudly visible in the logs
    (a loud degraded state) without flooding them
    on every request."""
    global _redis_degraded_last_logged
    import time
    now = time.time()
    if now - _redis_degraded_last_logged >= _REDIS_DEGRADED_LOG_INTERVAL:
        _redis_degraded_last_logged = now
        current_app.logger.warning(
            '[Security] Redis cache unavailable; durable session checks remain active (%s). '
            'Single-device enforcement, the absolute session wall and logout '
            'revocation are served from the user_sessions table.',
            context,
        )


def _session_unavailable(context, exc):
    # Do not expose SQL, connection URLs, cache keys or credentials in responses.
    current_app.logger.error('[Security] Session store unavailable during %s (%s)', context, type(exc).__name__)
    try:
        db.session.rollback()
    except SQLAlchemyError:
        pass
    raise SessionStoreUnavailable() from exc


def _db_create_session(user_id, jti, absolute_expires_at, *, replace_jti=None, invalidate_existing=False):
    """Commit issuance and any preceding revocation together, before cache writes."""
    from app.models import UserSession
    try:
        now = _utcnow_naive()
        if replace_jti:
            # A conditional write serializes concurrent refreshes on both DBs.
            changed = UserSession.query.filter_by(user_id=user_id, jti=replace_jti, revoked=False).filter(
                UserSession.absolute_expires_at > now).update(
                    {'revoked': True, 'revoked_at': now}, synchronize_session=False)
            if changed != 1:
                db.session.rollback()
                return False
        elif invalidate_existing:
            UserSession.query.filter_by(user_id=user_id, revoked=False).update(
                {'revoked': True, 'revoked_at': now}, synchronize_session=False)
        existing = UserSession.query.filter_by(jti=jti).populate_existing().first()
        if existing:
            # Repeated admission must never revive a revoked identity or extend it.
            if existing.user_id != user_id or existing.revoked or existing.absolute_expires_at <= now:
                db.session.rollback()
                return False
        else:
            db.session.add(UserSession(
                user_id=user_id, jti=jti, absolute_expires_at=_to_naive_utc(absolute_expires_at),
                user_agent=(request.headers.get('User-Agent', 'unknown') or 'unknown')[:255],
                ip=(request.remote_addr or 'unknown')[:45],
            ))
        db.session.commit()
        _db_prune_user_sessions(user_id)
        return True
    except SQLAlchemyError as exc:
        _session_unavailable('issuance', exc)


def _db_validate_session(user_id, jti):
    return _db_get_session_data(user_id, jti) is not None


def _db_get_session_data(user_id, jti):
    """Only a live durable row can establish identity or a refresh deadline."""
    from app.models import UserSession
    try:
        row = UserSession.query.filter_by(user_id=user_id, jti=jti).populate_existing().first()
        if not row or row.revoked or not row.absolute_expires_at or row.absolute_expires_at <= _utcnow_naive():
            return None
        return {
            'created_at': row.created_at.replace(tzinfo=timezone.utc).isoformat() if row.created_at else None,
            'absolute_expires_at': row.absolute_expires_at.replace(tzinfo=timezone.utc).isoformat(),
            'user_agent': row.user_agent, 'ip': row.ip,
        }
    except SQLAlchemyError as exc:
        _session_unavailable('validation', exc)


def _db_revoke_session(user_id, jti):
    """Acknowledge logout only after durable revocation commits."""
    from app.models import UserSession
    try:
        UserSession.query.filter_by(user_id=user_id, jti=jti, revoked=False).update(
            {'revoked': True, 'revoked_at': _utcnow_naive()}, synchronize_session=False)
        db.session.commit()
    except SQLAlchemyError as exc:
        _session_unavailable('revocation', exc)


def _db_revoke_all_sessions(user_id, *, except_jti=None):
    from app.models import UserSession
    try:
        sessions = UserSession.query.filter_by(user_id=user_id, revoked=False)
        if except_jti:
            sessions = sessions.filter(UserSession.jti != except_jti)
        revoked_count = sessions.update(
            {'revoked': True, 'revoked_at': _utcnow_naive()}, synchronize_session=False)
        db.session.commit()
        return revoked_count
    except SQLAlchemyError as exc:
        _session_unavailable('bulk revocation', exc)


def _db_live_sessions(user_id):
    """The user's sessions that still authorize requests, newest first."""
    from app.models import UserSession
    try:
        return UserSession.query.filter(
            UserSession.user_id == user_id,
            UserSession.revoked.is_(False),
            UserSession.absolute_expires_at > _utcnow_naive(),
        ).order_by(UserSession.created_at.desc(), UserSession.id.desc()).all()
    except SQLAlchemyError as exc:
        _session_unavailable('session listing', exc)


def _db_prune_user_sessions(user_id):
    """Opportunistically delete this user's expired rows so the table
    stays bounded even if the daily cleanup job is not running. Best-effort;
    absence of a row is treated as 'invalid' by _db_validate_session, so deleting
    revoked rows does not weaken logout revocation."""
    from app.models import UserSession
    try:
        UserSession.query.filter(
            UserSession.user_id == user_id,
            UserSession.absolute_expires_at <= _utcnow_naive(),
        ).delete(synchronize_session=False)
        db.session.commit()
    except Exception:
        db.session.rollback()


# Keys per SCAN round-trip when clearing a user's sessions. Large enough to
# keep the number of round-trips small, small enough that no single call holds
# Redis for long.
SESSION_SCAN_BATCH = 100


def _clear_cached_sessions(user_id):
    """Best-effort cache cleanup; durable revocation always precedes it."""
    if redis_client:
        try:
            # R4-25: SCAN in bounded batches, never KEYS. KEYS walks the whole
            # keyspace and blocks the server for the duration, and this runs on
            # every password change, logout-everywhere and single-device
            # eviction.
            deleted = 0
            cursor = 0
            while True:
                cursor, session_keys = redis_client.scan(
                    cursor,
                    match=f'session:{user_id}:*',
                    count=SESSION_SCAN_BATCH,
                )
                if session_keys:
                    deleted += redis_client.delete(*session_keys)
                if cursor == 0:
                    break
            current_app.logger.info(f"Invalidated {deleted} sessions for user {user_id}")
        except Exception as e:
            current_app.logger.error(f"Failed to invalidate sessions: {e}")



def invalidate_user_sessions(user_id):
    """Commit revocation before best-effort cache invalidation."""
    _db_revoke_all_sessions(user_id)
    _clear_cached_sessions(user_id)


def create_session(user_id, token_jti, absolute_expires_at=None, *, replace_jti=None, invalidate_existing=False):
    """Create a durable session, then publish its optional Redis cache.

    absolute_expires_at: timezone-aware UTC datetime for the hard session wall
    (non-sliding). When None (initial login), use the configured refresh
    lifetime, with a 48-hour fallback if that setting is not a timedelta. The
    Redis TTL is set to the remaining seconds until that wall.
    """
    now = datetime.now(timezone.utc)
    if absolute_expires_at is None:
        # Initial login — derive from the configured refresh lifetime.
        refresh_expires = current_app.config.get('JWT_REFRESH_TOKEN_EXPIRES')
        if isinstance(refresh_expires, timedelta):
            absolute_expires_at = now + refresh_expires
        else:
            absolute_expires_at = now + timedelta(hours=48)

    if not _db_create_session(user_id, token_jti, absolute_expires_at,
                              replace_jti=replace_jti, invalidate_existing=invalidate_existing):
        raise jwt.InvalidTokenError('Session no longer active')
    if invalidate_existing:
        _clear_cached_sessions(user_id)
    if replace_jti and redis_client:
        try:
            redis_client.delete(f'session:{user_id}:{replace_jti}')
        except Exception:
            _warn_redis_degraded('refresh cache cleanup')

    if redis_client:
        try:
            # TTL = remaining seconds until the absolute wall
            ttl = max(1, int((absolute_expires_at - now).total_seconds()))

            session_key = f'session:{user_id}:{token_jti}'
            session_data = {
                'created_at': now.isoformat(),
                'absolute_expires_at': absolute_expires_at.isoformat(),
                'user_agent': request.headers.get('User-Agent', 'unknown')[:200],
                'ip': request.remote_addr or 'unknown',
            }
            redis_client.setex(session_key, ttl, json.dumps(session_data))
            current_app.logger.info(
                f"Created session {token_jti} for user {user_id}, "
                f"absolute expiry: {absolute_expires_at.isoformat()}"
            )
        except Exception as e:
            current_app.logger.error(f"Failed to create session in Redis: {e}")

    return True


def validate_session(user_id, token_jti, token=None):
    """Shared access/media/refresh policy; Redis can deny but never authorize."""
    if token and redis_client:
        try:
            revoked = bool(redis_client.get(f'blacklist:{token}'))
        except Exception:
            _warn_redis_degraded('token denylist')
        else:
            if revoked:
                _db_revoke_session(user_id, token_jti)
                return False
    return _db_validate_session(user_id, token_jti)


def get_session_data(user_id, token_jti):
    # Cached JSON, including malformed/legacy payloads, is never trusted for the
    # non-sliding deadline. A cache miss is not evidence of authorization either.
    return _db_get_session_data(user_id, token_jti)


# ============================================================
# HTTPONLY COOKIE HELPERS (S05 — JWT tokens moved out of localStorage)
# ============================================================

def _auth_cookie_settings():
    """Return shared kwargs for auth token cookies.

    SEC-03: ``httponly`` and ``samesite`` are hardcoded BY DESIGN and are NOT
    operator-configurable — do not wire them to an env var / config key. A
    private PWA has no legitimate cross-site auth-cookie use, so SameSite=Strict
    is the strongest CSRF posture and must never be weakened to Lax/None. Only
    ``secure`` is env-driven (JWT_COOKIE_SECURE) so HTTP-only local/dev setups can
    still log in while production stays HTTPS-only.
    """
    return dict(
        httponly=True,
        secure=bool(current_app.config.get('JWT_COOKIE_SECURE', False)),
        # SameSite=Strict complements the origin and session-token CSRF boundary.
        samesite='Strict',
    )


def _set_auth_cookies(response, access_token, refresh_token):
    """Attach JWT tokens as httpOnly SameSite=Strict cookies (S05).

    access_token  — short-lived; scoped to all API paths.
    refresh_token — long-lived; scoped to /api/auth/refresh only, so it is
                    never accidentally sent on regular API calls.
    """
    from app.services.cookie_csrf import rotate_csrf_token
    rotate_csrf_token()
    settings = _auth_cookie_settings()

    access_expires = current_app.config.get('JWT_ACCESS_TOKEN_EXPIRES')
    access_max_age = int(access_expires.total_seconds()) if isinstance(access_expires, timedelta) else 3600

    refresh_expires = current_app.config.get('JWT_REFRESH_TOKEN_EXPIRES')
    refresh_max_age = int(refresh_expires.total_seconds()) if isinstance(refresh_expires, timedelta) else 30 * 24 * 3600

    response.set_cookie('access_token', access_token, max_age=access_max_age, path='/', **settings)
    response.set_cookie('refresh_token', refresh_token, max_age=refresh_max_age,
                        path='/api/auth/refresh', **settings)
    return response


def _clear_auth_cookies(response):
    """Expire both auth cookies (used on logout)."""
    from app.services.cookie_csrf import rotate_csrf_token
    rotate_csrf_token()
    settings = _auth_cookie_settings()
    response.set_cookie('access_token', '', max_age=0, path='/', **settings)
    response.set_cookie('refresh_token', '', max_age=0, path='/api/auth/refresh', **settings)
    return response


# ============================================================
# TOTP SECRET ENCRYPTION HELPERS (S06 — 2FA seed moved out of plaintext)
# ============================================================

def _get_totp_secret(user) -> str:
    """Return the plaintext TOTP base32 seed for *user*, decrypting from DB.

    Graceful plaintext fallback: rows written before S06 have a raw base32
    string.  Those rows cannot be decrypted (Fernet returns ''), so we log a
    warning and return the raw value.  The secret is automatically re-encrypted
    next time the user regenerates their 2FA or disables/re-enables it.
    """
    raw = user.two_factor_secret
    if not raw:
        return ''
    try:
        from app.utils.encryption import decrypt_field
        decrypted = decrypt_field(raw)
        if decrypted:
            return decrypted
        # decrypt_field returned '' — Fernet rejected the value: legacy plaintext row.
        current_app.logger.warning(
            '[Security] TOTP secret for user %s could not be decrypted (S06). '
            'Treating as legacy plaintext; will encrypt on next 2FA write.',
            user.id
        )
        return raw
    except Exception as exc:
        current_app.logger.warning(
            '[Security] TOTP secret decryption raised %s for user %s — using raw value.',
            type(exc).__name__, user.id
        )
        return raw


def _set_totp_secret(user, plaintext_secret: str) -> None:
    """Encrypt *plaintext_secret* and store in user.two_factor_secret (S06)."""
    if not plaintext_secret:
        user.two_factor_secret = None
        return
    from app.utils.encryption import encrypt_field
    user.two_factor_secret = encrypt_field(plaintext_secret)


# R4-26: a code of the adjacent 30 s step on either side counts too (a phone clock a little off, or a code read
# as it rolls over).
TOTP_ADJACENT_STEPS = 1


def _matching_totp_step(secret, code):
    """The 30 s step whose code `code` is, newest first within the accepted window, or None."""
    totp = pyotp.TOTP(secret)
    current_step = totp.timecode(datetime.now(timezone.utc))
    for step in range(current_step + TOTP_ADJACENT_STEPS, current_step - TOTP_ADJACENT_STEPS - 1, -1):
        if pyotp.utils.strings_equal(str(code), totp.generate_otp(step)):
            return step
    return None


def _spend_totp_step(user, step):
    """Record `step` as the user's last accepted one unless it is not newer; True when this request spent it.

    One conditional UPDATE, committed at once: of two requests bringing the same code, the second finds the step
    recorded (on PostgreSQL it first waits for the other's row lock), so a code never works twice.
    """
    newer_than_last = or_(User.two_factor_last_step.is_(None), User.two_factor_last_step < step)
    spent = db.session.execute(
        update(User).where(User.id == user.id, newer_than_last).values(two_factor_last_step=step)
        .execution_options(synchronize_session=False))
    db.session.commit()
    return spent.rowcount == 1


def _accept_totp_code(user, code, secret=None):
    """M-4: True when `code` is the user's one-time code and no code of its step or a later one was accepted.

    `secret` defaults to the user's stored one; 2FA setup passes the secret it staged.
    """
    step = _matching_totp_step(secret or _get_totp_secret(user), code)
    if step is None:
        return False
    return _spend_totp_step(user, step)


# ============================================================
# EMAIL OTP SECRET ENCRYPTION HELPERS (S15 — email 2FA seed moved out of plaintext)
# ============================================================

def _get_email_otp_secret(user) -> str:
    """Return the plaintext email-OTP base32 seed for *user*, decrypting from DB.

    S15 fix: user.email_otp_secret was a raw String(32) column identical to
    the pre-S06 two_factor_secret column.  It is now encrypted with Fernet
    (AES-256-GCM) via encrypt_field().

    Graceful plaintext fallback: rows written before S15 have a raw base32
    string.  Those rows cannot be decrypted (decrypt_field returns ''), so we
    log a WARNING and return the raw value.  The secret is automatically
    re-encrypted the next time any email-OTP code path calls
    _set_email_otp_secret().
    """
    raw = user.email_otp_secret
    if not raw:
        return ''
    try:
        from app.utils.encryption import decrypt_field
        decrypted = decrypt_field(raw)
        if decrypted:
            return decrypted
        # decrypt_field returned '' — Fernet rejected the value: legacy plaintext row.
        current_app.logger.warning(
            '[Security] Email OTP secret for user %s could not be decrypted (S15). '
            'Treating as legacy plaintext; will encrypt on next email-OTP write.',
            user.id
        )
        return raw
    except Exception as exc:
        current_app.logger.warning(
            '[Security] Email OTP secret decryption raised %s for user %s — using raw value.',
            type(exc).__name__, user.id
        )
        return raw


def _set_email_otp_secret(user, plaintext_secret: str) -> None:
    """Encrypt *plaintext_secret* and store in user.email_otp_secret (S15)."""
    if not plaintext_secret:
        user.email_otp_secret = None
        return
    from app.utils.encryption import encrypt_field
    user.email_otp_secret = encrypt_field(plaintext_secret)


def _decode_access_token(token):
    """Verify an access credential; legacy or other-purpose JWTs fail closed."""
    payload = jwt.decode(
        token,
        current_app.config['JWT_SECRET_KEY'],
        algorithms=['HS256'],
    )
    if payload.get('type') != 'access':
        raise jwt.InvalidTokenError('Invalid token type')
    return payload


PASSWORD_CHANGE_REQUIRED_CODE = 'PASSWORD_CHANGE_REQUIRED'
# Audit L-5: all an account with a temporary password may do until it sets its own.
PASSWORD_CHANGE_ENDPOINTS = frozenset({
    'auth.change_password', 'auth.validate_password',
    'auth.get_current_user', 'auth.get_offline_identity',  # the profile; signing in reads both
    'auth.logout',
})


def _refuse_until_password_changed(user):
    if not user.must_change_password or request.endpoint in PASSWORD_CHANGE_ENDPOINTS:
        return None
    return jsonify({'error': 'Change your temporary password first.', 'code': PASSWORD_CHANGE_REQUIRED_CODE}), 403


def _presented_access_token():
    """The access token a request presents, first match wins.

      1. httpOnly cookie ``access_token`` (browser clients — S05).
      2. ``Authorization: Bearer <token>`` header (API / non-browser clients).

    None or empty when there is neither; IndexError for an Authorization header without a token.
    """
    token = request.cookies.get('access_token')
    if token or 'Authorization' not in request.headers:
        return token
    return request.headers['Authorization'].split(' ')[1]


def presents_valid_access_token():
    """Whether the request presents an access token whose signature, type and expiry verify, without reading the
    database. token_required still checks the account and the session behind it."""
    try:
        token = _presented_access_token()
    except IndexError:
        return False
    if not token:
        return False
    try:
        _decode_access_token(token)
    except jwt.InvalidTokenError:
        return False
    return True


def token_required(f):
    """Decorator to require a valid JWT access token (see _presented_access_token for where it is looked up)."""
    @wraps(f)
    def decorated(*args, **kwargs):
        try:
            token = _presented_access_token()
        except IndexError:
            return jsonify({'error': 'Invalid token format'}), 401

        if not token:
            return jsonify({'error': 'Token is missing'}), 401

        
        try:
            data = _decode_access_token(token)
            current_user = db.session.get(User, data['user_id'])
            
            if not current_user:
                return jsonify({'error': 'User not found'}), 401
            
            if not current_user.is_active:
                return jsonify({'error': 'Account is disabled'}), 401
            
            # Validate session exists (single device enforcement)
            token_jti = data.get('jti')
            if not token_jti:
                # Old tokens without jti must re-login for security
                return jsonify({'error': 'Session invalid. Please login again.', 'code': 'SESSION_INVALID'}), 401
            
            if not validate_session(current_user.id, token_jti, token):
                return jsonify({'error': 'Session expired. You may have logged in from another device.', 'code': 'SESSION_EXPIRED'}), 401
            
            # Enforce domain policy on every request
            domain_policy_error = _enforce_login_domain_policy(current_user)
            if domain_policy_error:
                return domain_policy_error
            g.offline_identity = offline_identity(current_user, data)
            g.current_session_jti = token_jti
            refusal = _refuse_until_password_changed(current_user)
            if refusal:
                return refusal
            if request.method in {'POST', 'PUT', 'PATCH', 'DELETE'} and not offline_headers_match(request.headers, g.offline_identity):
                return jsonify({'error': 'This offline change belongs to another sign-in session.',
                                'code': 'OFFLINE_IDENTITY_MISMATCH'}), 409
                
        except SQLAlchemyError as exc:
            _session_unavailable('user lookup', exc)
        except jwt.ExpiredSignatureError:
            return jsonify({'error': 'Token has expired'}), 401
        except jwt.InvalidTokenError:
            return jsonify({'error': 'Invalid token'}), 401
        
        return f(current_user, *args, **kwargs)
    
    decorated._csrf_auth = 'bearer-or-cookie'
    return decorated


def token_required_query_param(f):
    """
    Decorator for endpoints that need to accept tokens via query parameter.
    Only for GET requests (e.g., viewing attachments in <img> or <iframe>).

    Token lookup order:
      1. httpOnly cookie ``access_token`` (browser clients — S05).
      2. ``Authorization: Bearer <token>`` header.
      3. HMAC-signed media URL (``?exp=&uid=&sig=`` — S20, replaces JWT query param).
    """
    @wraps(f)
    def decorated(*args, **kwargs):
        token = None

        # 1. httpOnly cookie
        token = request.cookies.get('access_token')

        # 2. Authorization header
        if not token and 'Authorization' in request.headers:
            auth_header = request.headers['Authorization']
            try:
                token = auth_header.split(' ')[1]
            except IndexError:
                pass

        # 3. HMAC-signed media URL (S20: replaces ?token=<JWT>; no credential in URL)
        if not token and request.method == 'GET':
            exp = request.args.get('exp', '')
            uid = request.args.get('uid', '')
            sig = request.args.get('sig', '')
            if exp and uid and sig:
                from app.utils import verify_attachment_signature
                # Derive attachment_id from the URL route kwargs
                attachment_id = kwargs.get('attachment_id')
                try:
                    uid_int = int(uid)
                except (TypeError, ValueError):
                    return jsonify({'error': 'Forbidden or link expired'}), 403
                if attachment_id and verify_attachment_signature(attachment_id, uid_int, exp, sig):
                    signed_user = db.session.get(User, uid_int)
                    if signed_user and signed_user.is_active:
                        return f(signed_user, *args, **kwargs)
                return jsonify({'error': 'Forbidden or link expired'}), 403
        
        if not token:
            return jsonify({'error': 'Token is missing'}), 401
        
        
        try:
            data = _decode_access_token(token)
            current_user = db.session.get(User, data['user_id'])
            
            if not current_user:
                return jsonify({'error': 'User not found'}), 401
            
            if not current_user.is_active:
                return jsonify({'error': 'Account is disabled'}), 401
            
            # Validate session exists (single device enforcement)
            token_jti = data.get('jti')
            if not token_jti:
                return jsonify({'error': 'Session invalid. Please login again.', 'code': 'SESSION_INVALID'}), 401
            
            if not validate_session(current_user.id, token_jti, token):
                return jsonify({'error': 'Session expired. You may have logged in from another device.', 'code': 'SESSION_EXPIRED'}), 401
            
            # Enforce domain policy on every request
            domain_policy_error = _enforce_login_domain_policy(current_user)
            if domain_policy_error:
                return domain_policy_error
            refusal = _refuse_until_password_changed(current_user)
            if refusal:
                return refusal
                
        except SQLAlchemyError as exc:
            _session_unavailable('user lookup', exc)
        except jwt.ExpiredSignatureError:
            return jsonify({'error': 'Token has expired'}), 401
        except jwt.InvalidTokenError:
            return jsonify({'error': 'Invalid token'}), 401
        
        return f(current_user, *args, **kwargs)
    
    return decorated




def admin_required(f):
    """Decorator to require admin privileges."""
    @wraps(f)
    @token_required
    def decorated(current_user, *args, **kwargs):
        if not current_user.is_admin:
            return jsonify({'error': 'Admin access required'}), 403
        
        # Additional domain check: admin routes should only be accessible on admin domain
        # This is redundant with token_required but adds defense in depth
        admin_domain = _config_domain('ADMIN_DOMAIN')
        if admin_domain and not _is_request_on_domain('ADMIN_DOMAIN'):
            return jsonify({'error': 'Admin routes are only accessible from the admin domain'}), 403
        
        return f(current_user, *args, **kwargs)
    return decorated


def generate_tokens(user, invalidate_existing=True, absolute_expires_at=None, offline_generation=None, replace_jti=None):
    """Generate access and refresh tokens with session tracking.

    absolute_expires_at: when provided (refresh path) the new session inherits
    the original login's absolute wall so refresh cannot extend its lifetime.
    """
    # Generate unique session ID (JTI - JWT ID)
    token_jti = secrets.token_urlsafe(16)
    offline_generation = offline_generation or secrets.token_hex(32)
    
    # Invalidate existing sessions if max_sessions is 1 (default)
    max_sessions = getattr(user, 'max_sessions', 1) or 1
    
    # Get token expiry from config (already timedelta objects)
    access_expires = current_app.config.get('JWT_ACCESS_TOKEN_EXPIRES')
    if isinstance(access_expires, timedelta):
        access_exp = datetime.now(timezone.utc) + access_expires
    else:
        access_exp = datetime.now(timezone.utc) + timedelta(hours=1)
    
    refresh_expires = current_app.config.get('JWT_REFRESH_TOKEN_EXPIRES')
    if isinstance(refresh_expires, timedelta):
        refresh_exp = datetime.now(timezone.utc) + refresh_expires
    else:
        refresh_exp = datetime.now(timezone.utc) + timedelta(days=30)
    
    access_token = jwt.encode(
        {
            'user_id': user.id,
            'type': 'access',
            'email': user.email,
            'is_admin': user.is_admin,
            'jti': token_jti,  # Session identifier
            'offline_generation': offline_generation,
            'exp': access_exp
        },
        current_app.config['JWT_SECRET_KEY'],
        algorithm='HS256'
    )
    
    refresh_token = jwt.encode(
        {
            'user_id': user.id,
            'type': 'refresh',
            'jti': token_jti,  # Same session identifier
            'offline_generation': offline_generation,
            'exp': refresh_exp
        },
        current_app.config['JWT_SECRET_KEY'],
        algorithm='HS256'
    )
    
    # Commit the durable session, propagating the original non-sliding deadline.
    create_session(user.id, token_jti, absolute_expires_at=absolute_expires_at,
                   replace_jti=replace_jti, invalidate_existing=invalidate_existing and max_sessions == 1)
    
    return access_token, refresh_token


def _public_signup_closed():
    return jsonify({'error': 'Public signup is disabled. Ask an admin to create your account.'}), 403


UNVERIFIED_ADMIN_DOMAIN_WARNING = (
    'Initial registration refused: ADMIN_DOMAIN is set, but the request did not come through a proxy named in '
    'TRUSTED_PROXIES or TRUSTED_PROXY_COUNT, so its host is whatever the client sent. Register through that '
    'reverse proxy, or create the administrator with ADMIN_EMAIL and ADMIN_PASSWORD.'
)


def _registration_off_admin_domain():
    return jsonify({'error': 'Initial registration is only allowed on the admin domain'}), 403


@auth_bp.route('/register', methods=['POST'])
def register():
    """Register a new user."""
    # Note: rate limiting is applied in create_app() via limiter.limit() on this
    # view function ('5 per hour; 20 per day' per IP). Flask-Limiter's before_request
    # hook enforces it before this function runs — no manual check needed here.

    data = request.get_json()
    
    # Validate required fields
    required = ['email', 'password']
    for field in required:
        if not data.get(field):
            return jsonify({'error': f'{field} is required'}), 400
    
    # Public signup is closed once an admin exists.
    if User.query.filter_by(is_admin=True).first():
        return _public_signup_closed()

    # Initial bootstrap signup can only happen from admin domain when configured. Only a trusted proxy can
    # vouch for the host: a client that reaches the app port directly chooses its own Host header.
    admin_domain_configured = bool(_config_domain('ADMIN_DOMAIN'))
    if admin_domain_configured and not request.environ.get(TRUSTED_PROXY_KEY):
        current_app.logger.warning(UNVERIFIED_ADMIN_DOMAIN_WARNING)
        return _registration_off_admin_domain()
    if admin_domain_configured and not _is_request_on_domain('ADMIN_DOMAIN'):
        return _registration_off_admin_domain()

    # Explicitly block registration from user domain when configured.
    if _is_request_on_domain('USER_DOMAIN'):
        return jsonify({'error': 'Registration is not allowed on the user domain'}), 403

    email = data['email'].strip().lower()
    password = data['password']

    # R2: reject a malformed/over-long address before the existence lookup and
    # the bcrypt cost below.
    email_error = _identity_field_error(email=email)
    if email_error:
        return email_error

    # S03: Enforce the FULL server-side password policy (length / common /
    # breached) — not just a length check. This runs BEFORE any account-existence
    # lookup so password feedback never depends on whether the email exists.
    is_valid, pw_errors, pw_score, pw_strength = validate_password_strength(password)
    if not is_valid:
        return jsonify({
            'error': pw_errors[0] if pw_errors else 'Password is too weak',
            'password_errors': pw_errors,
            'strength_score': pw_score,
            'strength': pw_strength,
        }), 400

    # S03: Account-enumeration hardening.
    # In production this branch is effectively unreachable: public signup is
    # closed once an admin exists (the 403 above), so registration is only open
    # during first-run bootstrap, when there are no accounts to enumerate. As
    # defence-in-depth we still equalise response timing between the
    # "already exists" and "created" paths by burning an equivalent bcrypt cost,
    # so an attacker cannot distinguish the two by latency.
    if User.query.filter_by(email=email).first():
        try:
            from app import bcrypt as _bcrypt
            from app.models.user import _prehash_password
            _bcrypt.generate_password_hash(_prehash_password(password))
        except Exception:
            pass
        return jsonify({'error': 'Email already registered'}), 409

    # Parse name if provided
    first_name = data.get('first_name', '')
    last_name = data.get('last_name', '')
    if data.get('name') and not first_name:
        # Split full name into first/last
        name_parts = data['name'].split(' ', 1)
        first_name = name_parts[0]
        last_name = name_parts[1] if len(name_parts) > 1 else ''

    # R2: validate before writing — these are length-limited DB columns.
    username = data.get('username') or email.split('@')[0]
    field_error = _identity_field_error(
        username=username, first_name=first_name, last_name=last_name,
    ) or _preference_field_error(data)
    if field_error:
        return field_error

    user = User(
        email=email,
        username=username,
        first_name=first_name,
        last_name=last_name,
        language=data.get('language', 'en'),
        timezone=data.get('timezone', 'UTC'),
    )
    user.set_password(password)

    # The check at the top runs without a lock, and several first registrations pass it together while
    # their passwords hash. Decide again under the lock; the commit or rollback below releases it.
    lock_administrators()
    if User.query.filter_by(is_admin=True).first():
        db.session.rollback()
        return _public_signup_closed()
    # SECURITY: Only the first user in the system can become admin through self-registration, and
    # is_admin is NEVER taken from request data. Later admins are created by existing admins only.
    user.is_admin = User.query.count() == 0

    db.session.add(user)
    try:
        db.session.commit()
    except IntegrityError:
        # R2: `username` and `email` are UNIQUE. The pre-checks above race with a
        # concurrent signup (and only `email` is pre-checked at all), so a
        # collision reached the client as a 500.
        db.session.rollback()
        return jsonify({
            'error': 'Username or email already registered',
            'message_key': 'auth.usernameOrEmailTaken',
        }), 409

    # Log registration
    ActivityLog.log(
        event_type='registration',
        event_category='auth',
        user_id=user.id,
        description=f'New user registered: {user.email}',
        success=True
    )
    security_audit.account_created(user.id, user.email)
    
    # Send verification email (if email is enabled)
    if current_app.config.get('MAIL_ENABLED'):
        try:
            from app.services.email_service import email_verification_service
            token = user.generate_verification_token()
            email_verification_service.send_verification_email(user, token)
        except Exception as e:
            current_app.logger.warning(f"Failed to send verification email: {e}")
    
    # Generate tokens
    access_token, refresh_token = generate_tokens(user)
    
    # Tokens delivered via httpOnly cookies only (S05).
    resp = jsonify({
        'message': 'Registration successful',
        'user': user.to_profile_dict(),
    })
    resp.status_code = 201
    _set_auth_cookies(resp, access_token, refresh_token)
    return resp


def parse_user_agent(ua_string):
    """Parse user agent string for device info."""
    if not ua_string:
        return {}
    
    result = {
        'device_type': 'desktop',
        'browser': None,
        'browser_version': None,
        'os': None,
        'os_version': None,
    }
    
    ua_lower = ua_string.lower()
    
    # Device type
    if 'mobile' in ua_lower or ('android' in ua_lower and 'mobile' in ua_lower):
        result['device_type'] = 'mobile'
    elif 'tablet' in ua_lower or 'ipad' in ua_lower:
        result['device_type'] = 'tablet'
    
    # Browser detection
    if 'firefox' in ua_lower:
        result['browser'] = 'Firefox'
        match = re.search(r'firefox[/\s]?([\d.]+)', ua_lower)
        if match:
            result['browser_version'] = match.group(1)
    elif 'edg/' in ua_lower or 'edge/' in ua_lower:
        result['browser'] = 'Edge'
        match = re.search(r'edg[e]?[/\s]?([\d.]+)', ua_lower)
        if match:
            result['browser_version'] = match.group(1)
    elif 'chrome' in ua_lower and 'chromium' not in ua_lower:
        result['browser'] = 'Chrome'
        match = re.search(r'chrome[/\s]?([\d.]+)', ua_lower)
        if match:
            result['browser_version'] = match.group(1)
    elif 'safari' in ua_lower and 'chrome' not in ua_lower:
        result['browser'] = 'Safari'
        match = re.search(r'version[/\s]?([\d.]+)', ua_lower)
        if match:
            result['browser_version'] = match.group(1)
    elif 'opera' in ua_lower or 'opr/' in ua_lower:
        result['browser'] = 'Opera'
    
    # OS detection
    if 'windows' in ua_lower:
        result['os'] = 'Windows'
        if 'windows nt 10' in ua_lower:
            result['os_version'] = '10/11'
        elif 'windows nt 6.3' in ua_lower:
            result['os_version'] = '8.1'
        elif 'windows nt 6.1' in ua_lower:
            result['os_version'] = '7'
    # iPhone and iPad user agents also say "like Mac OS X", so they are matched first.
    elif 'iphone' in ua_lower or 'ipad' in ua_lower:
        result['os'] = 'iOS'
        match = re.search(r'os[/\s]?([\d_]+)', ua_lower)
        if match:
            result['os_version'] = match.group(1).replace('_', '.')
    elif 'mac os x' in ua_lower or 'macintosh' in ua_lower:
        result['os'] = 'macOS'
        match = re.search(r'mac os x[/\s]?([\d_]+)', ua_lower)
        if match:
            result['os_version'] = match.group(1).replace('_', '.')
    elif 'android' in ua_lower:
        result['os'] = 'Android'
        match = re.search(r'android[/\s]?([\d.]+)', ua_lower)
        if match:
            result['os_version'] = match.group(1)
    elif 'linux' in ua_lower:
        result['os'] = 'Linux'
        if 'ubuntu' in ua_lower:
            result['os'] = 'Ubuntu'
        elif 'fedora' in ua_lower:
            result['os'] = 'Fedora'
    
    return result


EVENT_SIGN_IN_BLOCKED_ADDRESS = 'login_blocked_ip'
EVENT_SIGN_IN_BLOCKED_DEVICE = 'login_blocked_device'
ERROR_ADDRESS_BLOCKED = ('Access denied. Your IP address has been blocked due to suspicious activity. '
                         'Contact support if you believe this is an error.')
ERROR_DEVICE_BLOCKED = ('Access denied. This device has been blocked due to suspicious activity. '
                        'Contact support if you believe this is an error.')
BLOCK_TYPE_ADDRESS = 'ip'
BLOCK_TYPE_DEVICE = 'device'
BLOCKED_CALLER_STATUS = 403
FINGERPRINT_PREVIEW_LENGTH = 8


def _blocked_address_refusal(attempt):
    """The refusal for a caller whose address is blocked, or ``None``. A lookup that fails blocks nobody."""
    ip_address = get_real_client_ip()
    try:
        is_blocked, block = BlockedIP.is_blocked(ip_address)
    except Exception as error:
        current_app.logger.error(f'Database error checking blocked IP: {error}')
        return None
    if not is_blocked:
        return None
    ActivityLog.log(
        event_type=EVENT_SIGN_IN_BLOCKED_ADDRESS,
        event_category='auth',
        description=f'Login blocked - IP address blocked: {ip_address}',
        success=False,
        error_message='IP address is blocked',
        extra_data={**attempt, 'ip': ip_address, 'block_id': block.id}
    )
    return jsonify({
        'error': ERROR_ADDRESS_BLOCKED,
        'blocked': True,
        'block_type': BLOCK_TYPE_ADDRESS
    }), BLOCKED_CALLER_STATUS


def _blocked_device_refusal(attempt):
    """The refusal for a caller whose browser is blocked, or ``None``. A lookup that fails blocks nobody."""
    try:
        is_blocked, block = BlockedDevice.is_blocked(request.headers.get('User-Agent', ''))
    except Exception as error:
        current_app.logger.error(f'Database error checking blocked device: {error}')
        db.session.rollback()
        return None
    if not is_blocked:
        return None
    ActivityLog.log(
        event_type=EVENT_SIGN_IN_BLOCKED_DEVICE,
        event_category='auth',
        description=f'Login blocked - device blocked: {block.device_fingerprint[:FINGERPRINT_PREVIEW_LENGTH]}...',
        success=False,
        error_message='Device is blocked',
        extra_data={**attempt, 'device_id': block.id}
    )
    return jsonify({
        'error': ERROR_DEVICE_BLOCKED,
        'blocked': True,
        'block_type': BLOCK_TYPE_DEVICE
    }), BLOCKED_CALLER_STATUS


def _blocked_caller_refusal(attempt):
    """The refusal for a caller whose address or device is blocked, or ``None``.

    Both ways of signing in, the password and the passkey, ask this before they check a credential.
    ``attempt`` is what the activity log keeps about the try: the e-mail typed with a password, the
    method for a passkey.
    """
    return _blocked_address_refusal(attempt) or _blocked_device_refusal(attempt)


@auth_bp.route('/login', methods=['POST'])
def login():
    """Login user with account lockout protection and IP/device blocking."""
    try:
        data = request.get_json()
        if not data:
            return jsonify({'error': 'Invalid request body'}), 400
    except Exception:
        return jsonify({'error': 'Invalid JSON'}), 400
    
    email = data.get('email', '').lower()
    password = data.get('password', '')
    totp_code = data.get('totp_code')
    backup_code = data.get('backup_code', '').upper().replace('-', '').replace(' ', '') if data.get('backup_code') else None
    
    if not email or not password:
        return jsonify({'error': 'Email and password required'}), 400
    
    # S11: request.remote_addr is set by ProxyFix to the real client IP.
    ip_address = request.remote_addr or 'Unknown'

    blocked = _blocked_caller_refusal({'email': email})
    if blocked:
        return blocked

    # Check if account is locked
    locked, remaining_seconds = is_account_locked(email)
    if locked:
        remaining_minutes = remaining_seconds // 60
        ActivityLog.log(
            event_type='login_blocked_lockout',
            event_category='auth',
            description=f'Login blocked - account locked: {email}',
            success=False,
            error_message='Account temporarily locked',
            extra_data={'email': email, 'remaining_seconds': remaining_seconds}
        )
        security_audit.login_locked(email, remaining_seconds // 60)
        return jsonify({
            'error': f'Account temporarily locked. Try again in {remaining_minutes} minutes.',
            'locked': True,
            'retry_after': remaining_seconds
        }), 429
    
    try:
        user = User.query.filter_by(email=email).first()
    except Exception as e:
        current_app.logger.error(f'Database error during login query: {e}')
        db.session.rollback()
        return jsonify({'error': 'Database error. Please try again or contact support.'}), 500
    
    password_matches = user.check_password(password) if user else User.check_password_of_unknown_account(password)
    if not password_matches:
        # Record failed attempt and check for lockout (by email)
        is_locked, lockout_time, attempts = record_failed_login(email)
        
        # Get location info for IP tracking
        location_info = get_ip_location(ip_address)
        
        # Record failed attempt for IP (auto-blocks after 3 attempts)
        try:
            ip_now_blocked, _, ip_attempts = BlockedIP.record_failed_attempt(
                ip_address=ip_address,
                email=email,
                user_id=user.id if user else None,
                location_info=location_info,
                max_attempts=3
            )
        except Exception as e:
            current_app.logger.error(f'Failed to record IP attempt: {e}')
            db.session.rollback()
            ip_now_blocked, _, ip_attempts = False, None, 0
        
        # Log failed login attempt
        ActivityLog.log(
            event_type='login_failed',
            event_category='auth',
            user_id=user.id if user else None,
            description=f'Failed login attempt for email: {email} (attempt {attempts}/{MAX_LOGIN_ATTEMPTS})',
            success=False,
            error_message='Invalid credentials',
            extra_data={
                'email': email, 
                'attempt_number': attempts,
                'ip_attempts': ip_attempts,
                'ip_blocked': ip_now_blocked
            }
        )
        security_audit.login_failed(email, 'Invalid credentials', attempts)
        
        # Check if IP just got blocked
        if ip_now_blocked:
            return jsonify({
                'error': 'Too many failed attempts from this IP address. Access has been blocked.',
                'blocked': True,
                'block_type': 'ip'
            }), 403
        
        if is_locked:
            return jsonify({
                'error': f'Too many failed attempts. Account locked for {LOCKOUT_DURATION // 60} minutes.',
                'locked': True,
                'retry_after': lockout_time
            }), 429
        
        # Show remaining attempts warning after 3 failures
        remaining = MAX_LOGIN_ATTEMPTS - attempts
        if remaining <= 2:
            return jsonify({
                'error': f'Invalid email or password. {remaining} attempts remaining before lockout.'
            }), 401
        
        return jsonify({'error': 'Invalid email or password'}), 401
    
    if not user.is_active:
        # Log blocked login attempt
        ActivityLog.log(
            event_type='login_blocked',
            event_category='auth',
            user_id=user.id,
            description=f'Login blocked - account disabled: {email}',
            success=False,
            error_message='Account disabled'
        )
        return jsonify({'error': 'Account is disabled'}), 401

    domain_policy_error = _enforce_login_domain_policy(user)
    if domain_policy_error:
        ActivityLog.log(
            event_type='login_blocked_domain',
            event_category='auth',
            user_id=user.id,
            description=f'Login blocked by domain policy for: {email}',
            success=False,
            error_message='Domain policy violation',
            extra_data={'host': _request_host(), 'is_admin': user.is_admin}
        )
        return domain_policy_error
    
    # Check 2FA if enabled
    if user.two_factor_enabled:
        if not totp_code and not backup_code:
            return jsonify({
                'requires_2fa': True,
                'message': '2FA code required'
            }), 200
        
        code_valid = False
        used_backup_code = False
        
        # Try TOTP code first, through the check every TOTP gate shares: the
        # adjacent 30 s step counts too (R4-26) and each code works once (M-4).
        # A rejection here also counts toward the M7 account lockout.
        if totp_code:
            code_valid = _accept_totp_code(user, totp_code)
        
        # Try backup code if TOTP failed or wasn't provided. A code works once, also for two
        # sign-ins that bring it at the same moment (audit N-03).
        if not code_valid and backup_code:
            used_backup_code = _spend_backup_code(user, data)
            code_valid = used_backup_code

        if not code_valid:
            # M7: count the failed 2FA attempt toward the email-keyed account
            # lockout. The password was already correct to reach here, so without
            # this an attacker who phished the password could brute-force the
            # 6-digit TOTP, bounded only by the global per-IP rate limit (trivially
            # spread across IPs). record_failed_login shares the SAME counter as
            # password failures (Redis fast path + DB fallback, both email-keyed);
            # a successful 2FA below clears it via clear_failed_logins(email).
            is_locked, lockout_time, attempts = record_failed_login(email)

            # Log failed 2FA attempt
            ActivityLog.log(
                event_type='2fa_failed',
                event_category='auth',
                user_id=user.id,
                description=f'Failed 2FA verification for: {email} (attempt {attempts}/{MAX_LOGIN_ATTEMPTS})',
                success=False,
                error_message='Invalid 2FA code'
            )
            security_audit.two_factor_failed(user.id, user.email)

            # Mirror the password branch's lockout response so 2FA brute force is
            # capped the same way (429 + retry_after).
            if is_locked:
                return jsonify({
                    'error': f'Too many failed attempts. Account locked for {LOCKOUT_DURATION // 60} minutes.',
                    'locked': True,
                    'retry_after': lockout_time
                }), 429

            return jsonify({'error': 'Invalid 2FA code'}), 401
    
    # Clear failed login attempts on successful login
    clear_failed_logins(email)
    
    # Clear IP failed attempts (if not blocked)
    BlockedIP.clear_attempts(ip_address)
    
    # Check for new device / suspicious location only when user has not opted out (S18)
    if user.login_alerts_enabled:
        # Check for new device login
        new_device, device_info = is_new_device(user.id)

        # Check for suspicious location (new country)
        ip_address = get_real_client_ip()
        current_location = get_ip_location(ip_address)
        suspicious_location, location_info, known_locations = is_suspicious_location(user.id, current_location)
    else:
        new_device, device_info = False, {}
        ip_address = get_real_client_ip()
        current_location = None
        suspicious_location, location_info, known_locations = False, None, set()
    
    # Update last login
    user.last_login = datetime.now(timezone.utc)
    db.session.commit()
    
    # Generate tokens
    access_token, refresh_token = generate_tokens(user)
    
    # Register device and location as known (only when alerts are enabled)
    if user.login_alerts_enabled:
        register_device(user.id)
        if location_info and location_info.get('country_code'):
            register_user_location(user.id, location_info['country_code'])
    
    # Send new device login alert email
    if new_device and current_app.config.get('MAIL_ENABLED'):
        try:
            from app.services.email_service import send_new_login_alert
            send_new_login_alert(user, device_info)
        except Exception as e:
            current_app.logger.warning(f"Failed to send new device login alert: {e}")
    
    # Send suspicious location alert (even if same device, new country is suspicious)
    if suspicious_location and current_app.config.get('MAIL_ENABLED'):
        try:
            from app.services.email_service import send_suspicious_location_alert
            send_suspicious_location_alert(user, location_info, list(known_locations))
        except Exception as e:
            current_app.logger.warning(f"Failed to send suspicious location alert: {e}")
    
    # Log successful login
    ActivityLog.log(
        event_type='login_success',
        event_category='auth',
        user_id=user.id,
        description=f'Successful login for: {email}',
        success=True,
        extra_data={
            'used_2fa': user.two_factor_enabled,
            'used_backup_code': used_backup_code if user.two_factor_enabled else False,
            'new_device': new_device,
            'suspicious_location': suspicious_location,
            'ip_address': ip_address,
            'location': location_info
        }
    )
    
    # Security audit log
    location_str = location_info.get('city', '') + ', ' + location_info.get('country', '') if location_info else None
    security_audit.login_success(user.id, user.email, new_device, location_str)
    
    if suspicious_location and location_info:
        previous_countries = ', '.join(known_locations) if known_locations else 'Unknown'
        security_audit.suspicious_location(
            user.id, user.email,
            previous_countries,
            location_info.get('country', 'Unknown')
        )
    
    # Set tokens in httpOnly SameSite=Strict cookies (S05 — removed from JSON body).
    # The JSON response intentionally omits the token strings so they are
    # never accessible to JavaScript on the page origin.
    resp = jsonify({
        'message': 'Login successful',
        'user': user.to_profile_dict(),
        'new_device': new_device,
        'suspicious_location': suspicious_location,
    })
    _set_auth_cookies(resp, access_token, refresh_token)
    return resp


@auth_bp.route('/refresh', methods=['POST'])
def refresh_token():
    """Refresh access token.

    The refresh token is read from the httpOnly ``refresh_token`` cookie
    (S05).  A body ``refresh_token`` field is accepted as a fallback for
    non-browser API clients that cannot use cookies.
    """
    # 1. httpOnly cookie (browser PWA)
    refresh = request.cookies.get('refresh_token')

    # 2. JSON body fallback (non-browser API clients)
    if not refresh:
        data = request.get_json(silent=True) or {}
        refresh = data.get('refresh_token')

    if not refresh:
        return jsonify({'error': 'Refresh token required'}), 400
    
    try:
        payload = jwt.decode(
            refresh,
            current_app.config['JWT_SECRET_KEY'],
            algorithms=['HS256']
        )
        
        if payload.get('type') != 'refresh':
            return jsonify({'error': 'Invalid token type'}), 401
        
        user = db.session.get(User, payload['user_id'])
        if not user or not user.is_active:
            return jsonify({'error': 'User not found or disabled'}), 401
        
        # Validate session still exists
        token_jti = payload.get('jti')
        if not token_jti:
            return jsonify({'error': 'Session invalid. Please login again.', 'code': 'SESSION_INVALID'}), 401
        
        if not validate_session(user.id, token_jti, refresh):
            return jsonify({'error': 'Session expired. Please login again.', 'code': 'SESSION_EXPIRED'}), 401

        # Enforce the configured absolute session wall.
        # Read the original session's absolute_expires_at so it is propagated
        # into the new session (the window does NOT slide on each refresh).
        session_data = get_session_data(user.id, token_jti)
        if not session_data:
            return jsonify({'error': 'Session expired. Please login again.', 'code': 'SESSION_EXPIRED'}), 401
        absolute_expires_at = datetime.fromisoformat(session_data['absolute_expires_at'])

        # H4: atomically mint a NEW session (new jti) and revoke the
        # one presented on this refresh so the previous refresh+access token pair
        # cannot be replayed after rotation. The new session inherits the same
        # absolute wall (absolute_expires_at above), so rotation never slides
        # the window. invalidate_existing=False so only THIS jti is revoked, not
        # every other device the user is signed in on.
        old_jti = token_jti
        access_token, new_refresh = generate_tokens(
            user, invalidate_existing=False, absolute_expires_at=absolute_expires_at,
            offline_generation=offline_identity(user, payload)['generation'], replace_jti=old_jti,
        )

        # Deliver via cookies only (S05); non-browser clients read Set-Cookie.
        resp = jsonify({'message': 'Token refreshed'})
        _set_auth_cookies(resp, access_token, new_refresh)
        return resp
        
    except SQLAlchemyError as exc:
        _session_unavailable('refresh lookup', exc)
    except jwt.ExpiredSignatureError:
        return jsonify({'error': 'Refresh token expired'}), 401
    except jwt.InvalidTokenError:
        return jsonify({'error': 'Invalid refresh token'}), 401


@auth_bp.route('/logout', methods=['POST'])
@token_required
def logout(current_user):
    """Logout user, blacklist the access token, and clear auth cookies."""
    # Resolve the token that was used for this request (cookie or header).
    token = request.cookies.get('access_token')
    if not token:
        token = request.headers.get('Authorization', '').split(' ')[-1]

    # Decode once to recover the jti/exp. verify_exp=False so we can still revoke
    # the session even if the access token has already expired.
    token_jti = None
    token_exp = 0
    try:
        payload = jwt.decode(
            token,
            current_app.config['JWT_SECRET_KEY'],
            algorithms=['HS256'],
            options={'verify_exp': False},
        )
        token_jti = payload.get('jti')
        token_exp = payload.get('exp', 0)
    except Exception:
        pass

    if token_jti:
        _db_revoke_session(current_user.id, token_jti)

    if redis_client:
        try:
            # Blacklist token for its remaining lifetime (skip if already expired).
            ttl = max(0, token_exp - int(datetime.now(timezone.utc).timestamp()))
            if ttl > 0:
                redis_client.setex(f'blacklist:{token}', ttl, '1')

            # Also delete the Redis session key.
            if token_jti:
                redis_client.delete(f'session:{current_user.id}:{token_jti}')
        except Exception:
            pass

    # Log logout
    ActivityLog.log(
        event_type='logout',
        event_category='auth',
        user_id=current_user.id,
        description=f'User logged out: {current_user.email}',
        success=True
    )
    security_audit.logout(current_user.id, current_user.email)

    resp = jsonify({'message': 'Logged out successfully'})
    _clear_auth_cookies(resp)
    return resp


# ---------------------------------------------------------------------------
# Signed-in devices and self-service account deletion (GC-102)
#
# Credential refusals are 403, not 401: the web client treats every 401 as an
# expired session and would sign the person out over a mistyped password.
# ---------------------------------------------------------------------------

MESSAGE_SESSION_CHANGED = 'profile.sessionChanged'
MESSAGE_DELETE_PASSWORD_INVALID = 'profile.deleteAccountPasswordInvalid'
MESSAGE_DELETE_CODE_INVALID = 'profile.deleteAccountCodeInvalid'
MESSAGE_DELETE_LAST_ADMIN = 'profile.deleteAccountLastAdmin'
MESSAGE_DELETE_UNCONFIRMED = 'profile.deleteAccountUnconfirmed'
MESSAGE_DELETE_CONFLICT = 'profile.deleteAccountConflict'
EVENT_SESSION_REVOKED = 'session_revoked'
EVENT_OTHER_SESSIONS_REVOKED = 'other_sessions_revoked'
EVENT_ACCOUNT_DELETION_DENIED = 'account_deletion_denied'


def _session_summary(session, current_jti):
    """One device in the session list: never its jti, IP or raw user agent."""
    device = parse_user_agent(session.user_agent)
    return {
        'id': session.id,
        'browser': device.get('browser'),
        'os': device.get('os'),
        # Refresh replaces the row, so this is the latest sign-in or refresh.
        'last_active_at': isoformat_utc(session.created_at),
        'expires_at': isoformat_utc(session.absolute_expires_at),
        'is_current': session.jti == current_jti,
    }


@auth_bp.route('/sessions', methods=['GET'])
@token_required
def list_sessions(current_user):
    """The caller's signed-in devices."""
    return jsonify({'sessions': [_session_summary(session, g.current_session_jti)
                                 for session in _db_live_sessions(current_user.id)]})


@auth_bp.route('/sessions/<int:session_id>', methods=['DELETE'])
@token_required
def revoke_session(current_user, session_id):
    """Sign out one of the caller's devices."""
    target = next((session for session in _db_live_sessions(current_user.id) if session.id == session_id), None)
    if target is None:
        # A refresh replaces the row, so an id from a loaded list can already be stale.
        return jsonify({'error': 'Session not found', 'message_key': MESSAGE_SESSION_CHANGED}), 404
    jti = target.jti
    _db_revoke_session(current_user.id, jti)
    if redis_client:
        try:
            redis_client.delete(f'session:{current_user.id}:{jti}')
        except Exception:
            _warn_redis_degraded('session revoke cache cleanup')
    ActivityLog.log(
        event_type=EVENT_SESSION_REVOKED,
        event_category='auth',
        user_id=current_user.id,
        description='Signed out one device',
        success=True,
    )
    security_audit.session_invalidated(current_user.id, current_user.email, 1)
    return jsonify({'message': 'Session signed out'})


@auth_bp.route('/sessions/revoke-others', methods=['POST'])
@token_required
def revoke_other_sessions(current_user):
    """Sign out every other device; this one stays signed in."""
    revoked_count = _db_revoke_all_sessions(current_user.id, except_jti=g.current_session_jti)
    # Cached copies never authorize (GC-026), so clearing this device's copy too is harmless.
    _clear_cached_sessions(current_user.id)
    ActivityLog.log(
        event_type=EVENT_OTHER_SESSIONS_REVOKED,
        event_category='auth',
        user_id=current_user.id,
        description='Signed out other devices',
        success=True,
        extra_data={'revoked': revoked_count},
    )
    security_audit.session_invalidated(current_user.id, current_user.email, revoked_count)
    return jsonify({'message': 'Other devices signed out', 'revoked': revoked_count})


def _refuse_account_deletion(user, error, message_key):
    ActivityLog.log(
        event_type=EVENT_ACCOUNT_DELETION_DENIED,
        event_category='auth',
        user_id=user.id,
        description=f'Account deletion denied for: {user.email}',
        success=False,
    )
    return jsonify({'error': error, 'message_key': message_key}), 403


def _last_active_administrator(user):
    """Whether no other active administrator would remain without this account."""
    return user.is_admin and User.query.filter(User.id != user.id).filter_by(
        is_admin=True, is_active=True).first() is None


def _refuse_last_administrator_deletion():
    return jsonify({'error': 'The last active administrator cannot delete their own account',
                    'message_key': MESSAGE_DELETE_LAST_ADMIN}), 400


@auth_bp.route('/account', methods=['DELETE'])
@token_required
def delete_account(current_user):
    """Permanently delete the caller's own account.

    Requires the current password, plus a live TOTP or a backup code while 2FA
    is on. The last active administrator cannot delete their own account.
    """
    body = request.get_json(silent=True)
    data = body if isinstance(body, dict) else {}
    password = data.get('password')
    if _last_active_administrator(current_user):
        return _refuse_last_administrator_deletion()
    if not password or not current_user.check_password(password):
        return _refuse_account_deletion(current_user, 'Password verification failed', MESSAGE_DELETE_PASSWORD_INVALID)
    if current_user.two_factor_enabled and not _second_factor_valid(current_user, data):
        return _refuse_account_deletion(current_user, 'Invalid or missing 2FA code', MESSAGE_DELETE_CODE_INVALID)

    # Audit L-14: decide again under the administrator lock, which the deletion's commit releases.
    lock_administrators()
    db.session.refresh(current_user)
    if _last_active_administrator(current_user):
        db.session.rollback()
        return _refuse_last_administrator_deletion()
    account_id, account_email = current_user.id, current_user.email
    from app.services.deletion import DeletionConflict, delete_owned_data, finish_cleanup
    try:
        # No actor: activity_logs.user_id is a plain FK, so an audit row naming
        # the deleted account would block its deletion.
        operation_id = delete_owned_data(account_id)
    except DeletionConflict as exc:
        db.session.rollback()
        return jsonify({'error': str(exc), 'message_key': MESSAGE_DELETE_CONFLICT}), 409
    except Exception:
        db.session.rollback()
        current_app.logger.exception('Account deletion could not be confirmed')
        return jsonify({'error': 'Could not confirm account deletion. Refresh before retrying; files are retained unless deletion committed.',
                        'message_key': MESSAGE_DELETE_UNCONFIRMED}), 500

    # The database keeps no identity of a deleted account; the restricted security log does.
    security_audit.account_deleted(account_id, account_email)
    response = jsonify({'message': 'Account deleted', 'cleanup': finish_cleanup(operation_id)})
    return _clear_auth_cookies(response)


@auth_bp.route('/me', methods=['GET'])
@token_required
def get_current_user(current_user):
    """Get current user profile."""
    return jsonify(current_user.to_profile_dict())


@auth_bp.route('/offline-identity', methods=['GET'])
@token_required
def get_offline_identity(current_user):
    response = jsonify(g.offline_identity)
    response.headers['Cache-Control'] = 'no-store'
    return response


# A password or code refused by one of the web app's signed-in forms answers 403, not 401.
# The session is sound, and the web client reads every 401 as an expired session: it
# refreshes, retries, and then signs the person out for a mistyped password.
STEP_UP_REFUSED_STATUS = 403


@auth_bp.route('/me', methods=['PUT'])
@token_required
def update_profile(current_user):
    """Update current user profile and preferences."""
    data = request.get_json()
    
    # Sensitive fields that require password verification
    sensitive_fields = ['email', 'username', 'name', 'first_name', 'last_name']
    
    # Check if any sensitive field is being changed
    is_sensitive_change = any(
        field in data and data[field] != getattr(current_user, field if field != 'name' else 'display_name', None)
        for field in sensitive_fields
    )
    
    # If sensitive change, require password (and 2FA if enabled)
    if is_sensitive_change:
        password = data.get('current_password')
        if not password:
            return jsonify({
                'error': 'Password required for account changes',
                'requires_verification': True
            }), STEP_UP_REFUSED_STATUS
        
        if not current_user.check_password(password):
            return jsonify({'error': 'Incorrect password'}), STEP_UP_REFUSED_STATUS
        
        # Check 2FA if enabled
        if current_user.two_factor_enabled:
            totp_code = data.get('totp_code')
            if not totp_code:
                return jsonify({
                    'error': '2FA code required',
                    'requires_2fa': True
                }), STEP_UP_REFUSED_STATUS
            
            if not _accept_totp_code(current_user, totp_code):
                return jsonify({'error': 'Invalid 2FA code'}), STEP_UP_REFUSED_STATUS
    
    # Updateable profile fields.
    # M11: 'username' is deliberately NOT here — it is validated/applied only by
    # the dedicated block below. The generic loop applies values unvalidated, so
    # including 'username' let a blank "" through (clearing the identity and
    # risking a unique-constraint 500 on the next empty write).
    profile_fields = ['first_name', 'last_name']
    
    # Updateable preference fields - these persist user settings
    preference_fields = [
        'language', 'timezone', 'theme', 'currency',
        'distance_unit', 'volume_unit', 'date_format',
        'country_preference',
        # notification_email removed — must use POST /notification-email (GDPR: encryption, consent, double opt-in)
        # Location settings (location_lat/location_lon are parsed separately —
        # see _parse_numeric_preferences)
        'location_name', 'location_auto_detect'
    ]
    
    # Email notification preference fields
    email_notification_fields = [
        'notifications_enabled',
        'alerts_paused',
        'email_insurance_alerts',
        'email_tax_alerts',
        'email_service_alerts',
        'email_reminder_alerts',
        'daily_alerts_enabled',
        'weekly_report_enabled',
        'monthly_report_enabled',
        # alert_days_before is parsed separately — see _parse_numeric_preferences
        'login_alerts_enabled',  # S18: suspicious login/device detection opt-out
    ]
    # Each switch is a plain true or false. A null was stored, shown as on and skipped by every job (FIX-141).
    for field in email_notification_fields:
        if field in data and not isinstance(data[field], bool):
            return jsonify({'error': 'Invalid value', 'message_key': 'validation.invalidValue', 'field': field}), 400
    
    # R2: validate every identity value this request would write, before any of
    # them is applied — same length-limited columns as register.
    _pending_first, _pending_last = None, None
    if 'name' in data:
        _parts = data['name'].split(' ', 1)
        _pending_first = _parts[0]
        _pending_last = _parts[1] if len(_parts) > 1 else ''
    field_error = _identity_field_error(
        email=data['email'].lower().strip() if data.get('email') else None,
        username=data.get('username'),
        first_name=data.get('first_name', _pending_first),
        last_name=data.get('last_name', _pending_last),
    ) or _preference_field_error(data)
    if field_error:
        return field_error

    # R4-12: the numeric preferences, parsed before anything is written so a
    # rejected value cannot leave the valid fields in the same request applied.
    try:
        parsed_preferences = _parse_numeric_preferences(data)
    except InvalidFieldError as invalid:
        payload, status = invalid_field_response(invalid)
        return jsonify(payload), status

    if 'dashboard_layout' in data:
        expected = None
        if 'expected_dashboard_layout' in data:
            try:
                expected = dashboard_layout.validate_layout(data['expected_dashboard_layout'])
            except ValueError as exc:
                return jsonify({'error': str(exc), 'field': 'expected_dashboard_layout',
                                'message_key': 'validation.invalidValue'}), 400
        try:
            layout = dashboard_layout.prepare_update(current_user, data['dashboard_layout'], expected=expected)
        except dashboard_layout.LayoutConflict:
            return jsonify({'error': 'The dashboard changed. Reload it before saving.',
                            'code': 'DASHBOARD_LAYOUT_CONFLICT'}), 409
        except ValueError as exc:
            return jsonify({'error': str(exc), 'field': 'dashboard_layout',
                            'message_key': 'validation.invalidValue'}), 400

    # Handle 'name' field (split into first/last)
    if 'name' in data:
        name_parts = data['name'].split(' ', 1)
        current_user.first_name = name_parts[0]
        current_user.last_name = name_parts[1] if len(name_parts) > 1 else ''

    # Handle email update with validation
    if 'email' in data and data['email']:
        new_email = data['email'].lower().strip()
        if new_email != current_user.email:
            # Check if email is already taken by another user
            existing = User.query.filter(
                User.email == new_email,
                User.id != current_user.id
            ).first()
            if existing:
                return jsonify({'error': 'Email is already in use'}), 400
            current_user.email = new_email

            # M1: "verified" is an assertion about a SPECIFIC address — it must
            # not carry over to the new one (otherwise the Profile UI shows a
            # false green "verified" and password-reset/notification mail would
            # go to an address the system wrongly treats as confirmed). Clear the
            # flag + any stale token, and (if mail is on) send a fresh
            # verification. Best-effort: a mail failure must never break the
            # profile update (the frontend surfaces the unverified state and a
            # Resend button regardless).
            current_user.email_verified = False
            current_user.email_verification_token = None
            current_user.email_verification_expires = None
            if current_app.config.get('MAIL_ENABLED'):
                try:
                    from app.services.email_service import email_verification_service
                    token = current_user.generate_verification_token()
                    email_verification_service.send_verification_email(current_user, token)
                except Exception as e:
                    current_app.logger.warning(f'Verification email on address change failed: {e}')

    # Handle username update with validation
    # M11: reject blank/whitespace-only usernames outright (400) before any
    # write. This is now the ONLY path that mutates the username.
    if 'username' in data and not (data['username'] or '').strip():
        return jsonify({'error': 'Username cannot be empty'}), 400
    if 'username' in data and data['username']:
        new_username = data['username'].strip()
        if new_username != current_user.username:
            # Check if username is already taken by another user
            existing = User.query.filter(
                User.username == new_username,
                User.id != current_user.id
            ).first()
            if existing:
                return jsonify({'error': 'Username is already in use'}), 400
            current_user.username = new_username
    
    # Update profile fields
    for field in profile_fields:
        if field in data:
            setattr(current_user, field, data[field])
    
    # Update preference fields — coordinates were parsed above.
    for field in preference_fields:
        if field in data:
            setattr(current_user, field, data[field])

    # Update email notification fields
    for field in email_notification_fields:
        if field in data:
            setattr(current_user, field, data[field])

    for field, value in parsed_preferences.items():
        setattr(current_user, field, value)
    if 'dashboard_layout' in data:
        dashboard_layout.set_layout(current_user, layout)
    
    db.session.commit()
    
    return jsonify({
        'message': 'Profile updated',
        'user': current_user.to_profile_dict(include_private=True)
    })


@auth_bp.route('/password', methods=['PUT'])
@token_required
def change_password(current_user):
    """Change user password with enhanced security validation."""
    data = request.get_json()
    
    current_password = data.get('current_password')
    new_password = data.get('new_password')
    confirm_password = data.get('confirm_password')
    
    if not current_password or not new_password:
        return jsonify({'error': 'Current and new password required'}), 400
    
    # Verify password confirmation
    if confirm_password and new_password != confirm_password:
        return jsonify({'error': 'New passwords do not match'}), 400
    
    if not current_user.check_password(current_password):
        return jsonify({'error': 'Current password is incorrect'}), STEP_UP_REFUSED_STATUS
    
    # Check 2FA if enabled
    if current_user.two_factor_enabled:
        totp_code = data.get('totp_code')
        if not totp_code:
            return jsonify({
                'error': '2FA code required',
                'requires_2fa': True
            }), STEP_UP_REFUSED_STATUS
        
        if not _accept_totp_code(current_user, totp_code):
            return jsonify({'error': 'Invalid 2FA code'}), STEP_UP_REFUSED_STATUS
    
    # Validate password strength
    is_valid, errors, score, strength = validate_password_strength(new_password)
    
    if not is_valid:
        return jsonify({
            'error': errors[0] if errors else 'Password is too weak',
            'password_errors': errors,
            'strength_score': score,
            'strength': strength
        }), 400
    
    # Check that new password is different from current
    if current_user.check_password(new_password):
        return jsonify({'error': 'New password must be different from current password'}), 400
    
    current_user.set_password(new_password)
    current_user.must_change_password = False  # Clear the forced password change flag
    # M-3: a new password ends every other session (a stolen one is why people change it); this one stays.
    # The revocation commits the new password with it, so neither lands without the other.
    _db_revoke_all_sessions(current_user.id, except_jti=g.current_session_jti)
    _clear_cached_sessions(current_user.id)
    
    # Log password change
    ActivityLog.log(
        event_type='password_change',
        event_category='auth',
        user_id=current_user.id,
        description=f'Password changed for: {current_user.email}',
        success=True
    )
    security_audit.password_change(current_user.id, current_user.email, success=True)
    
    return jsonify({
        'message': 'Password changed successfully',
        'strength': strength,
        'strength_score': score
    })


@auth_bp.route('/password/validate', methods=['POST'])
@token_required
def validate_password(current_user):
    """Validate password strength without changing it. Includes breach check."""
    data = request.get_json()
    password = data.get('password', '')
    
    is_valid, errors, score, strength = validate_password_strength(password)
    
    # Check for breach count separately for detailed feedback
    breach_count = check_password_breach(password)
    
    return jsonify({
        'is_valid': is_valid,
        'errors': errors,
        'strength_score': score,
        'strength': strength,
        'breach_count': breach_count,
        'is_breached': breach_count > 0
    })


@auth_bp.route('/password/check', methods=['POST'])
def check_password_public():
    """Public endpoint to check password strength during registration.
    Rate limited to prevent abuse.
    """
    data = request.get_json()
    password = data.get('password', '')
    
    if not password:
        return jsonify({'error': 'Password required'}), 400
    
    is_valid, errors, score, strength = validate_password_strength(password)
    breach_count = check_password_breach(password)
    
    return jsonify({
        'is_valid': is_valid,
        'errors': errors,
        'strength_score': score,
        'strength': strength,
        'breach_count': breach_count,
        'is_breached': breach_count > 0
    })


# The app mark sits in the middle of the 2FA QR. Kept well under what
# ERROR_CORRECT_H can recover (30% of the symbol): at 18% of the width the mark
# covers ~3% of the area, and the quiet ring around it keeps the finder pattern
# search from running into artwork.
QR_LOGO_RATIO = 0.18
QR_LOGO_PAD_RATIO = 0.22
QR_LOGO_FILENAME = 'logo-192.png'


def _overlay_app_mark(qr_image):
    """Composite the app mark onto the centre of a rendered QR code.

    Returns the image untouched if the mark cannot be read, so a missing or
    unreadable asset can never stop a user enabling 2FA.
    """
    from PIL import Image, ImageDraw

    mark_path = app_mark_path(QR_LOGO_FILENAME)
    if not mark_path:
        current_app.logger.warning('2FA QR mark not found — rendering a plain code')
        return qr_image

    try:
        mark = Image.open(mark_path).convert('RGBA')
    except Exception as exc:
        current_app.logger.warning(f'2FA QR mark unreadable ({mark_path}): {exc}')
        return qr_image

    width = qr_image.size[0]
    pad_side = int(width * QR_LOGO_PAD_RATIO)
    mark_side = int(width * QR_LOGO_RATIO)

    # A quiet pad behind the mark: without it the dark artwork merges into the
    # surrounding modules and scanners lose the local contrast.
    pad = Image.new('RGBA', (pad_side, pad_side), (0, 0, 0, 0))
    ImageDraw.Draw(pad).rounded_rectangle(
        (0, 0, pad_side - 1, pad_side - 1),
        radius=int(pad_side * 0.18),
        fill=(255, 255, 255, 255),
    )
    mark = mark.resize((mark_side, mark_side), Image.LANCZOS)
    pad.alpha_composite(mark, ((pad_side - mark_side) // 2, (pad_side - mark_side) // 2))

    composed = qr_image.convert('RGBA')
    composed.alpha_composite(pad, ((width - pad_side) // 2, (qr_image.size[1] - pad_side) // 2))
    return composed.convert('RGB')


TWO_FACTOR_ALREADY_ENABLED = '2FA is already enabled'


@auth_bp.route('/2fa/setup', methods=['POST'])
@token_required
def setup_2fa(current_user):
    """Generate TOTP secret and QR code for 2FA setup.

    S24 fix — two changes:
    1. The secret is staged in Redis (TTL 10 min) rather than committed to the
       database immediately.  If the user abandons the setup flow the secret
       expires automatically and is never persisted.  On Redis unavailability we
       fall back to the old behaviour (store in DB) so the feature degrades
       gracefully rather than failing hard.
    2. The raw provisioning_uri is omitted from the response — it encodes the
       secret verbatim in a URL-parseable form and is redundant with the QR
       code image.  The frontend only reads `qr_code` and `secret`.
    """
    if current_user.two_factor_enabled:
        return jsonify({'error': TWO_FACTOR_ALREADY_ENABLED}), 400

    # Generate a fresh base32 TOTP secret.
    secret = pyotp.random_base32()

    # S24: Stage the plaintext secret in Redis for 10 minutes rather than
    # writing it to the database before the user has confirmed setup.
    # Key: '2fa_pending:<user_id>'  Value: plaintext base32 secret
    _pending_key = f'2fa_pending:{current_user.id}'
    _stored_in_redis = False
    if redis_client:
        try:
            redis_client.setex(_pending_key, 600, secret)  # 10-minute TTL
            _stored_in_redis = True
        except Exception as exc:
            current_app.logger.warning(
                f'[2FA setup] Redis write failed for user {current_user.id}: {exc}. '
                'Falling back to DB staging.'
            )

    if not _stored_in_redis:
        # Fallback: store encrypted in DB so verify_2fa() can still succeed.
        _set_totp_secret(current_user, secret)
        db.session.commit()

    # Build provisioning URI for the QR code image only.
    totp = pyotp.TOTP(secret)
    app_name = current_app.config.get('APP_NAME', 'GearCargo')
    uri = totp.provisioning_uri(
        name=current_user.email,
        issuer_name=app_name
    )

    # Render QR code as a PNG data URI, with the app mark in the middle so the
    # code is recognisably GearCargo's in the authenticator's camera view.
    # ERROR_CORRECT_H recovers 30% of the symbol, which is what pays for the
    # area the mark covers (QR_LOGO_RATIO is a fraction of that budget).
    qr = qrcode.QRCode(
        version=1,
        box_size=10,
        border=5,
        error_correction=qrcode.constants.ERROR_CORRECT_H,
    )
    qr.add_data(uri)
    qr.make(fit=True)
    img = qr.make_image(fill_color='black', back_color='white').convert('RGB')
    img = _overlay_app_mark(img)
    buffer = io.BytesIO()
    img.save(buffer, format='PNG')
    qr_base64 = base64.b64encode(buffer.getvalue()).decode()

    # S24: provisioning_uri is intentionally NOT returned — it contains the
    # raw secret in a URL-parseable form and the frontend does not use it.
    return jsonify({
        'secret': secret,
        'qr_code': f'data:image/png;base64,{qr_base64}',
    })


@auth_bp.route('/2fa/verify', methods=['POST'])
@token_required
def verify_2fa(current_user):
    """Verify and enable 2FA.

    S24 fix: reads the pending secret from Redis (staged by setup_2fa) rather
    than from the database.  Only on successful TOTP verification is the secret
    encrypted and persisted to the DB, eliminating the window where an
    unconfirmed secret exists in the database.

    Fallback: if the Redis key is absent (Redis unavailable, or the 10-minute
    TTL expired, or setup fell back to DB storage) we fall through to reading
    the encrypted secret from user.two_factor_secret — identical to the
    previous behaviour.
    """
    data = request.get_json()
    code = data.get('code')

    if not code:
        return jsonify({'error': 'Verification code required'}), 400
    # Finding acf_af50475e: turning 2FA on hands out backup codes and locks the account to an authenticator, so it
    # takes the password, as adding a passkey does; a session alone could install someone else's. Checked before
    # the code, which a refusal must not spend.
    if current_user.two_factor_enabled:
        return jsonify({'error': TWO_FACTOR_ALREADY_ENABLED}), 400
    refusal = step_up_refusal(current_user, data)
    if refusal:
        return refusal

    # S24: Try to consume the pending secret from Redis first.
    _pending_key = f'2fa_pending:{current_user.id}'
    pending_secret = None
    if redis_client:
        try:
            raw = redis_client.get(_pending_key)
            if raw:
                pending_secret = raw.decode()
        except Exception as exc:
            current_app.logger.warning(
                f'[2FA verify] Redis read failed for user {current_user.id}: {exc}. '
                'Falling back to DB-stored secret.'
            )

    if pending_secret:
        # Happy path: secret was staged in Redis.
        if not _accept_totp_code(current_user, code, secret=pending_secret):
            return jsonify({'error': 'Invalid verification code'}), STEP_UP_REFUSED_STATUS
        # TOTP verified — now encrypt and persist the secret.
        _set_totp_secret(current_user, pending_secret)
        try:
            redis_client.delete(_pending_key)
        except Exception:
            pass  # Non-critical — key will expire via TTL anyway.
    else:
        # Fallback: Redis unavailable, TTL expired, or setup stored directly
        # in DB (Redis was down at setup time).
        if not current_user.two_factor_secret:
            return jsonify({'error': 'Please setup 2FA first'}), 400
        if not _accept_totp_code(current_user, code):
            return jsonify({'error': 'Invalid verification code'}), STEP_UP_REFUSED_STATUS
    
    # Generate backup codes
    import secrets
    backup_codes = [secrets.token_hex(4).upper() for _ in range(10)]
    
    # Store hashed backup codes for security
    from werkzeug.security import generate_password_hash
    hashed_codes = [generate_password_hash(code, method='pbkdf2:sha256') for code in backup_codes]
    
    current_user.two_factor_backup_codes = hashed_codes
    current_user.two_factor_enabled = True
    db.session.commit()
    
    # Log 2FA enabled
    ActivityLog.log(
        event_type='2fa_enabled',
        event_category='auth',
        user_id=current_user.id,
        description=f'2FA enabled for: {current_user.email}',
        success=True
    )
    security_audit.two_factor_change(current_user.id, current_user.email, enabled=True)
    
    return jsonify({
        'message': '2FA enabled successfully',
        'backup_codes': backup_codes,  # Return plain codes only once
    })


def _second_factor_valid(user, data):
    """A live TOTP code or an unused backup code; never says which one failed.

    The matching backup code is not consumed: every caller ends it anyway
    (disabling 2FA wipes every code, regenerating replaces them all, account
    deletion removes the account).
    """
    totp_code = data.get('totp_code')
    # Live TOTP first, through the check every TOTP gate shares (adjacent step, each code once).
    if totp_code and user.two_factor_secret and _accept_totp_code(user, totp_code):
        return True
    # Same normalization and hash loop as login. Skipped while empty: every
    # check is a deliberately slow hash.
    backup_code = str(data.get('backup_code') or '').upper().replace('-', '').replace(' ', '')
    if not backup_code or not user.two_factor_backup_codes:
        return False
    from werkzeug.security import check_password_hash
    return any(check_password_hash(hashed_code, backup_code) for hashed_code in user.two_factor_backup_codes)


STEP_UP_PASSWORD_REFUSAL = 'Password verification failed'


def step_up_refusal(user, data):
    """None when `data` brings the account's password and, with two-factor sign-in on, a second factor (a live
    TOTP code or an unused backup code); otherwise the answer that refuses the request."""
    password = data.get('password')
    if not password or not user.check_password(password):
        return jsonify({'error': STEP_UP_PASSWORD_REFUSAL, 'requires_verification': True}), STEP_UP_REFUSED_STATUS
    if user.two_factor_enabled and not _second_factor_valid(user, data):
        return jsonify({'error': ERROR_SECOND_FACTOR_INVALID, 'requires_2fa': True}), STEP_UP_REFUSED_STATUS
    return None


@auth_bp.route('/2fa/disable', methods=['POST'])
@token_required
def disable_2fa(current_user):
    """Disable 2FA.

    L7: turning off the second factor requires BOTH the account password AND a
    valid second factor — a live TOTP code or an unused backup code. Password
    alone meant a phished password plus a hijacked session could strip 2FA,
    which is exactly the attack 2FA is meant to stop. A user who lost their
    authenticator uses one of the 10 backup codes issued at setup (the standard
    recovery path).
    """
    data = request.get_json() or {}
    password = data.get('password')

    if not password or not current_user.check_password(password):
        return jsonify({'error': 'Password verification failed'}), STEP_UP_REFUSED_STATUS

    # Second-factor challenge. Only meaningful while 2FA is actually enabled; if
    # it is already off, this endpoint stays an idempotent no-op.
    if current_user.two_factor_enabled and not _second_factor_valid(current_user, data):
        ActivityLog.log(
            event_type='2fa_disable_denied',
            event_category='auth',
            user_id=current_user.id,
            description=f'2FA disable denied (invalid/missing second factor) for: {current_user.email}',
            success=False
        )
        return jsonify({'error': 'Invalid or missing 2FA code'}), STEP_UP_REFUSED_STATUS

    current_user.two_factor_enabled = False
    current_user.two_factor_secret = None
    current_user.two_factor_backup_codes = None
    db.session.commit()
    
    # Log 2FA disabled
    ActivityLog.log(
        event_type='2fa_disabled',
        event_category='auth',
        user_id=current_user.id,
        description=f'2FA disabled for: {current_user.email}',
        success=True
    )
    security_audit.two_factor_change(current_user.id, current_user.email, enabled=False)
    
    return jsonify({'message': '2FA disabled successfully'})


@auth_bp.route('/2fa/verify-backup', methods=['POST'])
@token_required
def verify_backup_code(current_user):
    """Verify a backup code during login."""
    data = request.get_json()
    backup_code = data.get('backup_code', '').upper().replace('-', '').replace(' ', '')
    
    if not backup_code:
        return jsonify({'error': 'Backup code required'}), 400
    
    if not current_user.two_factor_backup_codes:
        return jsonify({'error': 'No backup codes available'}), 400
    
    # Audit N-03: spent through the same check as sign-in, so a code is taken once across both.
    if not _spend_backup_code(current_user, data):
        return jsonify({'error': 'Invalid backup code'}), 401

    return jsonify({
        'message': 'Backup code verified',
        'remaining_codes': len(current_user.two_factor_backup_codes or [])
    })


EVENT_BACKUP_REGENERATION_DENIED = '2fa_backup_regeneration_denied'
ERROR_SECOND_FACTOR_INVALID = 'Invalid or missing 2FA code'


@auth_bp.route('/2fa/regenerate-backup', methods=['POST'])
@token_required
def regenerate_backup_codes(current_user):
    """Regenerate backup codes.

    Audit N-02: needs the password AND a second factor (a live TOTP code or an
    unused backup code), as disabling 2FA does. With the password alone, a
    session holder could mint ten fresh codes and use one to disable 2FA or to
    sign in.
    """
    data = request.get_json()
    password = data.get('password')
    
    if not password or not current_user.check_password(password):
        return jsonify({'error': 'Password verification failed'}), STEP_UP_REFUSED_STATUS
    
    if not current_user.two_factor_enabled:
        return jsonify({'error': '2FA is not enabled'}), 400

    if not _second_factor_valid(current_user, data):
        ActivityLog.log(
            event_type=EVENT_BACKUP_REGENERATION_DENIED,
            event_category='auth',
            user_id=current_user.id,
            description=f'Backup code regeneration denied (invalid/missing second factor) for: {current_user.email}',
            success=False
        )
        return jsonify({'error': ERROR_SECOND_FACTOR_INVALID}), STEP_UP_REFUSED_STATUS

    # Generate new backup codes
    import secrets
    backup_codes = [secrets.token_hex(4).upper() for _ in range(10)]
    
    # Store hashed backup codes
    from werkzeug.security import generate_password_hash
    hashed_codes = [generate_password_hash(code, method='pbkdf2:sha256') for code in backup_codes]
    
    current_user.two_factor_backup_codes = hashed_codes
    db.session.commit()
    
    return jsonify({
        'message': 'Backup codes regenerated',
        'backup_codes': backup_codes,
    })


@auth_bp.route('/2fa/status', methods=['GET'])
@token_required
def get_2fa_status(current_user):
    """Get 2FA status for current user."""
    return jsonify({
        'enabled': current_user.two_factor_enabled,
        'has_backup_codes': bool(current_user.two_factor_backup_codes),
        'backup_codes_count': len(current_user.two_factor_backup_codes) if current_user.two_factor_backup_codes else 0
    })


def _reserve_password_reset(user_id):
    """True for the one job that may send the account a fresh reset email; it starts the cooldown.

    R4-04: the per-IP limit registered in create_app() cannot stop a distributed
    bomb aimed at ONE address, and every request rotated the reset token —
    killing the link the victim may be about to click. So the send is also
    throttled per account. Mirrors ``_resend_cooldown_elapsed``: there is no
    "issued at" column, and the token TTL is fixed, so the issue time is derived
    from the stored expiry. Deliberately NOT Redis-backed — password recovery
    must keep working (and stay throttled) during a Redis outage.

    Audit N-05: the database checks the cooldown as it writes the new expiry, and the row stays
    locked until the caller commits the token. The check used to be made on the account as the
    job had read it, so jobs that read it together all passed: each mailed a link and replaced
    the token of the one before.
    """
    from app.models.user import PASSWORD_RESET_TTL_HOURS

    # Aware UTC, as generate_reset_token writes the column.
    new_expiry = datetime.now(timezone.utc) + timedelta(hours=PASSWORD_RESET_TTL_HOURS)
    no_link_out = User.password_reset_expires.is_(None)  # never requested, or already used
    last_link_older_than_cooldown = User.password_reset_expires <= new_expiry - PASSWORD_RESET_COOLDOWN
    reserved = db.session.execute(
        update(User)
        .where(User.id == user_id, or_(no_link_out, last_link_older_than_cooldown))
        .values(password_reset_expires=new_expiry)
        .execution_options(synchronize_session=False))
    return reserved.rowcount == 1


PASSWORD_RESET_TASK = 'password reset e-mail'


def send_password_reset(email):
    """Issue a reset token and e-mail it, when the address has an account and its cooldown allows.

    Runs from the task queue. Within the cooldown it skips BOTH the send and the token rotation, so a
    repeat request can never be used to invalidate a link the user is still holding.
    """
    from app.services.email_service import PasswordResetEmailService
    user = User.query.filter_by(email=email).first()
    if not user or not _reserve_password_reset(user.id):
        # A refused reservation that waited for another job still holds the account's row.
        db.session.rollback()
        return
    token = user.generate_reset_token()
    db.session.commit()
    PasswordResetEmailService.send_password_reset_email(user, token)


@auth_bp.route('/password-reset/request', methods=['POST'])
def request_password_reset():
    """Request password reset email."""
    from app.services import task_queue

    data = request.get_json()
    email = data.get('email', '').lower()

    if not email:
        return jsonify({'error': 'Email is required'}), 400

    # Always the same answer, after the same work for every address (audit L-16): the account lookup,
    # the token and the e-mail happen in the background, so the answer time cannot tell which
    # addresses have an account.
    if current_app.config.get('MAIL_ENABLED'):
        try:
            task_queue.enqueue_task(send_password_reset, email, description=PASSWORD_RESET_TASK)
        except task_queue.QueueUnavailable:
            # Sending here would make the answer slower for an account; the person can ask again.
            current_app.logger.warning('Password reset e-mail not sent: the task queue is unavailable')

    return jsonify({
        'message': 'Request received. If that address has an account and e-mail is set up here, a reset link is sent.'
    })


@auth_bp.route('/password-reset/verify', methods=['POST'])
def verify_reset_token():
    """Verify password reset token."""
    data = request.get_json()
    token = data.get('token')
    new_password = data.get('new_password')
    
    if not token or not new_password:
        return jsonify({'error': 'Token and new password required'}), 400
    
    user = User.verify_reset_token(token)
    
    if not user:
        return jsonify({'error': 'Invalid or expired reset token'}), 401

    # S03: enforce the full password policy (length / common / breached),
    # consistent with /change-password.
    is_valid, pw_errors, pw_score, pw_strength = validate_password_strength(new_password)
    if not is_valid:
        return jsonify({
            'error': pw_errors[0] if pw_errors else 'Password is too weak',
            'password_errors': pw_errors,
            'strength_score': pw_score,
            'strength': pw_strength,
        }), 400

    user.set_password(new_password)
    user.password_reset_token = None
    user.password_reset_expires = None

    # Commit the password change and revocation together.
    invalidate_user_sessions(user.id)

    return jsonify({'message': 'Password reset successfully'})


# ============================================================
# EMAIL VERIFICATION ENDPOINTS
# ============================================================

@auth_bp.route('/email/send-verification', methods=['POST'])
@token_required
def send_verification_email(current_user):
    """Send email verification email to current user."""
    from app.services.email_service import email_verification_service
    
    if current_user.email_verified:
        return jsonify({'message': 'Email already verified'}), 200
    
    if not current_app.config.get('MAIL_ENABLED'):
        return jsonify({'error': 'Email service is not enabled'}), 503
    
    # Generate verification token
    token = current_user.generate_verification_token()
    
    # Send verification email
    success = email_verification_service.send_verification_email(current_user, token)
    
    if success:
        return jsonify({'message': 'Verification email sent'})
    else:
        return jsonify({'error': 'Failed to send verification email'}), 500


# Same rule as STEP_UP_REFUSED_STATUS: a link that no longer verifies says nothing about the
# session, so never 401. The web app opens an e-mailed link by itself, and a 401 signed out
# whoever clicked an old or already-used one while signed in.
VERIFICATION_LINK_REFUSED_STATUS = STEP_UP_REFUSED_STATUS


@auth_bp.route('/email/verify', methods=['POST'])
def verify_email():
    """Verify email with token."""
    data = request.get_json()
    token = data.get('token')
    
    if not token:
        return jsonify({'error': 'Token is required'}), 400
    
    user = User.verify_email_token(token)
    
    if not user:
        return jsonify({'error': 'Invalid or expired verification token'}), VERIFICATION_LINK_REFUSED_STATUS
    
    user.mark_email_verified()

    # Cross-sync: if notification email matches account email, verify notification email too
    if user.notification_email and user.notification_email_hash:
        from app.utils.encryption import hash_email
        if hash_email(user.email) == user.notification_email_hash:
            user.notification_email_verified = True
    
    # Log the verification
    ActivityLog.log(
        event_type='email_verified',
        event_category='auth',
        user_id=user.id,
        description=f'Email verified for: {user.email}',
        success=True
    )
    
    return jsonify({
        'message': 'Email verified successfully',
        'user': user.to_dict()
    })


def _resend_cooldown_elapsed(user):
    """True when a fresh verification email may be sent to *user*.

    R4: the per-IP limit registered in create_app() can't stop a distributed
    bomb aimed at ONE address, and every resend rotates the token — killing the
    link the victim may be about to click. So the send is also throttled per
    account. There is no "issued at" column; the token TTL is fixed, so the
    issue time is derived from the expiry.
    """
    from app.models.user import EMAIL_VERIFICATION_TTL_HOURS, _as_utc

    expires = _as_utc(user.email_verification_expires)
    if not expires:
        return True  # no outstanding token
    issued_at = expires - timedelta(hours=EMAIL_VERIFICATION_TTL_HOURS)
    return (datetime.now(timezone.utc) - issued_at) >= RESEND_VERIFICATION_COOLDOWN


@auth_bp.route('/email/resend-verification', methods=['POST'])
def resend_verification_email():
    """Resend verification email (public endpoint - for login page)."""
    from app.services.email_service import email_verification_service
    
    data = request.get_json()
    email = data.get('email', '').lower()
    
    if not email:
        return jsonify({'error': 'Email is required'}), 400
    
    # Always return success to prevent email enumeration
    user = User.query.filter_by(email=email).first()

    if user and not user.email_verified:
        if current_app.config.get('MAIL_ENABLED') and _resend_cooldown_elapsed(user):
            token = user.generate_verification_token()
            email_verification_service.send_verification_email(user, token)


    return jsonify({
        'message': 'If that email exists and is unverified, a verification link has been sent'
    })


@auth_bp.route('/email/test', methods=['POST'])
@token_required
def send_test_email(current_user):
    """Send a test email to verify email notification settings."""
    if not current_app.config.get('MAIL_ENABLED'):
        return jsonify({'error': 'Email notifications are not enabled on this server'}), 503
    
    from app.services.email_service import EmailService
    
    success = EmailService.send_test_email(current_user)
    
    if success:
        return jsonify({'message': 'Test email sent successfully'})
    else:
        return jsonify({'error': 'Failed to send test email'}), 500


@auth_bp.route('/email/settings', methods=['GET'])
@token_required
def get_email_settings(current_user):
    """Get current user's email notification settings."""
    return jsonify({
        'email_enabled_on_server': current_app.config.get('MAIL_ENABLED', False),
        'notifications_enabled': bool(current_user.notifications_enabled),
        'alerts_paused': bool(current_user.alerts_paused),
        'email_insurance_alerts': bool(current_user.email_insurance_alerts),
        'email_tax_alerts': bool(current_user.email_tax_alerts),
        'email_service_alerts': bool(current_user.email_service_alerts),
        'email_reminder_alerts': bool(current_user.email_reminder_alerts),
        'login_alerts_enabled': bool(current_user.login_alerts_enabled),  # S18
        'daily_alerts_enabled': bool(current_user.daily_alerts_enabled),
        'weekly_report_enabled': bool(current_user.weekly_report_enabled),
        'monthly_report_enabled': bool(current_user.monthly_report_enabled),
        'alert_days_before': current_user.alert_days_before or 14,
        # GDPR notification email fields
        'notification_email': current_user.get_decrypted_notification_email(),
        'notification_email_verified': current_user.notification_email_verified or False,
        'has_notification_email': bool(current_user.notification_email),
    })


# ============================================================
# GDPR Notification Email Endpoints
# ============================================================

VERIFICATION_NOT_SENT_KEY = 'settings.notifEmailNotSent'
# The mail service, a server this one depends on, did not take the message.
BAD_GATEWAY = 502

NOTIFICATION_EMAIL_CONSENT_TEXT_V1 = (
    "I consent to receiving vehicle alerts, reports, and notifications "
    "from GearCargo at this email address. I understand I can withdraw "
    "consent at any time via the app settings or the unsubscribe link "
    "in any email."
)

@auth_bp.route('/notification-email', methods=['POST'])
@token_required
def set_notification_email(current_user):
    """Set or update the notification email with GDPR consent.
    Requires explicit consent. Sends verification email (double opt-in)."""
    import re as _re
    from app.utils.encryption import hash_email
    from app.models.email_consent_log import EmailConsentLog

    if not current_app.config.get('MAIL_ENABLED'):
        return jsonify({'error': 'Email service is not enabled on this server'}), 503

    data = request.get_json() or {}
    email_addr = (data.get('email') or '').strip().lower()
    consent = data.get('consent', False)

    # Validate consent
    if not consent:
        return jsonify({'error': 'Explicit consent is required to add a notification email'}), 400

    # Validate email format
    if not email_addr or not _re.match(r'^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$', email_addr):
        return jsonify({'error': 'Invalid email address'}), 400

    # Rate limiting: max 3 verification sends per hour (check consent log)
    from datetime import datetime, timedelta
    one_hour_ago = datetime.now(timezone.utc) - timedelta(hours=1)
    recent_grants = EmailConsentLog.query.filter(
        EmailConsentLog.user_id == current_user.id,
        EmailConsentLog.action == 'grant',
        EmailConsentLog.created_at >= one_hour_ago
    ).count()
    if recent_grants >= 3:
        return jsonify({'error': 'Too many verification requests. Try again later.'}), 429

    # Get request context for GDPR record
    # S11: request.remote_addr is set by ProxyFix to the real client IP.
    ip_address = request.remote_addr or 'Unknown'
    user_agent = request.headers.get('User-Agent', '')[:500]

    # Encrypt and store
    current_user.set_notification_email_encrypted(email_addr)
    current_user.notification_email_verified = False
    current_user.notification_email_bounce_count = 0

    # Generate verification token
    token = current_user.generate_notification_email_token(expires_hours=72)

    # Record consent timestamp + IP
    current_user.notification_email_consented_at = datetime.now(timezone.utc)
    current_user.notification_email_consent_ip = ip_address

    # Generate unsubscribe token if needed
    current_user.generate_unsubscribe_token()

    # Immutable consent ledger entry
    EmailConsentLog.record(
        user_id=current_user.id,
        action='grant',
        email_hash=hash_email(email_addr),
        ip_address=ip_address,
        user_agent=user_agent,
        consent_text_version='1.0'
    )

    db.session.commit()

    # Send verification email
    from app.services.email_service import EmailService, link_domain_for
    user_domain = link_domain_for(current_user)
    verify_url = f"{user_domain}/settings?verify_notification={token}"

    verify_html = f"""
    <div class="header">
        <img src="{user_domain}/icons/logo.png" alt="GearCargo" class="header-logo">
        <h1>✉️ Verify Notification Email</h1>
        <p class="header-subtitle">Confirm your email address</p>
    </div>
    <div class="content">
        <p>Hi {escape(current_user.display_name)},</p>
        <p>You requested to receive GearCargo notifications at this email address.</p>
        <p style="color: #94a3b8; font-size: 13px;">
            By clicking the button below, you confirm that:<br>
            <em>"{NOTIFICATION_EMAIL_CONSENT_TEXT_V1}"</em>
        </p>
        <a href="{verify_url}" class="btn">Verify Email Address</a>
        <p style="margin-top: 20px; color: #64748b; font-size: 12px;">
            This link expires in 72 hours. If you did not request this, ignore this email.
        </p>
    </div>
    """
    verification_sent = bool(EmailService.send_email(
        to=email_addr,
        subject='Verify Your Notification Email',
        content_html=verify_html
    ))

    # Activity log
    ActivityLog.log(
        event_type='notification_email_set',
        event_category='auth',
        user_id=current_user.id,
        description='Notification email set (verification pending)',
        ip_address=ip_address,
        success=True,
        extra_data={'email_hash': hash_email(email_addr)}
    )

    # The address is saved either way. Whether the mail service took the message is said apart from that,
    # and only as handed over: nobody here can see an inbox (FIX-137).
    if not verification_sent:
        return jsonify({
            'message': 'Notification address saved. The verification email could not be sent; send it again.',
            'message_key': VERIFICATION_NOT_SENT_KEY,
            'notification_email': email_addr,
            'notification_email_verified': False,
            'verification_sent': False,
        })
    return jsonify({
        'message': 'Verification email sent. Check your inbox.',
        'notification_email': email_addr,
        'notification_email_verified': False,
        'verification_sent': True,
    })


@auth_bp.route('/notification-email/verify', methods=['POST'])
@token_required
def verify_notification_email(current_user):
    """Verify notification email with token (double opt-in step 2)."""
    from app.models.email_consent_log import EmailConsentLog

    data = request.get_json() or {}
    token = data.get('token', '').strip()

    if not token:
        return jsonify({'error': 'Verification token is required'}), 400

    # Validate token. R7: only the hash is stored, so hash the presented value
    # before comparing (constant-time, per the reset-token path).
    stored_hash = current_user.notification_email_token
    if not stored_hash or not secrets.compare_digest(stored_hash, User._hash_reset_token(token)):
        return jsonify({'error': 'Invalid verification token'}), VERIFICATION_LINK_REFUSED_STATUS

    from app.models.user import _as_utc
    if not current_user.notification_email_token_exp or \
       _as_utc(current_user.notification_email_token_exp) < datetime.now(timezone.utc):
        return jsonify({'error': 'Verification token has expired. Please request a new one.'}), VERIFICATION_LINK_REFUSED_STATUS

    # Mark as verified
    current_user.notification_email_verified = True
    current_user.notification_email_token = None
    current_user.notification_email_token_exp = None

    # Cross-sync: if notification email matches account email, verify account email too
    decrypted_notif = current_user.get_decrypted_notification_email()
    if decrypted_notif and decrypted_notif.lower() == current_user.email.lower():
        current_user.email_verified = True

    # Record consent context
    # S11: request.remote_addr is set by ProxyFix to the real client IP.
    ip_address = request.remote_addr or 'Unknown'
    user_agent = request.headers.get('User-Agent', '')[:500]
    email_hash = current_user.notification_email_hash or ''

    # Immutable consent ledger — verification record
    EmailConsentLog.record(
        user_id=current_user.id,
        action='verify',
        email_hash=email_hash,
        ip_address=ip_address,
        user_agent=user_agent,
        consent_text_version='1.0'
    )

    db.session.commit()

    # Activity log
    ActivityLog.log(
        event_type='notification_email_verified',
        event_category='auth',
        user_id=current_user.id,
        description='Notification email verified (double opt-in complete)',
        ip_address=ip_address,
        success=True
    )

    return jsonify({
        'message': 'Notification email verified successfully',
        'notification_email': current_user.get_decrypted_notification_email(),
        'notification_email_verified': True,
    })


@auth_bp.route('/notification-email', methods=['DELETE'])
@token_required
def remove_notification_email(current_user):
    """Remove the notification email and revoke consent."""
    from app.models.email_consent_log import EmailConsentLog

    email_hash = current_user.notification_email_hash or ''
    # S11: request.remote_addr is set by ProxyFix to the real client IP.
    ip_address = request.remote_addr or 'Unknown'
    user_agent = request.headers.get('User-Agent', '')[:500]

    # Clear all notification email data
    current_user.notification_email = None
    current_user.notification_email_hash = None
    current_user.notification_email_verified = False
    current_user.notification_email_token = None
    current_user.notification_email_token_exp = None
    current_user.notification_email_consented_at = None
    current_user.notification_email_consent_ip = None
    current_user.notification_email_bounce_count = 0

    # Immutable consent ledger — revocation
    if email_hash:
        EmailConsentLog.record(
            user_id=current_user.id,
            action='revoke',
            email_hash=email_hash,
            ip_address=ip_address,
            user_agent=user_agent,
            consent_text_version='1.0'
        )

    db.session.commit()

    ActivityLog.log(
        event_type='notification_email_removed',
        event_category='auth',
        user_id=current_user.id,
        description='Notification email removed, consent revoked',
        ip_address=ip_address,
        success=True
    )

    return jsonify({'message': 'Notification email removed', 'notification_email': '', 'notification_email_verified': False})


@auth_bp.route('/notification-email/resend', methods=['POST'])
@token_required
def resend_notification_verification(current_user):
    """Resend verification email for pending notification email."""
    from app.models.email_consent_log import EmailConsentLog

    if not current_app.config.get('MAIL_ENABLED'):
        return jsonify({'error': 'Email service is not enabled'}), 503

    if not current_user.notification_email:
        return jsonify({'error': 'No notification email set'}), 400

    if current_user.notification_email_verified:
        return jsonify({'message': 'Already verified'}), 200

    # Rate limit: max 3/hour
    one_hour_ago = datetime.now(timezone.utc) - timedelta(hours=1)
    recent = EmailConsentLog.query.filter(
        EmailConsentLog.user_id == current_user.id,
        EmailConsentLog.action.in_(['grant', 'verify']),
        EmailConsentLog.created_at >= one_hour_ago
    ).count()
    if recent >= 3:
        return jsonify({'error': 'Too many requests. Try again later.'}), 429

    # Regenerate token
    token = current_user.generate_notification_email_token(expires_hours=72)
    db.session.commit()

    email_addr = current_user.get_decrypted_notification_email()
    if not email_addr:
        return jsonify({'error': 'Could not decrypt notification email'}), 500

    from app.services.email_service import EmailService, link_domain_for
    user_domain = link_domain_for(current_user)
    verify_url = f"{user_domain}/settings?verify_notification={token}"

    verify_html = f"""
    <div class="header">
        <img src="{user_domain}/icons/logo.png" alt="GearCargo" class="header-logo">
        <h1>✉️ Verify Notification Email</h1>
        <p class="header-subtitle">Confirm your email address</p>
    </div>
    <div class="content">
        <p>Hi {escape(current_user.display_name)},</p>
        <p>Please verify this email address to receive GearCargo notifications.</p>
        <a href="{verify_url}" class="btn">Verify Email Address</a>
        <p style="margin-top: 20px; color: #64748b; font-size: 12px;">
            This link expires in 72 hours.
        </p>
    </div>
    """
    if not EmailService.send_email(to=email_addr, subject='Verify Your Notification Email', content_html=verify_html):
        return jsonify({'error': 'The verification email could not be sent. Try again later.',
                        'message_key': VERIFICATION_NOT_SENT_KEY, 'verification_sent': False}), BAD_GATEWAY

    return jsonify({'message': 'Verification email resent', 'verification_sent': True})


UNSUBSCRIBE_PAGE = ('<html><body style="background:#0f172a;color:#e2e8f0;font-family:sans-serif;'
                    'text-align:center;padding:60px">{}</body></html>')
UNSUBSCRIBE_BUTTON_STYLE = ('background:#ef4444;color:#fff;border:0;border-radius:8px;'
                            'padding:12px 24px;font-size:16px;cursor:pointer')


def _unsubscribe_page(content, status):
    return UNSUBSCRIBE_PAGE.format(content), status


def _unsubscribing_user():
    """The account whose link this is, or the page that refuses the link."""
    token = request.args.get('token', '').strip()
    if not token:
        return None, _unsubscribe_page('<h1>Missing Token</h1><p>Invalid unsubscribe link.</p>', 400)
    user = User.find_by_unsubscribe_token(token)
    if not user:
        return None, _unsubscribe_page('<h1>Invalid Link</h1><p>This unsubscribe link is no longer valid.</p>', 404)
    return user, None


@auth_bp.route('/unsubscribe', methods=['GET'])
def unsubscribe_email():
    """The link from the e-mail only asks: mail scanners open links, so notifications stay on until
    the POST below (audit L-10). Public endpoint (no auth)."""
    _, refusal = _unsubscribing_user()
    if refusal:
        return refusal
    return _unsubscribe_page(
        '<h1 style="color:#3b82f6">Unsubscribe?</h1>'
        '<p>Stop GearCargo email notifications for this account.</p>'
        f'<form method="post"><button type="submit" style="{UNSUBSCRIBE_BUTTON_STYLE}">Unsubscribe</button></form>',
        200)


@auth_bp.route('/unsubscribe', methods=['POST'])
def unsubscribe_email_confirmed():
    """The button of that page, or a mail client's RFC 8058 one-click POST (List-Unsubscribe-Post)."""
    from app.models.email_consent_log import EmailConsentLog

    user, refusal = _unsubscribing_user()
    if refusal:
        return refusal

    # S11: request.remote_addr is set by ProxyFix to the real client IP.
    ip_address = request.remote_addr or 'Unknown'
    user_agent = request.headers.get('User-Agent', '')[:500]
    email_hash = user.notification_email_hash or ''

    # E-mail only: the link came from an e-mail, and push has its own switch on each device.
    user.notifications_enabled = False
    user.notification_email_verified = False

    # Consent ledger
    EmailConsentLog.record(
        user_id=user.id,
        action='unsubscribe',
        email_hash=email_hash,
        ip_address=ip_address,
        user_agent=user_agent,
        consent_text_version='1.0'
    )

    db.session.commit()

    ActivityLog.log(
        event_type='email_unsubscribed',
        event_category='auth',
        user_id=user.id,
        description='User unsubscribed via email link',
        ip_address=ip_address,
        success=True
    )

    from app.services.email_service import link_domain_for
    user_domain = link_domain_for(user)
    return _unsubscribe_page(f'''
    <h1 style="color:#3b82f6">Unsubscribed</h1>
    <p>You have been successfully unsubscribed from GearCargo email notifications.</p>
    <p style="color:#94a3b8;margin-top:20px">You can re-enable notifications at any time in your
    <a href="{user_domain}/settings" style="color:#3b82f6">app settings</a>.</p>
    ''', 200)


# The secret token in its link authorizes this route, which never reads cookies: no browser proof.
unsubscribe_email_confirmed._csrf_auth = LINK_TOKEN_AUTH


@auth_bp.route('/consent-history', methods=['GET'])
@token_required
def get_consent_history(current_user):
    """Return the user's own consent history (GDPR transparency)."""
    from app.models.email_consent_log import EmailConsentLog

    logs = EmailConsentLog.query.filter_by(user_id=current_user.id)\
        .order_by(EmailConsentLog.created_at.desc())\
        .limit(50)\
        .all()

    return jsonify({
        'consent_history': [log.to_dict() for log in logs]
    })

def _avatar_history(user):
    """A copy of the stored avatar history. The routes changed the stored list in place and then set
    preferences to an equal value, so the change was not saved and a fresh read lost it (FIX-135)."""
    return list((user.preferences or {}).get('avatar_history') or [])


@auth_bp.route('/avatar', methods=['POST'])
@token_required
def upload_avatar(current_user):
    """Upload a new avatar image. Keeps history of previous avatars."""
    import os
    import uuid
    from werkzeug.utils import secure_filename
    
    # Security constants
    MAX_FILE_SIZE = 2 * 1024 * 1024  # 2MB max for avatars
    ALLOWED_EXTENSIONS = {'png', 'jpg', 'jpeg', 'gif', 'webp'}
    ALLOWED_MIME_TYPES = {'image/png', 'image/jpeg', 'image/gif', 'image/webp'}
    IMAGE_SIGNATURES = {
        b'\xff\xd8\xff': 'jpg',
        b'\x89PNG\r\n\x1a\n': 'png',
        b'GIF87a': 'gif',
        b'GIF89a': 'gif',
    }
    MAX_AVATAR_HISTORY = 10  # Keep last 10 avatars
    
    if 'avatar' not in request.files:
        return jsonify({'error': 'No avatar file provided'}), 400
    
    avatar = request.files['avatar']
    
    if avatar.filename == '':
        return jsonify({'error': 'No file selected'}), 400
    
    # Check file size
    avatar.seek(0, 2)
    size = avatar.tell()
    avatar.seek(0)
    
    if size > MAX_FILE_SIZE:
        return jsonify({'error': 'File too large. Maximum size is 2MB'}), 400
    
    # Validate file extension
    filename = secure_filename(avatar.filename)
    extension = filename.rsplit('.', 1)[1].lower() if '.' in filename else ''
    
    if extension not in ALLOWED_EXTENSIONS:
        return jsonify({'error': f'Invalid file type. Allowed: {", ".join(ALLOWED_EXTENSIONS)}'}), 400
    
    # Validate MIME type
    if avatar.content_type not in ALLOWED_MIME_TYPES:
        return jsonify({'error': 'Invalid file type'}), 400
    
    # Validate actual file content (magic bytes)
    header = avatar.read(12)
    avatar.seek(0)
    detected_type = None
    for sig, img_type in IMAGE_SIGNATURES.items():
        if header.startswith(sig):
            detected_type = img_type
            break
    if header[:4] == b'RIFF' and header[8:12] == b'WEBP':
        detected_type = 'webp'
    
    if detected_type is None:
        return jsonify({'error': 'Invalid image file'}), 400
    
    # Create avatars directory
    avatar_dir = os.path.join(current_app.root_path, '..', 'uploads', 'avatars', str(current_user.id))
    os.makedirs(avatar_dir, mode=0o750, exist_ok=True)
    
    # Generate unique filename
    unique_filename = f"{uuid.uuid4().hex}.{detected_type}"
    file_path = os.path.join(avatar_dir, unique_filename)
    
    # Ensure file_path is within avatar_dir
    if not os.path.abspath(file_path).startswith(os.path.abspath(avatar_dir)):
        return jsonify({'error': 'Invalid file path'}), 400
    
    # Write new avatar to a temp path first — activated atomically after DB commit
    temp_path = file_path + '.tmp'
    try:
        avatar.save(temp_path)
        os.chmod(temp_path, 0o640)
    except OSError as e:
        current_app.logger.error(f"Failed to write avatar temp file for user {current_user.id}: {e}")
        return jsonify({'error': 'Failed to save avatar'}), 500

    # Compute URL and prepare updated history (in memory — no disk changes yet)
    avatar_url = f"/uploads/avatars/{current_user.id}/{unique_filename}"
    avatar_history = _avatar_history(current_user)

    # Add current avatar to history if it exists and is not already recorded
    if current_user.avatar and current_user.avatar not in avatar_history:
        avatar_history.insert(0, current_user.avatar)

    # Identify old history files to prune — deletion deferred until after commit
    files_to_prune = []
    if len(avatar_history) > MAX_AVATAR_HISTORY:
        for old_url in avatar_history[MAX_AVATAR_HISTORY:]:
            old_filename = os.path.basename(old_url)
            old_path = os.path.join(avatar_dir, old_filename)
            if os.path.exists(old_path) and os.path.abspath(old_path).startswith(os.path.abspath(avatar_dir)):
                files_to_prune.append(old_path)
        avatar_history = avatar_history[:MAX_AVATAR_HISTORY]

    # Update user record in memory
    if not current_user.preferences:
        current_user.preferences = {}
    current_user.preferences = {**current_user.preferences, 'avatar_history': avatar_history}
    current_user.avatar = avatar_url

    # Publish the file first, then commit its address. The address used to be committed first, and a
    # failed move left a profile pointing at a missing file while the upload reported success (FIX-136).
    # Until both steps succeed the account keeps its previous, readable avatar.
    try:
        os.replace(temp_path, file_path)
    except OSError as e:
        db.session.rollback()
        current_app.logger.error(f"Avatar file could not be published for user {current_user.id}: {e}")
        return jsonify({'error': 'Failed to save avatar', 'message_key': 'profile.failedToUploadAvatar'}), 500

    try:
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        # The new file was never referenced; nothing points at it.
        try:
            os.remove(file_path)
        except OSError:
            pass
        current_app.logger.error(f"DB commit failed during avatar upload for user {current_user.id}: {e}")
        return jsonify({'error': 'Failed to update avatar'}), 500

    # Prune old history files from disk only after the DB commit succeeded
    for old_path in files_to_prune:
        try:
            os.remove(old_path)
        except OSError:
            pass

    from app.utils import sign_upload_url
    return jsonify({
        'message': 'Avatar uploaded successfully',
        'avatar_url': sign_upload_url(avatar_url),
        'avatar_history': [sign_upload_url(u) for u in avatar_history]
    })


@auth_bp.route('/avatars', methods=['GET'])
@token_required
def get_avatars(current_user):
    """Get current avatar and avatar history."""
    from app.utils import sign_upload_url
    avatar_history = _avatar_history(current_user)
    
    return jsonify({
        'current_avatar': sign_upload_url(current_user.avatar),
        'avatar_history': [sign_upload_url(u) for u in avatar_history]
    })


@auth_bp.route('/avatar/select', methods=['PUT'])
@token_required
def select_avatar(current_user):
    """Select an avatar from history as the current avatar."""
    import os
    from urllib.parse import urlparse
    
    data = request.get_json()
    avatar_url = data.get('avatar_url', '')
    
    # Strip any signed-URL query parameters so we store the raw path
    avatar_url = urlparse(avatar_url).path
    
    if not avatar_url:
        return jsonify({'error': 'Avatar URL is required'}), 400
    
    # Validate the URL belongs to this user
    expected_prefix = f"/uploads/avatars/{current_user.id}/"
    if not avatar_url.startswith(expected_prefix):
        return jsonify({'error': 'Invalid avatar URL'}), 400
    
    # Check if the file exists
    avatar_dir = os.path.join(current_app.root_path, '..', 'uploads', 'avatars', str(current_user.id))
    filename = os.path.basename(avatar_url)
    file_path = os.path.join(avatar_dir, filename)
    
    if not os.path.exists(file_path):
        return jsonify({'error': 'Avatar not found'}), 404
    
    # Update avatar history
    avatar_history = _avatar_history(current_user)
    
    # Remove selected from history (it will become current)
    if avatar_url in avatar_history:
        avatar_history.remove(avatar_url)
    
    # Add current avatar to history
    if current_user.avatar and current_user.avatar not in avatar_history:
        avatar_history.insert(0, current_user.avatar)
    
    # Update preferences and current avatar
    if not current_user.preferences:
        current_user.preferences = {}
    current_user.preferences = {**current_user.preferences, 'avatar_history': avatar_history}
    current_user.avatar = avatar_url
    db.session.commit()
    
    from app.utils import sign_upload_url
    return jsonify({
        'message': 'Avatar selected successfully',
        'avatar_url': sign_upload_url(avatar_url),
        'avatar_history': [sign_upload_url(u) for u in avatar_history]
    })


@auth_bp.route('/avatar/<filename>', methods=['DELETE'])
@token_required
def delete_avatar(current_user, filename):
    """Delete an avatar from history."""
    import os
    from werkzeug.utils import secure_filename
    
    # Secure the filename
    safe_filename = secure_filename(filename)
    if safe_filename != filename:
        return jsonify({'error': 'Invalid filename'}), 400
    
    avatar_dir = os.path.join(current_app.root_path, '..', 'uploads', 'avatars', str(current_user.id))
    file_path = os.path.join(avatar_dir, safe_filename)
    
    # Ensure file_path is within avatar_dir
    if not os.path.abspath(file_path).startswith(os.path.abspath(avatar_dir)):
        return jsonify({'error': 'Invalid file path'}), 400
    
    avatar_url = f"/uploads/avatars/{current_user.id}/{safe_filename}"
    
    # Cannot delete current avatar
    if current_user.avatar == avatar_url:
        return jsonify({'error': 'Cannot delete current avatar. Select another avatar first.'}), 400
    
    # Remove from history
    avatar_history = _avatar_history(current_user)
    if avatar_url in avatar_history:
        avatar_history.remove(avatar_url)
        if not current_user.preferences:
            current_user.preferences = {}
        current_user.preferences = {**current_user.preferences, 'avatar_history': avatar_history}
        db.session.commit()
    
    # Delete file
    if os.path.exists(file_path):
        os.remove(file_path)
    
    from app.utils import sign_upload_url
    return jsonify({
        'message': 'Avatar deleted successfully',
        'avatar_history': [sign_upload_url(u) for u in avatar_history]
    })


@auth_bp.route('/avatar', methods=['DELETE'])
@token_required
def remove_current_avatar(current_user):
    """Remove current avatar (set to no avatar)."""
    if not current_user.avatar:
        return jsonify({'error': 'No avatar to remove'}), 404
    
    # Move current avatar to history
    avatar_history = _avatar_history(current_user)
    if current_user.avatar not in avatar_history:
        avatar_history.insert(0, current_user.avatar)
    
    # Update preferences
    if not current_user.preferences:
        current_user.preferences = {}
    current_user.preferences = {**current_user.preferences, 'avatar_history': avatar_history}
    
    # Clear current avatar
    current_user.avatar = None
    db.session.commit()
    
    from app.utils import sign_upload_url
    return jsonify({
        'message': 'Avatar removed successfully',
        'avatar_history': [sign_upload_url(u) for u in avatar_history]
    })


# ---------------------------------------------------------------------------
# Passkeys (WebAuthn)
#
# A passkey replaces the password and the code in one step: enrolment and
# sign-in both require user verification, so the device has already proven who
# is present. Sign-in therefore issues tokens directly instead of returning
# 'requires_2fa'.
#
# Audit N-01: the device's lock proves that someone holds the new device, not
# that the account holder agreed to add it. Enrolment therefore also asks for
# the factors the account already has.
# ---------------------------------------------------------------------------

MESSAGE_PASSKEY_PASSWORD_INVALID = 'passkeys.errorPasswordInvalid'
MESSAGE_PASSKEY_CODE_INVALID = 'passkeys.errorCodeInvalid'
EVENT_PASSKEY_ENROLMENT_DENIED = 'passkey_enrolment_denied'
ERROR_PASSKEY_PASSWORD_INVALID = 'Password verification failed'
ERROR_PASSKEY_CODE_INVALID = 'Invalid or missing 2FA code'


def _passkey_refusal(error):
    """A refused ceremony, carrying the key the client translates."""
    return jsonify({'error': 'Passkey refused', 'message_key': error.message_key}), 400


def _refuse_passkey_enrolment(user, error, message_key):
    """403, not 401: the web client reads every 401 as an expired session and signs the person out."""
    ActivityLog.log(
        event_type=EVENT_PASSKEY_ENROLMENT_DENIED,
        event_category='auth',
        user_id=user.id,
        description=f'Passkey enrolment denied for: {user.email}',
        success=False,
    )
    return jsonify({'error': error, 'message_key': message_key}), 403


def _spend_backup_code(user, data):
    """Use up the backup code in ``data``. True when this request is the one that spent it.

    Audit N-03: the codes are read from the database again, not taken from the loaded account, and the
    matching one is removed by one conditional UPDATE, committed at once, that only applies while the
    stored list is still the one just read. Of two requests bringing the same code, the second finds
    the list changed (on PostgreSQL it first waits for the other's row lock) and is refused. So is a
    request whose own, different code lost that race; its code stays unused.
    """
    # Same normalization as login.
    backup_code = str(data.get('backup_code') or '').upper().replace('-', '').replace(' ', '')
    if not backup_code:
        return False
    stored_codes = cast(User.two_factor_backup_codes, Text)
    codes_as_read = db.session.execute(select(stored_codes).where(User.id == user.id)).scalar_one_or_none()
    unused_codes = (json.loads(codes_as_read) if codes_as_read else None) or []
    from werkzeug.security import check_password_hash
    spent_code = next((hashed for hashed in unused_codes if check_password_hash(hashed, backup_code)), None)
    if spent_code is None:
        return False
    remaining_codes = [hashed for hashed in unused_codes if hashed != spent_code]
    spent = db.session.execute(
        update(User).where(User.id == user.id, stored_codes == codes_as_read)
        .values(two_factor_backup_codes=remaining_codes or None)
        .execution_options(synchronize_session=False))
    db.session.commit()
    return spent.rowcount == 1


def _spend_second_factor(user, data):
    """A live TOTP code, or an unused backup code that this call uses up.

    Unlike ``_second_factor_valid``, whose callers end the account's 2FA, the caller here
    leaves it on, so a backup code has to stop working once it is used.
    """
    totp_code = data.get('totp_code')
    if totp_code and user.two_factor_secret and _accept_totp_code(user, totp_code):
        return True
    return _spend_backup_code(user, data)


def _passkey_enrolment_refusal(user, data):
    """Audit N-01: the refusal for a caller who has not proven the account's factors, or None.

    A passkey signs in on its own, so adding one takes what signing in takes: the password,
    and a second factor while 2FA is on. A session alone is not enough.
    """
    password = data.get('password')
    if not password or not user.check_password(password):
        return _refuse_passkey_enrolment(user, ERROR_PASSKEY_PASSWORD_INVALID, MESSAGE_PASSKEY_PASSWORD_INVALID)
    if user.two_factor_enabled and not _spend_second_factor(user, data):
        return _refuse_passkey_enrolment(user, ERROR_PASSKEY_CODE_INVALID, MESSAGE_PASSKEY_CODE_INVALID)
    return None


@auth_bp.route('/passkeys', methods=['GET'])
@token_required
def list_user_passkeys(current_user):
    """The caller's passkeys, and whether this deployment can use any."""
    return jsonify({
        'available': passkey_service.passkeys_available(),
        'passkeys': passkey_service.list_passkeys(current_user.id),
    })


@auth_bp.route('/passkeys/options', methods=['POST'])
@token_required
def passkey_enrolment_options(current_user):
    """Challenge for adding a passkey, given only to a caller who proves the account's factors."""
    body = request.get_json(silent=True)
    refusal = _passkey_enrolment_refusal(current_user, body if isinstance(body, dict) else {})
    if refusal:
        return refusal
    try:
        return jsonify(passkey_service.registration_options(current_user))
    except passkey_service.PasskeyError as error:
        return _passkey_refusal(error)


@auth_bp.route('/passkeys', methods=['POST'])
@token_required
def add_user_passkey(current_user):
    """Store a passkey the browser just created.

    The account's factors were proven when its challenge was issued: only that route opens an
    enrolment, and this one stores nothing without one.
    """
    data = request.get_json(silent=True) or {}
    credential = data.get('credential')
    if not isinstance(credential, dict):
        return jsonify({'error': 'Invalid request body'}), 400

    try:
        passkey = passkey_service.verify_registration(
            current_user, credential, data.get('name'))
    except passkey_service.PasskeyError as error:
        return _passkey_refusal(error)

    security_audit.log(
        'passkey_added',
        user_id=current_user.id,
        user_email=current_user.email,
        details={'name': passkey.name},
        severity='WARNING',
    )
    ActivityLog.log(
        event_type='passkey_added',
        event_category='auth',
        user_id=current_user.id,
        description=f'Passkey added: {passkey.name}',
        success=True,
    )
    # The owner hears of every new sign-in method; a send that fails leaves the passkey in place.
    from app.services.email_service import send_passkey_added_alert
    send_passkey_added_alert(current_user, passkey.name, get_real_client_ip())
    return jsonify({'message': 'Passkey added', 'passkey': passkey.to_dict(
        passkey.relying_party_id)}), 201


@auth_bp.route('/passkeys/<int:passkey_id>', methods=['DELETE'])
@token_required
def remove_user_passkey(current_user, passkey_id):
    """Forget one of the caller's passkeys."""
    try:
        name = passkey_service.delete_passkey(current_user.id, passkey_id)
    except passkey_service.PasskeyError as error:
        return jsonify({'error': 'Passkey not found',
                        'message_key': error.message_key}), 404

    security_audit.log(
        'passkey_removed',
        user_id=current_user.id,
        user_email=current_user.email,
        details={'name': name},
        severity='WARNING',
    )
    ActivityLog.log(
        event_type='passkey_removed',
        event_category='auth',
        user_id=current_user.id,
        description=f'Passkey removed: {name}',
        success=True,
    )
    return jsonify({'message': 'Passkey removed'})


@auth_bp.route('/passkeys/available', methods=['GET'])
def passkeys_offered_here():
    """Whether this deployment can host a passkey at all.

    The sign-in page has no session yet, so it cannot ask through the
    authenticated list. This discloses nothing the hostname does not: browsers
    only keep passkeys for a site reached by name.
    """
    return jsonify({'available': passkey_service.passkeys_available()})


PASSKEY_SIGN_IN_ATTEMPT = {'method': 'passkey'}


@auth_bp.route('/passkeys/login/options', methods=['POST'])
def passkey_sign_in_options():
    """Challenge for signing in. Names no account: passkeys here are discoverable."""
    blocked = _blocked_caller_refusal(PASSKEY_SIGN_IN_ATTEMPT)
    if blocked:
        return blocked
    try:
        return jsonify(passkey_service.authentication_options())
    except passkey_service.PasskeyError as error:
        return _passkey_refusal(error)


@auth_bp.route('/passkeys/login', methods=['POST'])
def passkey_sign_in():
    """Sign in with a passkey, which satisfies both steps on its own."""
    data = request.get_json(silent=True) or {}
    credential = data.get('credential')
    if not isinstance(credential, dict):
        return jsonify({'error': 'Invalid request body'}), 400

    blocked = _blocked_caller_refusal(PASSKEY_SIGN_IN_ATTEMPT)
    if blocked:
        return blocked

    ip_address = get_real_client_ip()
    try:
        passkey = passkey_service.verify_authentication(credential)
    except passkey_service.PasskeyError as error:
        ActivityLog.log(
            event_type='login_failed',
            event_category='auth',
            description='Passkey sign-in refused',
            success=False,
            extra_data={'method': 'passkey', 'ip_address': ip_address},
        )
        return jsonify({'error': 'Passkey refused',
                        'message_key': error.message_key}), 401

    user = db.session.get(User, passkey.user_id)
    if user is None or not user.is_active:
        db.session.rollback()
        return jsonify({'error': 'Passkey refused',
                        'message_key': passkey_service.MESSAGE_REFUSED}), 401

    domain_policy_error = _enforce_login_domain_policy(user)
    if domain_policy_error:
        db.session.rollback()
        return domain_policy_error

    new_device, device_info = is_new_device(user.id)
    user.last_login = datetime.now(timezone.utc)
    db.session.commit()

    access_token, refresh_token = generate_tokens(user)

    if user.login_alerts_enabled:
        register_device(user.id)
        if new_device and current_app.config.get('MAIL_ENABLED'):
            try:
                from app.services.email_service import send_new_login_alert
                send_new_login_alert(user, device_info)
            except Exception as exc:
                current_app.logger.warning(f'Failed to send new device login alert: {exc}')

    ActivityLog.log(
        event_type='login_success',
        event_category='auth',
        user_id=user.id,
        description=f'Successful passkey login for: {user.email}',
        success=True,
        extra_data={
            'method': 'passkey',
            'passkey': passkey.name,
            'used_2fa': True,
            'new_device': new_device,
            'ip_address': ip_address,
        },
    )
    security_audit.login_success(user.id, user.email, new_device, None)

    resp = jsonify({
        'message': 'Login successful',
        'user': user.to_profile_dict(),
        'new_device': new_device,
        'suspicious_location': False,
    })
    _set_auth_cookies(resp, access_token, refresh_token)
    return resp
