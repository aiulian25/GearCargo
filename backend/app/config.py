"""
GearCargo - Application Configuration
"""

import os
from datetime import timedelta


def _read_docker_secret(name: str) -> str:
    """Read a value from a Docker secret file at /run/secrets/<name>.

    Docker secrets are bind-mounted into the container at /run/secrets/ and
    are NOT exposed via `docker inspect`, unlike environment variables.
    Returns an empty string if the file does not exist or cannot be read
    (e.g. in development where no secrets directory is mounted).
    """
    try:
        with open(f'/run/secrets/{name}') as fh:
            return fh.read().strip()
    except OSError:
        return ''


class Config:
    """Base configuration."""
    # Operators can pause online charging writes during a mixed-version rollout.
    CHARGING_WRITES_ENABLED = os.environ.get('CHARGING_WRITES_ENABLED', 'true').lower() == 'true'
    PROCESS_ROLE = os.environ.get('GEARCARGO_PROCESS_ROLE', 'web')
    # Read as the scheduler wrapper reads it: an empty value means the default, true (FIX-108).
    SCHEDULER_ENABLED = (os.environ.get('SCHEDULER_ENABLED') or 'true').lower() == 'true'
    SYSTEM_BACKUP_ENABLED = os.environ.get('BACKUP_ENABLED', 'true').lower() == 'true'
    SYSTEM_BACKUP_KEEP_LAST = int(os.environ.get('BACKUP_KEEP_LAST', '7'))
    
    # Finite restore budgets; byte values use binary units. Invalid overrides
    # fail closed when restoring. See docs/RESTORE_RECOVERY.md.
    from app.services.system_restore_budget import DEFAULTS as _RESTORE_DEFAULTS
    for _key, _default in _RESTORE_DEFAULTS.items():
        locals()['SYSTEM_RESTORE_' + _key] = os.environ.get('SYSTEM_RESTORE_' + _key, _default)

    # App info
    APP_NAME = os.environ.get('APP_NAME', 'GearCargo')
    APP_URL = os.environ.get('APP_URL', 'http://localhost:5000')
    ADMIN_DOMAIN = os.environ.get('ADMIN_DOMAIN', '').strip().lower()
    USER_DOMAIN = os.environ.get('USER_DOMAIN', '').strip().lower()
    
    # Flask
    SECRET_KEY = os.environ.get('SECRET_KEY', 'dev-secret-key-change-in-production')
    DEBUG = os.environ.get('DEBUG', 'false').lower() == 'true'
    
    # Database
    SQLALCHEMY_DATABASE_URI = os.environ.get(
        'DATABASE_URL',
        'postgresql://gearcargo:password@localhost:5432/gearcargo'
    )
    SQLALCHEMY_TRACK_MODIFICATIONS = False
    # Connection-pool hardening (STARTUP_SLOWNESS_INVESTIGATION.md §4.6):
    #   * pool_pre_ping — validate a pooled connection before use; transparently
    #     replaces ones dropped by a Postgres restart. KEEP True.
    #   * pool_recycle (300s) — recycle connections older than 5 min. Do NOT
    #     change this to "fix" the post-restart outage: that was caused by
    #     workers SHARING the master's connections (preload + a no-op post_fork
    #     dispose — fixed in §4.1), not by the recycle value. With §4.1 in place
    #     the 5-minute recycle is harmless.
    SQLALCHEMY_ENGINE_OPTIONS = {
        'pool_pre_ping': True,
        'pool_recycle': 300,
    }
    
    # Redis
    REDIS_URL = os.environ.get('REDIS_URL', 'redis://localhost:6379/0')
    
    # JWT Authentication
    JWT_SECRET_KEY = os.environ.get('JWT_SECRET_KEY', 'jwt-secret-change-in-production')
    JWT_ACCESS_TOKEN_EXPIRES = timedelta(seconds=int(os.environ.get('JWT_ACCESS_TOKEN_EXPIRES', 3600)))
    JWT_REFRESH_TOKEN_EXPIRES = timedelta(seconds=int(os.environ.get('JWT_REFRESH_TOKEN_EXPIRES', 2592000)))
    JWT_TOKEN_LOCATION = ['headers', 'cookies']
    JWT_COOKIE_SECURE = os.environ.get('SESSION_COOKIE_SECURE', 'false').lower() == 'true'
    # SEC-03: The auth-cookie SameSite / HttpOnly policy is NOT operator-configurable.
    # It is hardcoded to SameSite=Strict + HttpOnly in _auth_cookie_settings()
    # (app/routes/auth.py) — the strongest CSRF posture for this private PWA.
    # The previous JWT_COOKIE_SAMESITE / JWT_COOKIE_HTTPONLY / JWT_COOKIE_CSRF_PROTECT
    # keys were dead (this app uses raw PyJWT, not flask-jwt-extended, so nothing
    # read them) and were removed so no env var or future refactor can silently
    # weaken auth cookies to Lax/None. Only JWT_COOKIE_SECURE (above) is env-driven.

    # Session
    SESSION_TYPE = 'redis'
    SESSION_PERMANENT = True
    PERMANENT_SESSION_LIFETIME = timedelta(days=7)
    SESSION_USE_SIGNER = True
    SESSION_KEY_PREFIX = 'gearcargo:'
    SESSION_REDIS = None  # Set in __init__ based on REDIS_URL
    # Explicitly point the filesystem-fallback to /tmp so it stays within the
    # container's tmpfs mount when read_only: true is set (e.g. Synology deploy).
    # Flask-Session's default is tempfile.gettempdir() which is /tmp on Linux,
    # but being explicit avoids subtle breakage if CWD changes or TMPDIR is unset.
    SESSION_FILE_DIR = '/tmp/flask_session'
    SESSION_COOKIE_HTTPONLY = os.environ.get('SESSION_COOKIE_HTTPONLY', 'true').lower() == 'true'
    SESSION_COOKIE_SAMESITE = os.environ.get('SESSION_COOKIE_SAMESITE', 'Strict')  # Defense in depth; same-site sibling origins still require CSRF proof
    SESSION_COOKIE_SECURE = os.environ.get('SESSION_COOKIE_SECURE', 'false').lower() == 'true'
    
    # CORS - Security
    CORS_ORIGINS = [origin.strip() for origin in os.environ.get('CORS_ORIGINS', 'http://localhost:5000').split(',')]
    CORS_SUPPORTS_CREDENTIALS = os.environ.get('CORS_SUPPORTS_CREDENTIALS', 'true').lower() == 'true'
    CORS_ALLOW_HEADERS = ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Requested-With']
    CORS_EXPOSE_HEADERS = ['Content-Type', 'X-CSRF-Token']
    CORS_MAX_AGE = 600
    
    # Exact public browser origins; empty means APP_URL. Independent of CORS.
    CSRF_TRUSTED_ORIGINS = [origin.strip() for origin in os.environ.get('CSRF_TRUSTED_ORIGINS', '').split(',') if origin.strip()]

    # CSRF Protection
    WTF_CSRF_ENABLED = os.environ.get('WTF_CSRF_ENABLED', 'true').lower() == 'true'
    WTF_CSRF_SECRET_KEY = os.environ.get('WTF_CSRF_SECRET_KEY', 'csrf-secret-change-in-production')
    WTF_CSRF_TIME_LIMIT = 3600
    WTF_CSRF_SSL_STRICT = os.environ.get('SESSION_COOKIE_SECURE', 'false').lower() == 'true'
    
    # Encryption for sensitive data at rest
    ENCRYPTION_KEY = os.environ.get('ENCRYPTION_KEY', '')
    # S06: comma-separated list of PREVIOUS encryption keys, kept only for the
    # duration of a key rotation. New data is always encrypted with ENCRYPTION_KEY;
    # any key listed here can still DECRYPT old ciphertext, enabling zero-downtime
    # rotation. After running scripts/reencrypt_pii.py to migrate all rows to the
    # new key, remove this variable. Prefer a Docker secret over an env var.
    ENCRYPTION_KEYS_OLD = (
        _read_docker_secret('encryption_keys_old')
        or os.environ.get('ENCRYPTION_KEYS_OLD', '')
    )
    
    # Theme
    DEFAULT_THEME = os.environ.get('DEFAULT_THEME', 'dark')
    
    # Email
    MAIL_ENABLED = os.environ.get('MAIL_ENABLED', 'false').lower() == 'true'
    MAIL_SERVER = os.environ.get('MAIL_SERVER', 'smtp.gmail.com')
    MAIL_PORT = int(os.environ.get('MAIL_PORT', 587))
    MAIL_USE_TLS = os.environ.get('MAIL_USE_TLS', 'true').lower() == 'true'
    MAIL_USE_SSL = os.environ.get('MAIL_USE_SSL', 'false').lower() == 'true'
    MAIL_USERNAME = os.environ.get('MAIL_USERNAME', '')
    MAIL_PASSWORD = os.environ.get('MAIL_PASSWORD', '')
    MAIL_DEFAULT_SENDER = os.environ.get('MAIL_DEFAULT_SENDER', 'noreply@gearcargo.local')
    
    # Push Notifications (VAPID)
    # VAPID_PUBLIC_KEY and VAPID_SUBJECT are non-sensitive and kept as env vars.
    # VAPID_PRIVATE_KEY is a secret — prefer a Docker secret file over an env var
    # so it is not exposed in `docker inspect` or /proc/<pid>/environ.
    VAPID_PUBLIC_KEY = os.environ.get('VAPID_PUBLIC_KEY', '')
    VAPID_PRIVATE_KEY = (
        _read_docker_secret('vapid_private_key')
        or os.environ.get('VAPID_PRIVATE_KEY', '')  # fallback for dev / legacy setups
    )
    VAPID_SUBJECT = os.environ.get('VAPID_SUBJECT', 'mailto:admin@gearcargo.local')

    # CalDAV servers on loopback or LAN addresses: empty or 'auto' allows them only while the
    # instance has a single account, 'true' always, anything else never (audit L-8).
    CALDAV_ALLOW_LOCAL_NETWORK = os.environ.get('CALDAV_ALLOW_LOCAL_NETWORK', '')
    
    # Optional "a newer release is available" check (OFF by default to preserve
    # the no-phone-home / offline-safe posture). When enabled, the backend polls
    # GitHub's latest-release API (server-side, heavily cached) and surfaces the
    # newest published version at /api/app-version, so even version-pinned
    # deployments (e.g. :1.2.0) can learn a newer release exists. The only host
    # contacted is api.github.com; the repo is a fixed config value, never user
    # input.
    UPDATE_CHECK_ENABLED = os.environ.get('UPDATE_CHECK_ENABLED', 'false').lower() == 'true'
    UPDATE_CHECK_REPO = os.environ.get('UPDATE_CHECK_REPO', 'aiulian25/GearCargo')

    # Writable data root (logs, attachments, backups). Defaults to the container
    # path; overridable via env so non-container hosts and CI can point it at a
    # writable location without privileged setup. Defaults are unchanged.
    VOLUMES_PATH = os.environ.get('VOLUMES_PATH', '/app/volumes')

    # Logging — general app log hygiene.
    # LOG_REDACT_PII scrubs emails/IPs/tokens from the general logs (the
    # dedicated security_audit log is unaffected). LOG_FORMAT=json emits
    # one JSON object per line for ingestion.
    LOG_LEVEL = os.environ.get('LOG_LEVEL', 'INFO')
    LOG_FORMAT = os.environ.get('LOG_FORMAT', 'text')
    LOG_REDACT_PII = os.environ.get('LOG_REDACT_PII', 'true').lower() == 'true'

    # Background task queue (S12).
    # Generic thread work uses a bounded local pool. Explicit RQ unavailability
    # fails without fallback. OCR always uses the dedicated durable DB queue.
    TASK_QUEUE_BACKEND = os.environ.get('TASK_QUEUE_BACKEND', 'thread')
    TASK_QUEUE_NAME = os.environ.get('TASK_QUEUE_NAME', 'gearcargo')
    TASK_QUEUE_DEFAULT_TIMEOUT = int(os.environ.get('TASK_QUEUE_TIMEOUT', 600))
    OCR_WORKER_ENABLED = os.environ.get('OCR_WORKER_ENABLED', 'true').lower() == 'true'
    OCR_MAX_PENDING = min(100, max(1, int(os.environ.get('OCR_MAX_PENDING', '100'))))
    OCR_MAX_CONCURRENCY = min(2, max(1, int(os.environ.get('OCR_MAX_CONCURRENCY', '2'))))

    # File uploads. Audit M-12: a request may send 2 MB (the largest JSON the API takes, a 2,000-line
    # statement, fits); only the routes that restore, import or store a backup take MAX_UPLOAD_SIZE_MB,
    # and the picture/document routes their own limits (app/__init__.py, BodyLimitedRequest).
    MAX_CONTENT_LENGTH = 2 * 1024 * 1024
    MAX_UPLOAD_SIZE = int(os.environ.get('MAX_UPLOAD_SIZE_MB', 200)) * 1024 * 1024
    UPLOAD_FOLDER = os.environ.get('UPLOAD_FOLDER', '/app/volumes/attachments')
    BACKUP_FOLDER = os.environ.get('BACKUP_FOLDER', '/app/volumes/backups')
    # Attachments plus stored backups of each account that is not an administrator; 0 turns the limit off.
    USER_STORAGE_LIMIT_MB = int(os.environ.get('USER_STORAGE_LIMIT_MB', 10 * 1024))
    BACKUP_PASSPHRASE_FILE = os.environ.get('BACKUP_PASSPHRASE_FILE', '')
    # A second disk or share mounted into the container; empty keeps the second copy off.
    BACKUP_MIRROR_FOLDER = os.environ.get('BACKUP_MIRROR_FOLDER', '')
    # Default is resolved against BACKUP_FOLDER at runtime (including test overrides).
    RESTORE_STATE_FOLDER = os.environ.get('RESTORE_STATE_FOLDER')
    # NOTE: attachment upload validation is enforced by app/routes/attachments.py
    # (ALLOWED_EXTENSIONS + magic-byte checks there are the single source of truth).
    # This mirror is kept in sync to avoid the previous divergence (F9). bmp/tiff
    # were dropped (no magic-byte signature / transcode path); heic/heif/webp added.
    ALLOWED_EXTENSIONS = {
        'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif',
        'pdf', 'doc', 'docx', 'xls', 'xlsx',
        'odt', 'ods', 'odp',   # OpenDocument (LibreOffice/OpenOffice)
    }
    
    # Rate limiting
    RATELIMIT_ENABLED = os.environ.get('RATELIMIT_ENABLED', 'true').lower() == 'true'
    RATELIMIT_STORAGE_URL = os.environ.get('RATELIMIT_STORAGE_URL', os.environ.get('REDIS_URL', 'memory://'))
    RATELIMIT_DEFAULT = os.environ.get('RATELIMIT_DEFAULT', '200 per day')
    RATELIMIT_HEADERS_ENABLED = True
    RATELIMIT_STRATEGY = 'fixed-window'  # Valid strategies: fixed-window, moving-window

    # S11/GC-104, audit M-1: which reverse proxies may set the client IP, scheme and
    # host (app/services/proxy_trust.py). Nothing is trusted unless named:
    #   TRUSTED_PROXIES     — addresses or networks of the proxies that connect to
    #                         the app, comma-separated; only they are trusted
    #   TRUSTED_PROXY_COUNT — proxies in the chain (2 = CDN + proxy); with
    #                         TRUSTED_PROXIES empty or 0 means 1. Without it, a
    #                         number above 0 trusts every peer: safe only when
    #                         nothing but the proxy reaches the app port.
    #                         The former "auto" trusts nobody.
    TRUSTED_PROXY_COUNT = os.environ.get('TRUSTED_PROXY_COUNT', '')
    TRUSTED_PROXIES = os.environ.get('TRUSTED_PROXIES', '')

    # S22: Widget CORS origin allowlist.
    # Default '*' maintains backward-compatibility with Gethomepage (server-side
    # fetches that never send cookies).  Set to a space-separated list of origins
    # (e.g. 'https://homepage.example.com') to restrict browser-based callers.
    # Widget endpoints use API-key auth, so '*' does not introduce CSRF risk.
    WIDGET_CORS_ORIGINS = os.environ.get('WIDGET_CORS_ORIGINS', '*')
    
    # Security Headers (reference only — actual CSP is configured via Talisman in __init__.py)
    CONTENT_SECURITY_POLICY = {
        'default-src': "'self'",
        'script-src': "'self'",  # No 'unsafe-inline'; Vite output has no inline scripts
        'style-src': "'self' 'unsafe-inline' https://fonts.googleapis.com",
        'font-src': "'self' https://fonts.gstatic.com data:",
        'img-src': "'self' data: blob: https:",
        'connect-src': "'self'",
        'frame-ancestors': "'none'",
    }
    
    # Internationalization
    BABEL_DEFAULT_LOCALE = 'en-US'
    BABEL_DEFAULT_TIMEZONE = 'UTC'
    LANGUAGES = {
        'en-US': 'English (US)',
        'en-GB': 'English (UK)',
        'ro': 'Română',
        'es': 'Español',
    }
    
    # Branding
    LOGO_PATH = '/icons/logo.png'
    FAVICON_PATH = '/favicon.ico'

    # GeoIP2 local database (S10 — replaces external ip-api.com HTTP lookup).
    # Point to a MaxMind GeoLite2-City MMDB file on the host.
    # When unset (default) suspicious-login country detection is disabled but
    # login still works normally. No external network call is ever made.
    # Download free at: https://dev.maxmind.com/geoip/geolite2-free-geolocation-data
    GEOIP_DB_PATH = os.environ.get('GEOIP_DB_PATH', '')


class DevelopmentConfig(Config):
    """Development configuration."""
    DEBUG = True
    SESSION_COOKIE_SECURE = False
    JWT_COOKIE_SECURE = False
    WTF_CSRF_SSL_STRICT = False
    # Keep full, readable logs locally unless explicitly overridden.
    LOG_REDACT_PII = os.environ.get('LOG_REDACT_PII', 'false').lower() == 'true'


class ProductionConfig(Config):
    """Production configuration."""
    DEBUG = False
    SESSION_COOKIE_SECURE = True
    JWT_COOKIE_SECURE = True
    WTF_CSRF_SSL_STRICT = True
    RATELIMIT_DEFAULT = "100 per hour"


class TestingConfig(Config):
    """Testing configuration."""
    TESTING = True
    CHARGING_WRITES_ENABLED = True
    SQLALCHEMY_DATABASE_URI = 'sqlite:///:memory:'
    WTF_CSRF_ENABLED = False
    RATELIMIT_ENABLED = False


# Config selector
config = {
    'development': DevelopmentConfig,
    'production': ProductionConfig,
    'testing': TestingConfig,
    'default': DevelopmentConfig
}
