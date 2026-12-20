"""Finding acf_67fc45e5: a session alone no longer turns into a widget API key, and a new password ends the key.

The key outlives every session: that is its purpose, a dashboard reads it without signing in. Before, any
signed-in session could issue one, so a stolen or borrowed session became lasting read access to vehicle names,
number plates, mileage and reminders, and neither signing out nor a new password ended it.
"""
import pyotp
import pytest

from app import WIDGET_KEY_ATTEMPTS_PER_HOUR, create_app, db
from app.config import TestingConfig
from app.models import User
from tests.test_2fa_disable import PASSWORD, _enable_2fa
from tests.test_session_management import _bearer, _issue_tokens, _other_user

API_KEY_URL = '/api/widget/api-key'
HOMEPAGE_URL = '/api/widget/v1/homepage'
PASSWORD_URL = '/api/auth/password'
REVOKE_OTHERS_URL = '/api/auth/sessions/revoke-others'
KEY_HEADER = 'X-API-Key'
ISSUED = 200
REFUSED = 403
TOO_MANY = 429
WRONG_PASSWORD = 'NotMyPassword!'
NEW_PASSWORD = 'NewStrongerPass123!'
BACKUP_CODE = 'DEADBEEF'
STORED_HASH = 'a' * 64
STORED_PREFIX = 'aaaaaaaa'


def issue_key(client, headers, **verification):
    return client.post(API_KEY_URL, headers=headers, json=verification)


def key_works(client, key):
    return client.get(HOMEPAGE_URL, headers={KEY_HEADER: key}).status_code == ISSUED


def stored_key_hash(app, user_id):
    with app.app_context():
        db.session.remove()
        return db.session.get(User, user_id).api_key_hash


@pytest.mark.parametrize('verification', [{}, {'password': WRONG_PASSWORD}], ids=['no password', 'wrong password'])
def test_a_session_alone_issues_no_key(app, client, user, auth_headers, verification):
    answer = issue_key(client, auth_headers(user.id), **verification)

    assert answer.status_code == REFUSED, answer.get_json()
    assert stored_key_hash(app, user.id) is None


def test_the_password_issues_a_key_that_works(client, user, auth_headers):
    answer = issue_key(client, auth_headers(user.id), password=PASSWORD)

    assert answer.status_code == ISSUED, answer.get_json()
    assert key_works(client, answer.get_json()['raw_key'])


def test_with_two_factor_sign_in_the_password_alone_is_not_enough(app, client, user, auth_headers):
    secret = _enable_2fa(user.id, backup_plain=BACKUP_CODE)
    headers = auth_headers(user.id)

    password_only = issue_key(client, headers, password=PASSWORD)
    with_code = issue_key(client, headers, password=PASSWORD, totp_code=pyotp.TOTP(secret).now())

    assert password_only.status_code == REFUSED and password_only.get_json()['requires_2fa'] is True
    assert with_code.status_code == ISSUED, with_code.get_json()


def test_a_backup_code_counts_as_the_second_factor(app, client, user, auth_headers):
    _enable_2fa(user.id, backup_plain=BACKUP_CODE)

    answer = issue_key(client, auth_headers(user.id), password=PASSWORD, backup_code=BACKUP_CODE)

    assert answer.status_code == ISSUED, answer.get_json()


def test_a_new_password_ends_the_key(client, user, auth_headers):
    headers = auth_headers(user.id)
    key = issue_key(client, headers, password=PASSWORD).get_json()['raw_key']

    changed = client.put(PASSWORD_URL, headers=headers,
                         json={'current_password': PASSWORD, 'new_password': NEW_PASSWORD})

    assert changed.status_code == ISSUED, changed.get_json()
    assert not key_works(client, key)


def test_every_way_of_setting_a_password_ends_the_key(user):
    user.api_key_hash, user.api_key_prefix = STORED_HASH, STORED_PREFIX

    user.set_password(NEW_PASSWORD)

    assert user.api_key_hash is None and user.api_key_prefix is None


def test_signing_out_other_devices_keeps_the_key(client, user, auth_headers):
    """The key is the dashboard's own credential, not a device's session: Integrations shows and revokes it."""
    headers = auth_headers(user.id)
    key = issue_key(client, headers, password=PASSWORD).get_json()['raw_key']

    client.post(REVOKE_OTHERS_URL, headers=headers)

    assert key_works(client, key)


def test_key_attempts_are_limited_per_account(tmp_path):
    """The password and the code can be guessed here by whoever holds a session, from any address."""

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
    statuses = [issue_key(limited_client, first_headers, password=WRONG_PASSWORD).status_code
                for _ in range(WIDGET_KEY_ATTEMPTS_PER_HOUR + 1)]
    second_status = issue_key(limited_client, second_headers, password=WRONG_PASSWORD).status_code

    with limited_app.app_context():
        db.session.remove()
        db.drop_all()

    assert statuses == [REFUSED] * WIDGET_KEY_ATTEMPTS_PER_HOUR + [TOO_MANY]
    assert second_status == REFUSED
