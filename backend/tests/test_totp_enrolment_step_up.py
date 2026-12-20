"""Finding acf_af50475e: turning two-factor sign-in on takes the password, as adding a passkey does.

Before, a session alone could set up an authenticator and receive the backup codes: whoever held a session for a
moment could install their own second factor and lock the account's owner out once that session ended. Verifying
again once 2FA was on also handed out fresh backup codes without the step-up that regenerating them takes.
"""
import pyotp
import pytest

from app import TWO_FACTOR_ENABLE_ATTEMPTS_PER_HOUR, create_app, db
from app.config import TestingConfig
from app.models import User
from tests.test_2fa_disable import PASSWORD, _enable_2fa
from tests.test_session_management import _bearer, _issue_tokens, _other_user

SETUP_URL = '/api/auth/2fa/setup'
VERIFY_URL = '/api/auth/2fa/verify'
ENABLED = 200
ALREADY_ENABLED = 400
REFUSED = 403
TOO_MANY = 429
WRONG_PASSWORD = 'NotMyPassword!'
BACKUP_CODE = 'DEADBEEF'
ISSUED_BACKUP_CODES = 10
ANY_CODE = '123456'


def staged_secret(client, headers):
    return client.post(SETUP_URL, headers=headers).get_json()['secret']


def enable(client, headers, code, **verification):
    return client.post(VERIFY_URL, headers=headers, json={'code': code, **verification})


def account(app, user_id):
    with app.app_context():
        db.session.remove()
        return db.session.get(User, user_id)


@pytest.mark.parametrize('verification', [{}, {'password': WRONG_PASSWORD}], ids=['no password', 'wrong password'])
def test_a_session_alone_cannot_turn_two_factor_sign_in_on(app, client, user, auth_headers, verification):
    headers = auth_headers(user.id)

    answer = enable(client, headers, pyotp.TOTP(staged_secret(client, headers)).now(), **verification)

    assert answer.status_code == REFUSED, answer.get_json()
    assert 'backup_codes' not in answer.get_json()
    stored = account(app, user.id)
    assert not stored.two_factor_enabled and not stored.two_factor_backup_codes


def test_the_password_turns_it_on_and_hands_out_backup_codes(app, client, user, auth_headers):
    headers = auth_headers(user.id)

    answer = enable(client, headers, pyotp.TOTP(staged_secret(client, headers)).now(), password=PASSWORD)

    assert answer.status_code == ENABLED, answer.get_json()
    assert len(answer.get_json()['backup_codes']) == ISSUED_BACKUP_CODES
    assert account(app, user.id).two_factor_enabled


def test_a_refused_password_does_not_spend_the_code(client, user, auth_headers):
    headers = auth_headers(user.id)
    code = pyotp.TOTP(staged_secret(client, headers)).now()

    refused = enable(client, headers, code, password=WRONG_PASSWORD)
    accepted = enable(client, headers, code, password=PASSWORD)

    assert refused.status_code == REFUSED
    assert accepted.status_code == ENABLED, accepted.get_json()


def test_backup_codes_are_not_handed_out_again_once_it_is_on(app, client, user, auth_headers):
    secret = _enable_2fa(user.id, backup_plain=BACKUP_CODE)

    answer = enable(client, auth_headers(user.id), pyotp.TOTP(secret).now(), password=PASSWORD)

    assert answer.status_code == ALREADY_ENABLED
    assert 'backup_codes' not in answer.get_json()


def test_attempts_are_limited_per_account(tmp_path):
    """The password can be guessed here by whoever holds a session, from any address."""

    class LimitedConfig(TestingConfig):
        SQLALCHEMY_DATABASE_URI = f'sqlite:///{tmp_path}/limited.sqlite'
        SESSION_TYPE = 'filesystem'
        SESSION_FILE_DIR = str(tmp_path / 'sessions')
        VOLUMES_PATH = UPLOAD_FOLDER = BACKUP_FOLDER = str(tmp_path)
        REDIS_URL = 'memory://'
        RATELIMIT_ENABLED = True
        RATELIMIT_STORAGE_URL = 'memory://'
        RATELIMIT_DEFAULT = '1000 per hour'

    limited_app = create_app(LimitedConfig)
    with limited_app.app_context():
        db.create_all()
        first_user = db.session.get(User, _other_user('first'))
        second_user = db.session.get(User, _other_user('second'))
        first_headers = _bearer(_issue_tokens(limited_app, first_user)[0])
        second_headers = _bearer(_issue_tokens(limited_app, second_user)[0])

    limited_client = limited_app.test_client()
    statuses = [enable(limited_client, first_headers, ANY_CODE, password=WRONG_PASSWORD).status_code
                for _ in range(TWO_FACTOR_ENABLE_ATTEMPTS_PER_HOUR + 1)]
    second_status = enable(limited_client, second_headers, ANY_CODE, password=WRONG_PASSWORD).status_code

    with limited_app.app_context():
        db.session.remove()
        db.drop_all()

    assert statuses == [REFUSED] * TWO_FACTOR_ENABLE_ATTEMPTS_PER_HOUR + [TOO_MANY]
    assert second_status == REFUSED
