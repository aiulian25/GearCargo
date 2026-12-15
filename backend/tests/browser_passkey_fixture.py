"""Opt-in browser fixture for whole passkey ceremonies: the real ceremony store and one synthetic account.

Start it as browser_queue_fixture.py is started, with GC_BROWSER_CSRF_TEST=1, CSRF_TRUSTED_ORIGINS set to the
runner's origin and REDIS_URL naming a disposable Redis: challenges are kept there, as in production. A synthetic
ENCRYPTION_KEY is needed too, because the two-factor secret is stored encrypted. queue_A gets two-factor sign-in
with a fixed secret and one backup code, which frontend/browser-tests/passkeyCeremony.mjs answers with.
"""
from werkzeug.security import generate_password_hash

from tests.browser_queue_fixture import app
from app import db
from app.models import User
from app.routes.auth import _set_totp_secret

OWNER_USERNAME = 'queue_A'
TOTP_SECRET = 'GEARCARGOPASSKEYFIXTURE234567ABC'
BACKUP_CODE = 'DEADBEEF'
BACKUP_CODE_HASH_METHOD = 'pbkdf2:sha256'

with app.app_context():
    owner = User.query.filter_by(username=OWNER_USERNAME).one()
    owner.two_factor_enabled = True
    _set_totp_secret(owner, TOTP_SECRET)
    owner.two_factor_backup_codes = [generate_password_hash(BACKUP_CODE, method=BACKUP_CODE_HASH_METHOD)]
    db.session.commit()
