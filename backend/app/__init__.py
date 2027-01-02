"""
GearCargo - Flask Application Factory
Vehicle Management PWA Backend
"""

import os
from flask import Flask, Request, current_app, send_from_directory, jsonify, request
from flask_sqlalchemy import SQLAlchemy
from flask_migrate import Migrate
from flask_login import LoginManager
from flask_bcrypt import Bcrypt
from flask_mail import Mail
from flask_session import Session
from flask_talisman import Talisman
from flask_compress import Compress
from flask_limiter import Limiter
from flask_limiter.util import get_remote_address
from flask_cors import CORS
from flask_wtf.csrf import CSRFProtect
import redis

# Initialize extensions
db = SQLAlchemy()
migrate = Migrate()
login_manager = LoginManager()
bcrypt = Bcrypt()
mail = Mail()
sess = Session()
compress = Compress()
csrf = CSRFProtect()
redis_client = None

# S05: known insecure code defaults (from app/config.py) plus placeholder markers
# used across the tracked .env templates. A real secret is high-entropy hex/base64
# and will never contain these word fragments, so substring matching is safe.
_INSECURE_SECRET_DEFAULTS = frozenset({
    'dev-secret-key-change-in-production',
    'jwt-secret-change-in-production',
    'csrf-secret-change-in-production',
})
_PLACEHOLDER_MARKERS = (
    'change', 'changeme', 'change_me', 'change-this',
    'placeholder', 'example', 'your-', 'your_', 'yourdomain', 'replace', 'insecure',
    'generate_64', 'generate-64', 'todo',
)


def _is_weak_secret(value) -> bool:
    """Return True if *value* is empty, a known default, or an obvious placeholder.

    Used to refuse startup in production when secrets have not been set to real
    values. Deliberately conservative: it only flags values that no real,
    randomly-generated secret would ever be (empty / known default / contains a
    template placeholder fragment), so it cannot false-positive on a genuine
    high-entropy hex or base64 secret.
    """
    if not value:
        return True
    v = str(value).strip().lower()
    if v in _INSECURE_SECRET_DEFAULTS:
        return True
    return any(marker in v for marker in _PLACEHOLDER_MARKERS)


# URL schemes redis.from_url understands for a session backend.
REDIS_URL_SCHEMES = ('redis://', 'rediss://', 'unix://')

ACCOUNT_DELETION_ATTEMPTS_PER_HOUR = 5
PASSKEY_ENROLMENT_ATTEMPTS_PER_HOUR = 10
WIDGET_KEY_ATTEMPTS_PER_HOUR = 10
TWO_FACTOR_ENABLE_ATTEMPTS_PER_HOUR = 10

# SQLAlchemy 2.1 loads psycopg 3 for a bare postgresql:// URL, but this app ships
# psycopg2 (the entrypoint and migrate scripts import it directly), so the driver is
# named explicitly. DATABASE_URL itself stays bare: libpq rejects the +psycopg2 form.
POSTGRES_URL_PREFIX = 'postgresql://'
POSTGRES_PSYCOPG2_URL_PREFIX = 'postgresql+psycopg2://'


def _with_psycopg2_driver(database_url: str) -> str:
    if not database_url.startswith(POSTGRES_URL_PREFIX):
        return database_url
    return POSTGRES_PSYCOPG2_URL_PREFIX + database_url[len(POSTGRES_URL_PREFIX):]


MEGABYTE = 1024 * 1024
# S11: what one file may weigh on the routes that take a picture or document. Keep these in
# sync with the MAX_FILE_SIZE constants in the respective views.
FILE_UPLOAD_LIMITS = {
    'attachments.upload_attachment': 10 * MEGABYTE,
    'vehicles.upload_vehicle_photo': 10 * MEGABYTE,
    'auth.upload_avatar':             2 * MEGABYTE,
}
# Room for the multipart envelope (boundaries, headers, other fields) around such a file.
MULTIPART_OVERHEAD = 1 * MEGABYTE
# The routes that restore, import or store a backup file: they take MAX_UPLOAD_SIZE_MB.
# Audit N-12: a CSV of entries is not one of them. It is read whole into memory, so it takes MAX_CONTENT_LENGTH.
BACKUP_UPLOAD_ENDPOINTS = frozenset({
    'backup.import_data', 'backup.import_lubelog',
    'backup.upload_backup', 'backup.import_system_backup',
})


class BodyLimitedRequest(Request):
    """A request may send only what its route takes (audit M-12): a backup file, one picture or
    document, or MAX_CONTENT_LENGTH.

    Werkzeug applies the limit when the body is first read, with or without a Content-Length,
    whichever hook or view reads it.
    """

    @property
    def max_content_length(self):
        if self.endpoint in BACKUP_UPLOAD_ENDPOINTS:
            return current_app.config['MAX_UPLOAD_SIZE']
        if self.endpoint in FILE_UPLOAD_LIMITS:
            return FILE_UPLOAD_LIMITS[self.endpoint] + MULTIPART_OVERHEAD
        return current_app.config['MAX_CONTENT_LENGTH']


def _request_too_large():
    return jsonify({'error': f'Request too large. The limit here is {request.max_content_length // MEGABYTE} MB.'}), 413


NUL_CHARACTER = '\x00'
CSP_REPORT_ENDPOINT = 'csp_report'
BUILT_MANIFEST_FILE = 'manifest.webmanifest'
MANIFEST_MIMETYPE = 'application/manifest+json'


def _contains_nul(parsed_json):
    """Whether a string anywhere in the parsed JSON, keys included, holds a NUL character."""
    pending = [parsed_json]
    while pending:
        item = pending.pop()
        if isinstance(item, str):
            if NUL_CHARACTER in item:
                return True
        elif isinstance(item, dict):
            pending.extend(item)
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
    return False


def _request_texts():
    yield request.path
    for parameters in (request.args, request.form):
        for key, value in parameters.items(multi=True):
            yield key
            yield value


# Files a release build serves, as opposed to pages of the app. A missing one is a 404: the page shell
# answered with 200 looked like a script or stylesheet that loaded but could not run (FIX-119).
BUILD_ASSET_PREFIX = '/assets/'
BUILD_SHELL_FILES = frozenset({'/sw.js', '/manifest.webmanifest', '/registerSW.js', '/version.json'})
MISSING_FILE_BODY = 'Not found'


def _is_build_file(path):
    return path.startswith(BUILD_ASSET_PREFIX) or path in BUILD_SHELL_FILES


def _missing_file():
    return MISSING_FILE_BODY, 404, {'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store'}


def create_app(config_class=None, *, process_role=None):
    """Application factory pattern."""
    global redis_client
    
    # Static folder is at /app/static (where Vite output is copied)
    static_path = os.path.join(os.path.dirname(os.path.dirname(__file__)), 'static')
    
    app = Flask(__name__, 
                static_folder=static_path, 
                static_url_path='')
    app.request_class = BodyLimitedRequest
    
    # Load configuration
    app.config.from_object(config_class or 'app.config.Config')
    role = process_role or ('cli' if os.environ.get('FLASK_RUN_FROM_CLI') == 'true' else app.config.get('PROCESS_ROLE', 'web'))
    if role not in ('web', 'worker', 'cli', 'scheduler'):
        raise ValueError('Invalid GearCargo process role')
    app.config['PROCESS_ROLE'] = role
    app.config['SQLALCHEMY_DATABASE_URI'] = _with_psycopg2_driver(app.config['SQLALCHEMY_DATABASE_URI'])

    # Configure general application logging: PII redaction + optional JSON
    # output for ingestion. Does not affect the dedicated security_audit log.
    from app.utils.logging_config import configure_logging
    configure_logging(app)

    # Initialize extensions
    db.init_app(app)
    migrate.init_app(app, db)
    login_manager.init_app(app)
    bcrypt.init_app(app)
    mail.init_app(app)
    
    from app.services.cookie_csrf import init_cookie_csrf
    init_cookie_csrf(app, csrf)

    # Configure session with Redis before initializing
    try:
        redis_url = app.config.get('REDIS_URL', 'redis://localhost:6379/0')
        # R4-34: match on the SCHEME, not a substring. `'redis://' in url` is
        # false for `rediss://` (TLS) and for `unix://`, so those deployments
        # silently fell back to filesystem sessions — losing cross-worker
        # session sharing without any error.
        if redis_url and redis_url.startswith(REDIS_URL_SCHEMES):
            app.config['SESSION_REDIS'] = redis.from_url(redis_url)
    except Exception as e:
        app.logger.warning(f"Redis session setup failed: {e}. Using filesystem sessions.")
        app.config['SESSION_TYPE'] = 'filesystem'
    
    sess.init_app(app)
    from app.services.session_availability import guard_redis_sessions
    guard_redis_sessions(app)
    compress.init_app(app)
    
    # CORS configuration - Security
    CORS(app, resources={
        r"/api/*": {
            "origins": app.config.get('CORS_ORIGINS', ['http://localhost:5000']),
            "supports_credentials": app.config.get('CORS_SUPPORTS_CREDENTIALS', True),
            "allow_headers": app.config.get('CORS_ALLOW_HEADERS', ['Content-Type', 'Authorization', 'X-CSRF-Token']),
            "expose_headers": app.config.get('CORS_EXPOSE_HEADERS', ['Content-Type', 'X-CSRF-Token']),
            "max_age": app.config.get('CORS_MAX_AGE', 600)
        }
    })
    
    # ------------------------------------------------------------------
    # S05: Production secret validation — fail SAFE, independent of DEBUG.
    #
    # Previously enforcement was gated only on `not DEBUG`, so a misconfigured
    # `DEBUG=true` in production could start the app with placeholder secrets.
    # Enforcement is now gated on an explicit environment signal (FLASK_ENV) and
    # defaults to ON: anything that is not an EXPLICIT development/testing
    # environment is treated as production and must supply real secrets.
    #   • Nothing set            → treated as production → enforced (fail safe).
    #   • DEBUG=true, no FLASK_ENV → still production → enforced (closes the hole).
    #   • FLASK_ENV=development    → enforcement skipped (local-dev convenience).
    #   • Testing config           → enforcement skipped.
    # For local development set FLASK_ENV=development (compose/.env already default
    # to FLASK_ENV=production for every real deployment).
    # ------------------------------------------------------------------
    flask_env = os.environ.get('FLASK_ENV', 'production').strip().lower()
    _is_development_env = flask_env in ('development', 'dev', 'local')
    _enforce_secrets = not _is_development_env and not app.config.get('TESTING', False)

    if _enforce_secrets:
        secret_keys = ('SECRET_KEY', 'JWT_SECRET_KEY', 'WTF_CSRF_SECRET_KEY', 'ENCRYPTION_KEY')
        weak = [k for k in secret_keys if _is_weak_secret(app.config.get(k, ''))]
        if weak:
            raise RuntimeError(
                'Refusing to start: insecure, placeholder, or missing secret(s): '
                f'{", ".join(weak)}. '
                'Generate strong values with: '
                'python -c "import secrets; print(secrets.token_hex(32))" '
                'and set each as an environment variable or Docker secret. '
                '(For local development, set FLASK_ENV=development to bypass this check.)'
            )

        # The three signing keys must each be DISTINCT — reuse weakens isolation
        # between session signing, JWTs and CSRF tokens. Warn (do not block) so an
        # existing deployment that reused a key is not taken offline on restart.
        signing_values = [app.config.get(k) for k in ('SECRET_KEY', 'JWT_SECRET_KEY', 'WTF_CSRF_SECRET_KEY')]
        if len(set(signing_values)) < len(signing_values):
            app.logger.warning(
                'S05: SECRET_KEY, JWT_SECRET_KEY and WTF_CSRF_SECRET_KEY should each be a '
                'DISTINCT random value. Reusing one weakens cryptographic isolation.'
            )

        # Soft warning for short-but-real secrets (do not block running deployments).
        for k in secret_keys:
            v = app.config.get(k, '') or ''
            if v and len(v) < 32 and not _is_weak_secret(v):
                app.logger.warning(
                    'S05: %s is shorter than 32 characters — regenerate with '
                    'secrets.token_hex(32) for adequate entropy.', k
                )

    # Rate limiting
    limiter = Limiter(
        key_func=get_remote_address,
        app=app,
        default_limits=[app.config.get('RATELIMIT_DEFAULT', '200 per day')],
        storage_uri=app.config.get('RATELIMIT_STORAGE_URL', app.config.get('REDIS_URL', 'memory://')),
        enabled=app.config.get('RATELIMIT_ENABLED', True)
    )

    def _rate_limit(endpoint, *limit_args, **limit_kwargs):
        """Wrap a view function with a per-endpoint Flask-Limiter limit.

        No-op when the endpoint isn't registered, or when rate limiting is
        disabled (e.g. tests): skipping the wrap when disabled is behaviourally
        identical (the limiter wouldn't enforce anything) and avoids Flask-Limiter
        retaining a weakref to a per-test app's limiter, which otherwise raises
        'weakly-referenced object no longer exists' across app instances.
        """
        if not app.config.get('RATELIMIT_ENABLED', True):
            return
        if endpoint in app.view_functions:
            app.view_functions[endpoint] = limiter.limit(*limit_args, **limit_kwargs)(
                app.view_functions[endpoint]
            )
    
    # I15: Initialize Redis client for token blacklisting and check connectivity.
    global redis_client
    try:
        redis_url = app.config.get('REDIS_URL')
        if redis_url and redis_url != 'memory://':
            redis_client = redis.from_url(redis_url)
            redis_client.ping()  # Test connection
            app.logger.info('Redis connection successful')
        else:
            app.logger.warning(
                'I15: REDIS_URL not set or is memory://. '
                'Rate limiting is in-memory only (no cross-worker coordination). '
                'Durable session checks remain active; Redis denylist caching is unavailable.'
            )
    except Exception as e:
        redis_client = None
        if not app.config.get('DEBUG'):
            app.logger.warning(
                f'I15: Redis connection failed: {e}. '
                'Rate limiting will degrade to in-memory (per-worker) mode. '
                'Durable session checks remain active; Redis denylist caching is unavailable. '
                'Check REDIS_URL and that the Redis service is healthy.'
            )
        else:
            app.logger.debug(f'Redis unavailable (dev mode): {e}')
    
    # Initialize security audit logging
    from app.utils.security_audit import SecurityAuditLogger
    SecurityAuditLogger.init_app(app)

    # S10: Initialize local GeoIP2 reader (replaces external ip-api.com HTTP call).
    # The reader is opened once at startup and shared across all requests via the
    # app object (thread-safe reads). When GEOIP_DB_PATH is not set the feature is
    # silently disabled — login still works, suspicious-location emails are not sent.
    geoip_db_path = app.config.get('GEOIP_DB_PATH', '')
    if geoip_db_path and os.path.isfile(geoip_db_path):
        try:
            import geoip2.database
            app.geoip_reader = geoip2.database.Reader(geoip_db_path)
            app.logger.info(f'S10: GeoIP2 database loaded from {geoip_db_path}')
        except Exception as _geo_err:
            app.geoip_reader = None
            app.logger.warning(f'S10: Failed to open GeoIP2 database ({geoip_db_path}): {_geo_err}')
    else:
        app.geoip_reader = None
        if geoip_db_path:
            app.logger.warning(
                f'S10: GEOIP_DB_PATH is set to "{geoip_db_path}" but the file was not found. '
                'Suspicious-login country detection is disabled.'
            )
        else:
            app.logger.info(
                'S10: GEOIP_DB_PATH not set — suspicious-login country detection disabled. '
                'Set GEOIP_DB_PATH to the path of a MaxMind GeoLite2-City MMDB file to enable it. '
                'Download free: https://dev.maxmind.com/geoip/geolite2-free-geolocation-data'
            )
    
    # Security headers (CSP, HSTS, etc.)
    # S19: Talisman is now initialised unconditionally — DEBUG no longer disables
    # security headers entirely. In DEBUG mode we make two targeted relaxations:
    #   1. CSP is applied in report-only mode so violations appear in the browser
    #      console (devs can discover regressions) without breaking the dev workflow.
    #   2. CSP directives are widened to allow Vite HMR websockets (ws:/wss:),
    #      unsafe-inline/eval in script-src, and http: assets on localhost.
    #   3. HSTS is disabled in DEBUG — pinning HTTPS on localhost for a year would
    #      make the browser refuse HTTP connections and break local dev permanently.
    # All other headers (X-Frame-Options, X-Content-Type-Options, X-XSS-Protection,
    # Referrer-Policy, Feature-Policy) are always enforced in both modes.
    _is_debug = app.config.get('DEBUG', False)

    # Content Security Policy — Restrictive and compatible with the React/Vite SPA.
    # I04: 'unsafe-inline' removed from script-src — the Vite build produces no
    #      inline scripts. The only inline script is the I13 FOUC-prevention
    #      theme loader in index.html; its exact SHA-256 hash is allowlisted below
    #      so 'unsafe-inline' is not needed.
    # I05: frame-ancestors set to 'none' and X-Frame-Options set to DENY to
    #      prevent clickjacking across all browsers.
    #
    # I13: SHA-256 of the inline theme-loader script in frontend/index.html:
    #   (function(){var t=localStorage.getItem('theme');if(t==='light'||
    #   (!t&&window.matchMedia('(prefers-color-scheme: light)').matches)){
    #   document.documentElement.classList.add('light')}})()
    # If that script is ever changed, recompute with:
    #   python3 -c "import hashlib,base64; print('sha256-'+base64.b64encode(
    #     hashlib.sha256(open('frontend/index.html').read().split('<script>')[1]
    #     .split('</script>')[0].encode()).digest()).decode())"
    _FOUC_SCRIPT_HASH = "'sha256-5KS/AlEMDSJ/zkwZPRboc7IYkKJj144Vs8I/Mw2e2LY='"

    if _is_debug:
        # S19: DEBUG CSP — widened to allow Vite HMR (websockets, unsafe-eval, http:
        # assets on localhost). Applied in report-only mode so violations surface in
        # the browser console without breaking the dev workflow.
        csp = {
            'default-src': "'self'",
            'script-src': ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
            'style-src': ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            'font-src': ["'self'", "https://fonts.gstatic.com", "data:"],
            'img-src': ["'self'", "data:", "blob:", "https:", "http:"],
            'connect-src': [
                "'self'", "ws:", "wss:", "http:", "https:",
                "https://fonts.googleapis.com",
                "https://fonts.gstatic.com",
            ],
            'manifest-src': "'self'",
            'worker-src': ["'self'", "blob:"],
            'frame-src': ["'self'", "blob:"],    # Allow same-origin iframes and blob: PDF viewer
            'object-src': ["'none'"],
            'base-uri': ["'self'"],
            'form-action': ["'self'"],
            'frame-ancestors': "'none'",
            'report-uri': '/api/csp-report',  # S27: receive CSP violation reports in DEBUG too
        }
    else:
        # 'unsafe-inline' is required in style-src: third-party JS libraries
        # (recharts, react-hot-toast, react-spring, etc.) inject inline styles via
        # element.style and CSSStyleSheet.insertRule() — both of which ARE gated by
        # style-src in Chrome/Firefox despite being CSSOM calls (not HTML-parser paths).
        csp = {
            'default-src': "'self'",
            'script-src': ["'self'", _FOUC_SCRIPT_HASH],  # Hash allowlists the I13 theme-loader inline script
            'style-src': ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            'font-src': ["'self'", "https://fonts.gstatic.com", "data:"],
            'img-src': ["'self'", "data:", "blob:", "https:"],
            'connect-src': [
                "'self'",
                # Google Fonts: fetched by the service worker runtime cache (src/sw.js).
                "https://fonts.googleapis.com",
                "https://fonts.gstatic.com"
            ],
            'manifest-src': "'self'",
            'worker-src': ["'self'", "blob:"],  # Service worker + Workbox
            'frame-src': ["'self'", "blob:"],    # Allow same-origin iframes and blob: PDF viewer
            'object-src': ["'none'"],          # Block plugins/Flash
            'base-uri': ["'self'"],             # Prevent base-tag injection
            'form-action': ["'self'"],          # Prevent form hijacking
            'frame-ancestors': "'none'",        # I05: deny all framing (clickjacking)
            'report-uri': '/api/csp-report',  # S27: browser posts violations here for operator visibility
        }

    Talisman(
        app,
        force_https=False,  # Handle at reverse proxy
        # S19: HSTS disabled in DEBUG — pinning HTTPS on localhost for a year would
        # break HTTP-only dev servers permanently. Enabled unconditionally in production.
        strict_transport_security=not _is_debug,
        strict_transport_security_max_age=31536000,
        strict_transport_security_include_subdomains=True,
        strict_transport_security_preload=True,
        content_security_policy=csp,
        # S19: Report-only in DEBUG so CSP violations appear in the browser console
        # without blocking page load. Enforced (report_only=False) in production.
        content_security_policy_report_only=_is_debug,
        referrer_policy='strict-origin-when-cross-origin',
        feature_policy={
            'geolocation': "'self'",
            'camera': "'self'",
            'microphone': "'none'",
            'payment': "'none'",
            'usb': "'none'",
        },
        x_content_type_options=True,
        x_xss_protection=True,
        frame_options='DENY',  # I05: legacy browser clickjacking protection
    )

    # Register blueprints
    from app.routes import register_blueprints
    register_blueprints(app)

    from app.services.restore_transaction import (
        init_restore_coordination, note_startup_recovery, recover_unfinished, RestoreLockHeld)
    from app.routes.auth import presents_valid_access_token
    init_restore_coordination(app, presents_valid_access_token)
    from app.services.deletion import init_deletion_cleanup
    init_deletion_cleanup(app)
    from app.services.vehicle_photos import backfill_vehicle_thumbnails
    app.cli.add_command(backfill_vehicle_thumbnails)

    # ------------------------------------------------------------------
    # S11 / audit M-12: refuse a body larger than its route takes before anything reads it.
    #
    # BodyLimitedRequest refuses such a body when it is read, also one sent without a
    # Content-Length. This before_request answers from the Content-Length header, sooner
    # and the same way on every route: a view that catches every error around
    # request.get_json() would otherwise turn the refusal into a 400. The picture and
    # document routes keep the message their screens show; the exact byte limit is
    # still enforced in-view against the decoded file.
    # ------------------------------------------------------------------
    @app.before_request
    def _refuse_oversized_body():
        content_length = request.content_length
        if content_length is None or content_length <= request.max_content_length:
            return None
        file_limit = FILE_UPLOAD_LIMITS.get(request.endpoint)
        if file_limit is None:
            return _request_too_large()
        return jsonify({
            'error': f'File too large. Maximum size is {file_limit // MEGABYTE} MB.',
        }), 413

    # Audit L-6: PostgreSQL cannot store a NUL character in text, so a request carrying one
    # failed in the database with a 500. Refused here the same way on every route: in the
    # path, the query, a form field or any string of a JSON body. A JSON body nested beyond
    # what the parser takes is refused too, rather than escaping as a 500.
    @app.before_request
    def _refuse_nul_characters():
        if request.endpoint == CSP_REPORT_ENDPOINT:
            return None  # reads its own bounded body (C-1) and stores nothing
        try:
            body = request.get_json(silent=True)
        except RecursionError:
            return jsonify({'error': 'The JSON body is nested too deeply.',
                            'message_key': 'validation.invalidValue'}), 400
        if _contains_nul(body) or any(NUL_CHARACTER in text for text in _request_texts()):
            return jsonify({'error': 'Text must not contain NUL characters.',
                            'message_key': 'validation.invalidText'}), 400
        return None

    # I11: Apply a tight per-IP rate limit specifically to registration.
    # The global default (200/day) is too permissive — an attacker could create
    # thousands of accounts to exhaust vehicle_limit quotas or flood the DB.
    # Applied post-registration so auth.register exists in app.view_functions.
    # Flask-Limiter's before_request hook enforces this limit before the view
    # function runs; Redis unavailability is handled internally (fail-open + log).
    _rate_limit('auth.register',
        '5 per hour; 20 per day',
        error_message='Too many registration attempts. Please try again later.')

    # R4: Apply a dedicated per-IP rate limit to the public resend-verification
    # endpoint. It sends mail to an address the CALLER supplies and rotates the
    # account's verification token on every call, so under the global default a
    # single IP could both email-bomb an unverified address and keep invalidating
    # the victim's outstanding link. 5/hour is ample for genuine use (a user who
    # missed the first mail resends once or twice). A per-ACCOUNT cooldown in
    # resend_verification_email covers the distributed case this can't.
    # Passkeys: both public endpoints are unauthenticated. The options call
    # stores a short-lived challenge in Redis on every request, so an unbounded
    # caller could grow that keyspace; the sign-in call runs signature
    # verification. Neither is a credential-guessing surface (a passkey cannot
    # be brute-forced), so these bound resource use rather than guessing.
    _rate_limit('auth.passkey_sign_in_options',
        '60 per hour',
        error_message='Too many sign-in attempts. Please try again later.')

    _rate_limit('auth.passkey_sign_in',
        '30 per hour',
        error_message='Too many sign-in attempts. Please try again later.')

    _rate_limit('auth.resend_verification_email',
        '5 per hour',
        error_message='Too many requests. Please try again later.')

    # R4-04: the password-reset request endpoint has the same shape as the
    # resend above — it mails an address the CALLER supplies and rotates the
    # account's reset token — so it gets the same dedicated per-IP limit instead
    # of relying on the far more permissive global default. The per-ACCOUNT
    # cooldown in request_password_reset covers the distributed case.
    _rate_limit('auth.request_password_reset',
        '5 per hour',
        error_message='Too many requests. Please try again later.')

    # S23: Apply a dedicated per-IP rate limit to the public password-check
    # endpoint.  Without this only the global 100/hour default applies, letting
    # unauthenticated callers use the server as a high-volume HIBP API proxy or
    # test common passwords at scale.  30 per hour is generous for genuine use
    # (password-strength feedback during registration fires once per final
    # submission, not on every keystroke) while making bulk API abuse impractical.
    _rate_limit('auth.check_password_public',
        '30 per hour',
        error_message='Too many requests. Please try again later.')

    # ---------------------------------------------------------------------------
    # S24: rate limits per authenticated user, not per IP, for the costly
    # endpoints.  Keying by user_id means VPN-hopping or IPv6 rotation cannot
    # bypass the limit.
    #
    # _user_rate_key() extracts the authenticated user's ID from the JWT and
    # returns "user:<id>" as the bucket key.  On any failure (missing / expired /
    # invalid token) it falls back to the remote IP — the request will then fail
    # the @token_required check anyway, so no legitimate user is disadvantaged.
    # ---------------------------------------------------------------------------

    def _user_rate_key() -> str:
        """Per-user rate-limit key.

        Returns 'user:<id>' when a valid JWT is present, otherwise falls back
        to the remote IP address so unauthenticated requests are still bounded.
        """
        from app.routes.auth import _decode_access_token

        token = request.cookies.get('access_token')
        if not token and 'Authorization' in request.headers:
            try:
                token = request.headers['Authorization'].split(' ')[1]
            except IndexError:
                pass
        if token:
            try:
                data = _decode_access_token(token)
                return f"user:{data['user_id']}"
            except Exception:
                pass
        return get_remote_address()

    # OCR retry — 10/hour/user (re-runs tesseract, which is CPU-intensive).
    _rate_limit('attachments.retry_ocr',
        '10 per hour',
        key_func=_user_rate_key,
        error_message='Too many OCR retry requests. Please wait before trying again.')

    # Global search — 30/minute/user (generous for real-time debounced queries).
    _rate_limit('search.global_search',
        '30 per minute',
        key_func=_user_rate_key,
        error_message='Too many search requests. Please slow down.')

    # GC-102: every self-service deletion attempt, refused ones included, holds
    # the instance-wide exclusive restore lease while the password and backup
    # codes are hashed. Bound it per account, keyed like the search limit.
    _rate_limit('auth.delete_account',
        f'{ACCOUNT_DELETION_ATTEMPTS_PER_HOUR} per hour',
        key_func=_user_rate_key,
        error_message='Too many account deletion attempts. Please try again later.')

    # Audit N-01: starting a passkey enrolment checks the password and the 2FA code, so it
    # is a place to guess them for whoever holds a session. Bound per account, not per
    # address: a session can be used from any address.
    _rate_limit('auth.passkey_enrolment_options',
        f'{PASSKEY_ENROLMENT_ATTEMPTS_PER_HOUR} per hour',
        key_func=_user_rate_key,
        error_message='Too many passkey attempts. Please try again later.')

    # Finding acf_67fc45e5: issuing a widget API key checks the password and the 2FA code too.
    _rate_limit('widget.generate_api_key',
        f'{WIDGET_KEY_ATTEMPTS_PER_HOUR} per hour',
        key_func=_user_rate_key,
        error_message='Too many API key attempts. Please try again later.')

    # Finding acf_af50475e: turning 2FA on checks the password too.
    _rate_limit('auth.verify_2fa',
        f'{TWO_FACTOR_ENABLE_ATTEMPTS_PER_HOUR} per hour',
        key_func=_user_rate_key,
        error_message='Too many attempts to turn on two-factor sign-in. Please try again later.')

    # F05: per-IP limits on the PUBLIC (unauthenticated) shared-report endpoints.
    # The 256-bit token makes enumeration infeasible; these limits bound DoS /
    # scraping and the cost of the heavier PDF path.
    _rate_limit('reports.view_shared_report',
        '120 per hour',
        error_message='Too many requests. Please try again later.')
    _rate_limit('reports.download_shared_report_pdf',
        '20 per hour',
        error_message='Too many requests. Please try again later.')

    # L4: the widget endpoints are an unauthenticated-facing surface. Apply a
    # modest per-IP limit instead of a blanket blueprint exemption, so anonymous
    # probing is throttled while a legitimate Gethomepage poll (every few seconds)
    # stays well under it. The api-key management endpoints are token-authenticated
    # and low-frequency, so they fall under the app-wide default limit.
    _rate_limit('widget.homepage_widget', '120 per minute')
    _rate_limit('widget.homepage_vehicles', '120 per minute')

    # S22: Widget WSGI middleware — only strip headers that genuinely conflict
    # with cross-origin widget embedding.  All other security headers (HSTS,
    # X-Content-Type-Options, Referrer-Policy, Permissions-Policy, etc.) are
    # preserved because they do NOT interfere with Gethomepage / iframe use.
    #
    # Headers removed and why:
    #   Content-Security-Policy  — Talisman sets frame-ancestors:'none' which
    #                              would block any iframe embedding of the widget.
    #   X-Frame-Options          — Talisman sets DENY; same iframe conflict.
    #
    # WIDGET_CORS_ORIGINS (env var, default '*') lets operators restrict which
    # origins may call the widget API.  Widget endpoints use API-key auth (not
    # cookies), so even wildcard CORS does NOT introduce CSRF risk — browsers
    # never send cookies on cross-origin requests that use a wildcard ACAO.
    #
    # S09: when set to an explicit allowlist (comma- or space-separated origins,
    # e.g. "https://homepage.example.com https://nas.lan"), the middleware now
    # ECHOES BACK the request's Origin only if it is in the allowlist — the
    # correct CORS pattern. (Setting a multi-origin string verbatim as the ACAO
    # header is invalid per the Fetch spec and browsers reject it.) Server-side
    # callers like Gethomepage send no Origin header and do not enforce CORS, so
    # they keep working regardless of the allowlist.
    _widget_strip_headers = {'Content-Security-Policy', 'X-Frame-Options'}
    _widget_cors_raw = (app.config.get('WIDGET_CORS_ORIGINS', '*') or '').strip()
    _widget_allow_all = _widget_cors_raw == '*'
    # Normalise the allowlist: split on commas/whitespace, drop trailing slashes,
    # lowercase for case-insensitive scheme/host comparison.
    _widget_allowlist = frozenset(
        o.strip().rstrip('/').lower()
        for o in _widget_cors_raw.replace(',', ' ').split()
        if o.strip() and o.strip() != '*'
    )
    if _widget_allow_all:
        app.logger.warning(
            'S09: WIDGET_CORS_ORIGINS is "*" — the widget API is readable cross-origin '
            'by any website. This is safe for server-side callers like Gethomepage '
            '(API-key auth, no cookies), but if you call the widget API from a browser, '
            'set WIDGET_CORS_ORIGINS to an explicit allowlist '
            '(e.g. https://homepage.example.com) to restrict it.'
        )
    _original_wsgi = app.wsgi_app

    class WidgetHeaderMiddleware:
        def __init__(self, wsgi):
            self.wsgi = wsgi

        @staticmethod
        def _is_attachment_view(path):
            """Return True for /api/attachments/<int:id>/view paths."""
            parts = path.split('/')
            # ['', 'api', 'attachments', '<id>', 'view']
            return (
                len(parts) == 5
                and parts[1] == 'api'
                and parts[2] == 'attachments'
                and parts[3].isdigit()
                and parts[4] == 'view'
            )

        def __call__(self, environ, start_response):
            path = environ.get('PATH_INFO', '')
            if path.startswith('/api/widget/v1/'):
                # Decide the Access-Control-Allow-Origin value for THIS request.
                #   '*'                 → wildcard mode (default).
                #   echoed Origin       → request Origin is in the allowlist.
                #   None                → allowlist mode + Origin not allowed (or
                #                          absent): emit no ACAO header. Server-side
                #                          callers ignore this and still get data;
                #                          disallowed browsers are blocked by CORS.
                if _widget_allow_all:
                    _acao = '*'
                else:
                    _req_origin = environ.get('HTTP_ORIGIN', '')
                    _acao = _req_origin if _req_origin.strip().rstrip('/').lower() in _widget_allowlist else None

                def custom_start_response(status, headers, exc_info=None):
                    # Always strip embedding-conflicting headers + any pre-existing
                    # ACAO so the widget can be iframe-embedded; CORS headers are
                    # added only when an origin is permitted.
                    headers = [
                        (k, v) for k, v in headers
                        if k not in _widget_strip_headers
                        and k != 'Access-Control-Allow-Origin'
                    ]
                    if _acao is not None:
                        headers.append(('Access-Control-Allow-Origin', _acao))
                        headers.append(('Access-Control-Allow-Headers', 'X-API-Key, Content-Type'))
                        headers.append(('Access-Control-Allow-Methods', 'GET, OPTIONS'))
                        # Vary: Origin is required for cache-correctness whenever the
                        # response varies by Origin (i.e. anything but the wildcard).
                        if not _widget_allow_all:
                            headers.append(('Vary', 'Origin'))
                    return start_response(status, headers, exc_info)
                return self.wsgi(environ, custom_start_response)
            elif self._is_attachment_view(path):
                # S22-attach: Attachment inline viewer uses a same-origin <iframe>.
                # Talisman sets frame-ancestors:'none' globally (clickjacking protection),
                # but that also blocks our own app from embedding its own files.
                # Only for this endpoint we relax to 'self' so the viewer works while
                # any external site is still denied.  X-Frame-Options follows suit.
                def attach_start_response(status, headers, exc_info=None):
                    new_headers = []
                    for k, v in headers:
                        if k == 'Content-Security-Policy':
                            v = v.replace("frame-ancestors 'none'", "frame-ancestors 'self'")
                        elif k == 'X-Frame-Options':
                            v = 'SAMEORIGIN'
                        new_headers.append((k, v))
                    return start_response(status, new_headers, exc_info)
                return self.wsgi(environ, attach_start_response)
            return self.wsgi(environ, start_response)
    
    app.wsgi_app = WidgetHeaderMiddleware(_original_wsgi)

    # S11/GC-104: install_readiness (below) wraps this, so health probes never
    # reach proxy trust or its warnings.
    from app.services.proxy_trust import install_proxy_trust
    install_proxy_trust(app)

    # ================================================================
    # STATIC FILE SERVING (React SPA)
    # ================================================================

    @app.route('/uploads/<path:filename>')
    @limiter.exempt
    def serve_uploads(filename):
        """Serve user media (avatars + vehicle photos) via HMAC-signed URLs.

        This is a deliberately SEPARATE store from document attachments — do not
        repoint it at UPLOAD_FOLDER (that would break avatars/photos):
          * Avatars & vehicle photos -> <app_root>/../uploads  (this route)
            written by auth.py / vehicles.py, signed by User.avatar_url /
            Vehicle.photo_url via sign_upload_url().
          * Document attachments     -> UPLOAD_FOLDER (/app/volumes/attachments),
            served by /api/attachments/<id>/view (S20 signed media tokens).
        The route IS used and required; the read path matches the write path
        (both resolve to <app_root>/../uploads).
        """
        from app.utils import verify_upload_signature

        sig = request.args.get('sig', '')
        exp = request.args.get('exp', '')
        original_path = f'/uploads/{filename}'

        if not verify_upload_signature(original_path, exp, sig):
            return jsonify({'error': 'Forbidden'}), 403

        # Attack-surface reduction: this store only ever holds images, so refuse
        # to serve anything else even if a non-image file were somehow present.
        ext = filename.rsplit('.', 1)[-1].lower() if '.' in filename else ''
        if ext not in {'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tiff'}:
            return jsonify({'error': 'File not found'}), 404

        # send_from_directory uses safe_join (rejects traversal / absolute paths).
        from app.routes.backup import get_uploads_folder
        uploads_path = get_uploads_folder()
        full_path = os.path.join(uploads_path, filename)
        if not os.path.isfile(full_path):
            return jsonify({'error': 'File not found'}), 404

        response = send_from_directory(uploads_path, filename)
        # Defense-in-depth: never let served media be MIME-sniffed or executed as
        # active content, and keep private user media out of shared caches.
        response.headers['X-Content-Type-Options'] = 'nosniff'
        response.headers['Content-Security-Policy'] = "default-src 'none'; sandbox"
        response.headers['Cache-Control'] = 'private, max-age=3600'
        return response
    
    @app.route('/sw.js')
    @limiter.exempt
    def service_worker():
        """Serve service worker with correct headers."""
        response = send_from_directory(app.static_folder, 'sw.js')
        response.headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
        response.headers['Service-Worker-Allowed'] = '/'
        return response
    
    @app.route('/manifest.json')
    @limiter.exempt
    def manifest():
        """The address of the manifest before FIX-078, kept for copies installed from it.

        There is one manifest, written by the build as manifest.webmanifest; this answers with that file.
        """
        response = send_from_directory(app.static_folder, BUILT_MANIFEST_FILE, mimetype=MANIFEST_MIMETYPE)
        response.headers['Cache-Control'] = 'public, max-age=3600'
        return response
    
    @app.route('/favicon.ico')
    @limiter.exempt
    def favicon():
        """Serve favicon."""
        return send_from_directory(app.static_folder, 'favicon.ico')

    @app.route('/robots.txt')
    @limiter.exempt
    def robots_txt():
        """I19: Serve robots.txt with correct content-type and cache headers.
        Disallows all crawlers — GearCargo is a private PWA with no public pages.
        1-day cache: short enough that policy changes propagate within 24 h.
        """
        response = send_from_directory(app.static_folder, 'robots.txt',
                                       mimetype='text/plain')
        response.headers['Cache-Control'] = 'public, max-age=86400'
        return response

    @app.route('/api/csp-report', methods=['POST'])
    def csp_report():
        """S27: Receive Content-Security-Policy violation reports from browsers.

        Browsers POST a JSON body with Content-Type: application/csp-report
        whenever a resource load or inline script is blocked by CSP. This
        endpoint:
          - Accepts the report without authentication (browsers send it directly,
            not through user JS code — no auth cookie is available at this point).
          - Rate-limits to 20/min per IP to prevent DoS flooding.
          - Reads a bounded body and logs bounded fields: the sender chooses
            every byte, and each logged byte costs redaction time.
          - Logs violations at WARNING level with structured fields so operators
            can distinguish XSS attempts from browser-extension noise.
          - Returns 204 No Content (the browser ignores the response body),
            413 for an oversized body, 400 for a body that is not a report.
        """
        from app.services.csp_report import parse_violation_report, read_report_body

        # Browsers send Content-Type: application/csp-report, which
        # request.get_json() refuses, so the raw bytes are parsed.
        body = read_report_body(request.content_length, request.stream)
        if body is None:
            return '', 413
        report = parse_violation_report(body)
        if report is None:
            return '', 400
        # Suppress noisy browser-extension injections (chrome-extension:, moz-extension:, etc.)
        # These are false positives that obscure real violation signals.
        if report.from_browser_extension:
            return '', 204

        app.logger.warning(
            '[CSP] Violation reported | '
            f'blocked-uri={report.blocked_uri!r} | '
            f'directive={report.directive!r} | '
            f'document={report.document_uri!r} | '
            f'source={report.source_file!r}:{report.line_number}:{report.column_number} | '
            f'ip={request.remote_addr}'
        )

        return '', 204

    # Through _rate_limit like the other limited routes: a decorator applied while the limiter is off
    # keeps a weak reference to the last app built and fails once that app is gone (audit L-18).
    _rate_limit(CSP_REPORT_ENDPOINT, '20 per minute')

    @app.route('/logo.png')
    @limiter.exempt
    def logo():
        """Serve app logo."""
        return send_from_directory(os.path.join(app.static_folder, 'icons'), 'logo.png')
    
    @app.route('/', defaults={'path': ''})
    @app.route('/<path:path>')
    @limiter.exempt
    def serve_spa(path):
        """Serve React SPA - all routes fallback to index.html."""
        if path and os.path.exists(os.path.join(app.static_folder, path)):
            return send_from_directory(app.static_folder, path)
        if _is_build_file('/' + path):
            return _missing_file()
        return send_from_directory(app.static_folder, 'index.html')
    
    # Error handlers
    @app.errorhandler(404)
    def not_found(e):
        """Return JSON for API routes, the SPA shell for everything else.

        M3: branch on the REQUEST PATH, not str(e). str(e) is Werkzeug's human
        description ("404 Not Found: The requested URL…"), which never contains
        '/api/', so API misses (e.g. get_or_404 in admin routes) were returning
        index.html with HTTP 200 — invisible errors for API consumers.
        """
        if request.path.startswith('/api/'):
            return jsonify({'error': 'Not found'}), 404
        if _is_build_file(request.path):
            return _missing_file()
        return send_from_directory(app.static_folder, 'index.html')
    
    @app.errorhandler(500)
    def server_error(e):
        return jsonify({'error': 'Internal server error'}), 500
    
    @app.errorhandler(429)
    def ratelimit_handler(e):
        return jsonify({'error': 'Rate limit exceeded', 'message': str(e.description)}), 429

    @app.errorhandler(413)
    def request_too_large(e):
        return _request_too_large()

    from app.services.account_storage import LIMIT_REACHED_CODE, StorageLimitReached

    # 413, not 403: the offline queue reads 403 as "sign in again" and lists 413 as a refused upload.
    @app.errorhandler(StorageLimitReached)
    def storage_limit_reached(exc):
        return jsonify({'error': str(exc), 'code': LIMIT_REACHED_CODE, 'used': exc.used, 'limit': exc.limit}), 413
    
    # Recover before schedulers, startup jobs or administrator initialization
    # can write. A failure keeps the journal and request maintenance gate closed.
    with app.app_context():
        try:
            note_startup_recovery(app, recover_unfinished())
        except RestoreLockHeld:
            app.logger.info('Restore recovery skipped: another process holds the restore lock; requests stay guarded.')
        except Exception:
            app.logger.exception('Restore recovery pending; application access remains in maintenance.')

    from app.services.calendar_outbox import init_calendar_outbox
    init_calendar_outbox(app)

    from app.services.scheduler_ownership import register_scheduler_cli
    register_scheduler_cli(app)

    from app.routes.backup import register_system_restore_cli
    register_system_restore_cli(app)

    # Initialize default admin only while application activity is permitted.
    from app.services.restore_transaction import guarded_app_context, RestoreBusy
    try:
        with guarded_app_context(app):
            if role == 'web':
                init_default_admin(app)
    except RestoreBusy:
        app.logger.warning('Administrator initialization deferred until restore recovery completes.')

    from app.services.readiness import install_readiness
    install_readiness(app)

    return app


def init_default_admin(app):
    """Create default admin user from environment variables on first startup.
    
    This only creates an admin if:
    - ADMIN_EMAIL and ADMIN_PASSWORD are set
    - No users exist in the database yet
    
    The admin user is created with must_change_password=True for security.
    """
    admin_email = os.environ.get('ADMIN_EMAIL', '').strip()
    admin_password = os.environ.get('ADMIN_PASSWORD', '').strip()
    admin_username = os.environ.get('ADMIN_USERNAME', 'admin').strip()
    
    if not admin_email or not admin_password:
        return  # No default admin configured
    
    try:
        from app.models import User
        from app.services.administrators import lock_administrators

        # Only create if no users exist, decided under the lock registration takes too. The app
        # context ends the transaction, and with it the lock, on the early returns below.
        lock_administrators()
        if User.query.count() > 0:
            return
        
        # Check minimum password length (S03: floor raised to 12, matching
        # MIN_PASSWORD_LENGTH in routes/auth.py — kept as a literal here to avoid
        # importing the routes module during app construction).
        if len(admin_password) < 12:
            app.logger.warning('ADMIN_PASSWORD must be at least 12 characters. Skipping default admin creation.')
            return
        
        # Create the default admin
        admin = User(
            email=admin_email,
            username=admin_username,
            is_admin=True,
            must_change_password=True,
            calendar_enabled=True  # Enable calendar sync by default
        )
        admin.set_password(admin_password)
        
        db.session.add(admin)
        db.session.commit()
        
        from app.utils.logging_config import mask_email
        app.logger.info(f'Default admin user created: {mask_email(admin_email)}')
        app.logger.warning('IMPORTANT: Change the admin password immediately and remove ADMIN_PASSWORD from environment!')
        
        # Send email verification if email is enabled
        if app.config.get('MAIL_ENABLED'):
            try:
                from app.services.email_service import EmailVerificationService
                email_verification_service = EmailVerificationService()
                token = admin.generate_verification_token()
                email_verification_service.send_verification_email(admin, token)
                app.logger.info(f'Verification email sent to admin: {mask_email(admin_email)}')
            except Exception as email_error:
                app.logger.warning(f'Could not send verification email to admin: {email_error}')
        
    except Exception as e:
        app.logger.error(f'Failed to create default admin: {e}')
        db.session.rollback()
