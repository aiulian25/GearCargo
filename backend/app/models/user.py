"""
GearCargo - User Model
"""

from datetime import datetime, timedelta, timezone
from app.utils.timeutils import utc_naive_now, isoformat_utc
import base64
import functools
import hashlib
import hmac
import re
import secrets
import uuid
from flask_login import UserMixin
from app import db, bcrypt, login_manager


@login_manager.user_loader
def load_user(user_id):
    return db.session.get(User, int(user_id))


def _prehash_password(password: str) -> str:
    """Pre-hash a password to a fixed-length, ASCII, NUL-free token (S02).

    bcrypt silently ignores everything past the first 72 bytes of its input, so
    long passphrases (or multi-byte UTF-8 ones) are weaker than the user expects.
    We SHA-256 the password first and base64-encode the digest, yielding a
    constant 44-character ASCII string that is always well within bcrypt's limit
    and contains no NUL byte (which would also truncate the input). This is the
    same construction Django and Passlib use for ``bcrypt_sha256``.
    """
    digest = hashlib.sha256((password or '').encode('utf-8')).digest()
    return base64.b64encode(digest).decode('ascii')


UNKNOWN_ACCOUNT_SECRET_BYTES = 32


@functools.cache
def _unknown_account_password_hash():
    """A bcrypt hash of a secret nobody knows, made on first use with the app's bcrypt cost (audit M-2)."""
    return bcrypt.generate_password_hash(secrets.token_urlsafe(UNKNOWN_ACCOUNT_SECRET_BYTES)).decode('utf-8')


# Lifetime of an email-verification token. Shared so callers can derive when a
# token was issued from its expiry (there is no separate "issued at" column).
EMAIL_VERIFICATION_TTL_HOURS = 48

# Lifetime of a password-reset link. A module constant (not just a default arg)
# so `_reserve_password_reset` can derive the issue time from the
# stored expiry the way the verification cooldown already does.
PASSWORD_RESET_TTL_HOURS = 24


def _as_utc(dt):
    """Coerce a DB-loaded (naive-UTC) or aware datetime to aware UTC.

    Token-expiry columns are written with ``datetime.now(timezone.utc)`` but the
    ``db.DateTime`` column is tz-naive, so SQLAlchemy reads them back WITHOUT a
    tzinfo. Comparing that naive value against an aware ``datetime.now(...)``
    raises ``TypeError`` and 500s every valid reset/verification request. This
    normalises either form to aware UTC so the comparison is always safe.
    """
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


# A SHA-256 hex digest — 64 lowercase hex characters.
_SHA256_HEX = re.compile(r'[0-9a-f]{64}')

# The currency of an account that has not chosen one.
DEFAULT_CURRENCY = 'GBP'


ACCOUNT_THEMES = ('dark', 'light')
FALLBACK_THEME = 'dark'


def configured_theme():
    """Column default: an account created without a theme takes the deployment's DEFAULT_THEME.

    A value that is not a theme falls back to dark. Accounts that exist keep theirs.
    """
    from flask import current_app, has_app_context
    configured = current_app.config.get('DEFAULT_THEME') if has_app_context() else None
    theme = str(configured or '').strip().lower()
    return theme if theme in ACCOUNT_THEMES else FALLBACK_THEME


def owner_currency(context):
    """Column default: a money record saved without a currency is in its owner's chosen one.

    The old literal defaults (EUR for expenses, USD for policies) labelled pounds as euros.
    """
    user_id = context.get_current_parameters().get('user_id')
    if user_id is None:
        return None
    chosen = context.connection.execute(db.select(User.currency).where(User.id == user_id)).scalar()
    return (chosen or DEFAULT_CURRENCY).upper()


class User(UserMixin, db.Model):
    """User model for authentication and profile."""
    
    __tablename__ = 'users'
    __table_args__ = (db.UniqueConstraint('export_namespace', name='uq_user_export_namespace'),)
    export_namespace = db.Column(db.String(36), nullable=False, default=lambda: str(uuid.uuid4()))
    
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(80), unique=True, nullable=False, index=True)
    email = db.Column(db.String(120), unique=True, nullable=False, index=True)
    password_hash = db.Column(db.String(255), nullable=False)
    
    # Profile
    first_name = db.Column(db.String(50))
    last_name = db.Column(db.String(50))
    avatar = db.Column(db.String(255))
    
    # Preferences
    language = db.Column(db.String(10), default='en')
    timezone = db.Column(db.String(50), default='UTC')
    theme = db.Column(db.String(10), default=configured_theme)
    currency = db.Column(db.String(5), default=DEFAULT_CURRENCY)  # Currency code (GBP, EUR, RON, USD)
    distance_unit = db.Column(db.String(10), default='km')  # km or miles
    volume_unit = db.Column(db.String(10), default='liters')  # liters or gallons
    date_format = db.Column(db.String(20), default='DD/MM/YYYY')  # Date display format
    country_preference = db.Column(db.String(3))  # ISO country code
    preferences = db.Column(db.JSON, default=dict)
    
    # 2FA / Security
    two_factor_secret = db.Column(db.Text)  # Encrypted (Fernet) — S06
    two_factor_enabled = db.Column(db.Boolean, default=False)
    two_factor_backup_codes = db.Column(db.JSON)
    two_factor_last_step = db.Column(db.Integer)  # M-4: 30 s step of the last accepted code; only newer ones count
    email_otp_secret = db.Column(db.Text)  # Encrypted (Fernet) — S15; widened from String(32)
    email_verified = db.Column(db.Boolean, default=False)
    email_verification_token = db.Column(db.String(255))
    email_verification_expires = db.Column(db.DateTime)  # Token expiration
    password_reset_token = db.Column(db.String(255))
    password_reset_expires = db.Column(db.DateTime)
    last_password_change = db.Column(db.DateTime)
    
    # Status
    is_active = db.Column(db.Boolean, default=True)
    is_admin = db.Column(db.Boolean, default=False)
    is_dummy = db.Column(db.Boolean, default=False)  # Initial admin marker
    must_change_password = db.Column(db.Boolean, default=False)  # Force password change on next login
    
    # Limits
    vehicle_limit = db.Column(db.Integer, default=10)
    max_sessions = db.Column(db.Integer, default=10)  # Max concurrent sessions (1 = single device)
    
    # API Key for external integrations (Gethomepage, etc.)
    api_key = db.Column(db.String(64), nullable=True)  # DEPRECATED — nulled post-migration; use api_key_hash (S07)
    api_key_hash = db.Column(db.String(64), unique=True, index=True, nullable=True)  # SHA-256 hex of raw key (S07)
    api_key_prefix = db.Column(db.String(12), nullable=True)  # First 8 chars for display only (S07)
    
    # Email Notifications
    # E-mail alerts only. Push follows each device's own subscription.
    notifications_enabled = db.Column(db.Boolean, default=True)
    # The one switch over both channels: no reminder, due-date, report or backup alert while set.
    # Sign-in security and account e-mails are not alerts and still go out.
    alerts_paused = db.Column(db.Boolean, nullable=False, default=False, server_default=db.false())
    notification_email = db.Column(db.Text)  # Encrypted (Fernet) custom notification email
    notification_email_hash = db.Column(db.String(64), index=True)  # SHA-256 for lookups
    notification_email_verified = db.Column(db.Boolean, default=False)
    notification_email_token = db.Column(db.String(255))  # Verification token
    notification_email_token_exp = db.Column(db.DateTime)  # Token expiry
    notification_email_consented_at = db.Column(db.DateTime)  # GDPR consent timestamp
    notification_email_consent_ip = db.Column(db.String(45))  # IP at consent time
    notification_email_bounce_count = db.Column(db.Integer, default=0)  # Auto-disable after N bounces
    unsubscribe_token = db.Column(db.String(64), unique=True, index=True)  # For one-click unsubscribe
    email_insurance_alerts = db.Column(db.Boolean, default=True)
    email_tax_alerts = db.Column(db.Boolean, default=True)
    email_service_alerts = db.Column(db.Boolean, default=True)
    email_reminder_alerts = db.Column(db.Boolean, default=True)
    login_alerts_enabled = db.Column(db.Boolean, default=True)  # S18: opt-out for suspicious login/device detection
    daily_alerts_enabled = db.Column(db.Boolean, default=True)   # Controls the 8 AM daily alert digest
    weekly_report_enabled = db.Column(db.Boolean, default=False)
    monthly_report_enabled = db.Column(db.Boolean, default=True)
    alert_days_before = db.Column(db.Integer, default=14)  # Days before due date to alert
    last_weekly_report = db.Column(db.DateTime)
    last_monthly_report = db.Column(db.DateTime)
    
    # Location Settings
    location_lat = db.Column(db.Float)  # User's saved latitude
    location_lon = db.Column(db.Float)  # User's saved longitude
    location_name = db.Column(db.String(255))  # Human readable location (e.g., "Brighton, UK")
    location_auto_detect = db.Column(db.Boolean, default=True)  # Auto-detect or use saved
    
    # Calendar Sync
    calendar_enabled = db.Column(db.Boolean, default=False)
    calendar_provider = db.Column(db.String(50))  # google, nextcloud, baikal, radicale, caldav
    calendar_url = db.Column(db.String(500))  # CalDAV URL
    calendar_username = db.Column(db.String(255))
    calendar_password = db.Column(db.Text)  # Encrypted
    calendar_id = db.Column(db.String(255))  # Specific calendar to use
    calendar_last_sync = db.Column(db.DateTime)
    # R8: server-side secret bound into every ICS feed JWT. Rotating it revokes
    # ALL outstanding feed URLs at once — the kill switch a plain 90-day JWT
    # (no jti, no server state) could never provide.
    calendar_feed_secret = db.Column(db.String(64))
    
    # DB-backed lockout fallback (used when Redis is unavailable)
    failed_login_attempts = db.Column(db.Integer, default=0, nullable=False, server_default='0')
    locked_until = db.Column(db.DateTime, nullable=True)

    # Timestamps
    created_at = db.Column(db.DateTime, default=utc_naive_now)
    updated_at = db.Column(db.DateTime, default=utc_naive_now, onupdate=utc_naive_now)
    last_login = db.Column(db.DateTime)
    
    # Relationships
    vehicles = db.relationship('Vehicle', backref='owner', lazy='dynamic', cascade='all, delete-orphan')
    reminders = db.relationship('Reminder', backref='user', lazy='dynamic', cascade='all, delete-orphan')
    backups = db.relationship('Backup', backref='user', lazy='dynamic', cascade='all, delete-orphan')
    push_subscriptions = db.relationship('PushSubscription', backref='user', lazy='dynamic', cascade='all, delete-orphan')
    passkeys = db.relationship('Passkey', backref='user', lazy='dynamic', cascade='all, delete-orphan')
    
    def __repr__(self):
        return f'<User {self.username}>'
    
    def set_password(self, password):
        """Hash and set the password; the widget API key issued under the old one stops working.

        S02: the password is SHA-256 pre-hashed before bcrypt so bcrypt's 72-byte
        truncation can never silently weaken a long passphrase.
        """
        self.password_hash = bcrypt.generate_password_hash(_prehash_password(password)).decode('utf-8')
        self.last_password_change = datetime.now(timezone.utc)
        self.revoke_api_key()

    def revoke_api_key(self):
        """The widget API key (Gethomepage) stops working: its hash is all the server kept of it."""
        self.api_key_hash = None
        self.api_key_prefix = None
        self.api_key = None

    def check_password(self, password):
        """Check a password against the stored hash.

        S02: verifies against the new pre-hashed scheme first. For accounts whose
        hash predates S02 (raw bcrypt over the password), we fall back to the
        legacy check and, on a match, transparently upgrade the stored hash to
        the new scheme so the 72-byte protection applies going forward.
        """
        if not self.password_hash:
            return False

        # New scheme: bcrypt over the SHA-256 pre-hash.
        try:
            if bcrypt.check_password_hash(self.password_hash, _prehash_password(password)):
                return True
        except Exception:
            pass

        # Legacy scheme: bcrypt over the raw password (pre-S02). Upgrade on match.
        try:
            if bcrypt.check_password_hash(self.password_hash, password):
                try:
                    self.password_hash = bcrypt.generate_password_hash(
                        _prehash_password(password)
                    ).decode('utf-8')
                    db.session.commit()
                except Exception:
                    db.session.rollback()
                return True
        except Exception:
            pass

        return False

    @staticmethod
    def check_password_of_unknown_account(password):
        """For an address without an account: do the work check_password does for a wrong password, then refuse.

        M-2: a missing account used to be refused at once and an existing one after two bcrypt checks, so the
        answer time told which addresses have accounts.
        """
        User(password_hash=_unknown_account_password_hash()).check_password(password)
        return False
    
    @staticmethod
    def _hash_reset_token(raw_token: str) -> str:
        """Return SHA-256 hex digest of a raw reset token (S08)."""
        return hashlib.sha256(raw_token.encode('utf-8')).hexdigest()

    def generate_reset_token(self, expires_hours=PASSWORD_RESET_TTL_HOURS):
        """Generate a password reset token.

        Stores only the SHA-256 hash in the database (S08).
        Returns the raw token — callers must deliver it to the user and never store it.
        """
        raw_token = secrets.token_urlsafe(32)
        self.password_reset_token = User._hash_reset_token(raw_token)  # store hash only
        self.password_reset_expires = datetime.now(timezone.utc) + timedelta(hours=expires_hours)
        db.session.commit()
        return raw_token  # raw token returned once — never stored
    
    @staticmethod
    def verify_reset_token(token):
        """Verify a password reset token and return the user.

        Hashes the incoming token before DB lookup so the column never holds a
        plaintext value that could be used directly if the DB is read (S08).
        """
        if not token:
            return None
        hashed = User._hash_reset_token(token)
        user = User.query.filter_by(password_reset_token=hashed).first()
        if user is None:
            return None
        if user.password_reset_expires is None or _as_utc(user.password_reset_expires) < datetime.now(timezone.utc):
            return None
        return user
    
    def generate_verification_token(self, expires_hours=EMAIL_VERIFICATION_TTL_HOURS):
        """Generate an email verification token.

        R7: stores only the SHA-256 hash, the same posture S08 gave password
        reset — a DB/backup leak must not yield working verification links.
        Returns the RAW token; callers put it in the link and never store it.
        """
        raw_token = secrets.token_urlsafe(32)
        self.email_verification_token = User._hash_reset_token(raw_token)
        self.email_verification_expires = datetime.now(timezone.utc) + timedelta(hours=expires_hours)
        db.session.commit()
        return raw_token

    @staticmethod
    def verify_email_token(token):
        """Verify an email verification token and return the user."""
        if not token:
            return None
        user = User.query.filter_by(
            email_verification_token=User._hash_reset_token(token)
        ).first()
        if user is None:
            return None
        if user.email_verification_expires is None or _as_utc(user.email_verification_expires) < datetime.now(timezone.utc):
            return None
        return user
    
    def mark_email_verified(self):
        """Mark email as verified and clear the token."""
        self.email_verified = True
        self.email_verification_token = None
        self.email_verification_expires = None
        db.session.commit()
    
    @property
    def display_name(self):
        """Return display name."""
        if self.first_name and self.last_name:
            return f"{self.first_name} {self.last_name}"
        return self.username

    @property
    def chosen_currency(self):
        """The currency this person chose in their profile, for display and for new records."""
        return (self.currency or DEFAULT_CURRENCY).upper()

    def get_decrypted_notification_email(self):
        """Decrypt the notification email field. Returns empty string if not set."""
        if not self.notification_email:
            return ''
        try:
            from app.utils.encryption import decrypt_field
            return decrypt_field(self.notification_email)
        except Exception:
            return ''

    def get_effective_notification_email(self):
        """Return the verified notification email, or fall back to account email."""
        if self.notification_email and self.notification_email_verified:
            decrypted = self.get_decrypted_notification_email()
            if decrypted:
                return decrypted
        return self.email

    def set_notification_email_encrypted(self, plaintext_email):
        """Encrypt and store a notification email + its hash."""
        from app.utils.encryption import encrypt_field, hash_email
        if plaintext_email:
            self.notification_email = encrypt_field(plaintext_email.strip().lower())
            self.notification_email_hash = hash_email(plaintext_email)
        else:
            self.notification_email = None
            self.notification_email_hash = None

    def _derive_unsubscribe_token(self) -> str:
        """The raw one-click-unsubscribe token for this user.

        R4-24: derived from the app SECRET_KEY rather than stored, so the value
        in the database is only ever its SHA-256 hash and a DB/backup leak
        yields no working link — the S08/R7 posture the reset and verification
        tokens already have.

        Derived rather than randomly minted because this token is LONG-LIVED:
        every digest e-mail rebuilds the same URL, so a random value would have
        to be re-minted (and the previous e-mail's link broken) on every send.
        SECRET_KEY rotation invalidates these links, exactly as it already
        invalidates sessions and reset tokens.
        """
        from flask import current_app

        secret = current_app.config['SECRET_KEY']
        message = f'unsubscribe:{self.id}'.encode('utf-8')
        return hmac.new(secret.encode('utf-8'), message, hashlib.sha256).hexdigest()

    def generate_unsubscribe_token(self):
        """Return the RAW unsubscribe token, storing only its hash.

        Callers put the return value in the e-mail link and never store it.
        """
        raw_token = self._derive_unsubscribe_token()
        self.unsubscribe_token = User._hash_reset_token(raw_token)
        return raw_token

    @staticmethod
    def find_by_unsubscribe_token(raw_token):
        """Resolve a raw unsubscribe token to its user, or None.

        Rows written before R4-24 hold the raw value; those are matched on the
        legacy column and upgraded to a hash in place, so links already sitting
        in users' inboxes keep working. Mirrors calendar_service's transparent
        re-encryption.
        """
        if not raw_token:
            return None

        hashed = User._hash_reset_token(raw_token)
        user = User.query.filter_by(unsubscribe_token=hashed).first()
        if user:
            return user

        # The legacy path matches the column verbatim, so it must never be
        # reached with a hash-shaped value — otherwise the stored hash itself
        # would work as a link, which is precisely what R4-24 removes. Legacy
        # tokens were secrets.token_urlsafe(48), whose alphabet is far wider
        # than hex, so no real one is excluded here.
        if _SHA256_HEX.fullmatch(raw_token):
            return None

        legacy_user = User.query.filter_by(unsubscribe_token=raw_token).first()
        if legacy_user:
            legacy_user.unsubscribe_token = hashed
        return legacy_user

    def get_or_create_calendar_feed_secret(self):
        """Return the ICS-feed secret, creating it on first use (R8)."""
        if not self.calendar_feed_secret:
            self.calendar_feed_secret = secrets.token_hex(16)
            db.session.commit()
        return self.calendar_feed_secret

    def rotate_calendar_feed_secret(self):
        """Invalidate every outstanding ICS feed URL by minting a new secret."""
        self.calendar_feed_secret = secrets.token_hex(16)
        db.session.commit()
        return self.calendar_feed_secret

    def end_lasting_access(self):
        """Every calendar feed link and the widget API key stop working; the caller commits.

        The next feed link issued creates a new secret (get_or_create_calendar_feed_secret).
        """
        self.calendar_feed_secret = None
        self.revoke_api_key()

    @staticmethod
    def calendar_feed_fingerprint(secret: str) -> str:
        """Hash embedded in the feed JWT so the token never carries the secret."""
        return hashlib.sha256((secret or '').encode('utf-8')).hexdigest()

    def generate_notification_email_token(self, expires_hours=72):
        """Generate a verification token for the notification email.

        R7: stores only the SHA-256 hash and returns the RAW token (see
        generate_verification_token).
        """
        raw_token = secrets.token_urlsafe(32)
        self.notification_email_token = User._hash_reset_token(raw_token)
        self.notification_email_token_exp = datetime.now(timezone.utc) + timedelta(hours=expires_hours)
        return raw_token

    def _signed_avatar_url(self):
        """Return a signed URL for the user avatar."""
        if not self.avatar:
            return None
        from app.utils import sign_upload_url
        return sign_upload_url(self.avatar)

    def to_profile_dict(self, include_private=False):
        """Only the account owner receives the resolved dashboard preference."""
        from app.services.dashboard_layout import profile_layout

        layout, count = profile_layout(self)
        data = self.to_dict(include_private=include_private, vehicle_count=count)
        data['dashboard_layout'] = layout
        # Never return a second, unresolved copy with a stale favourite.
        if isinstance(data.get('preferences'), dict):
            data['preferences'] = dict(data['preferences'])
            data['preferences'].pop('dashboard_layout', None)
            # Keep the online-only home tariff out of cached profiles.
            data['preferences'].pop('home_charging_tariff', None)
        return data

    @property
    def receives_email_alerts(self):
        return bool(self.notifications_enabled) and not self.alerts_paused

    def to_dict(self, include_private=False, vehicle_count=None):
        """Convert to dictionary."""
        data = {
            'id': self.id,
            'username': self.username,
            'name': self.display_name,  # Alias for frontend compatibility
            'email': self.email,
            'display_name': self.display_name,
            'avatar': self._signed_avatar_url(),
            # User preferences - always included for frontend sync
            'language': self.language or 'en',
            'timezone': self.timezone or 'UTC',
            'theme': self.theme or FALLBACK_THEME,
            'currency': self.currency or DEFAULT_CURRENCY,
            'distance_unit': self.distance_unit or 'km',
            'volume_unit': self.volume_unit or 'liters',
            'date_format': self.date_format or 'DD/MM/YYYY',
            'country_preference': self.country_preference,
            # Location settings
            'location_lat': self.location_lat,
            'location_lon': self.location_lon,
            'location_name': self.location_name,
            'location_auto_detect': self.location_auto_detect if self.location_auto_detect is not None else True,
            # Account info
            'is_admin': self.is_admin,
            'is_active': self.is_active if self.is_active is not None else True,
            'must_change_password': self.must_change_password,
            'two_factor_enabled': self.two_factor_enabled,
            'email_verified': self.email_verified,
            'vehicle_limit': self.vehicle_limit,
            # R4-17: callers listing many users pass a pre-computed count so
            # this does not issue one query per serialized user.
            'vehicle_count': (self.vehicles.count() if vehicle_count is None
                              else vehicle_count),
            'created_at': isoformat_utc(self.created_at) if self.created_at else None,
        }
        
        if include_private:
            data['preferences'] = self.preferences
            # Email notification settings
            data['notifications_enabled'] = self.notifications_enabled if self.notifications_enabled is not None else True
            data['alerts_paused'] = bool(self.alerts_paused)
            data['notification_email'] = self.get_decrypted_notification_email()
            data['notification_email_verified'] = self.notification_email_verified or False
            data['email_insurance_alerts'] = self.email_insurance_alerts if self.email_insurance_alerts is not None else True
            data['email_tax_alerts'] = self.email_tax_alerts if self.email_tax_alerts is not None else True
            data['email_service_alerts'] = self.email_service_alerts if self.email_service_alerts is not None else True
            data['email_reminder_alerts'] = self.email_reminder_alerts if self.email_reminder_alerts is not None else True
            data['login_alerts_enabled'] = self.login_alerts_enabled if self.login_alerts_enabled is not None else True
            data['daily_alerts_enabled'] = self.daily_alerts_enabled if self.daily_alerts_enabled is not None else True
            data['weekly_report_enabled'] = self.weekly_report_enabled if self.weekly_report_enabled is not None else False
            data['monthly_report_enabled'] = self.monthly_report_enabled if self.monthly_report_enabled is not None else True
            data['alert_days_before'] = self.alert_days_before or 14
            # Calendar sync settings
            data['calendar_enabled'] = self.calendar_enabled if self.calendar_enabled is not None else False
            data['calendar_provider'] = self.calendar_provider
            data['calendar_url'] = self.calendar_url
            data['calendar_username'] = self.calendar_username
            data['calendar_id'] = self.calendar_id
            data['calendar_configured'] = bool(self.calendar_provider and self.calendar_url and self.calendar_username)
            data['calendar_last_sync'] = isoformat_utc(self.calendar_last_sync) if self.calendar_last_sync else None
        
        return data
