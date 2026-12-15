"""Audit N-02: new backup codes need the password and a second factor, as disabling 2FA does.

With the password alone, a session holder could mint ten fresh codes and use one to
disable 2FA or to sign in: the second factor then protected nothing a password did not.
"""
import pyotp
import pytest
from werkzeug.security import check_password_hash

from app import db
from app.models import ActivityLog, User
from tests.test_2fa_disable import PASSWORD, _enable_2fa

REGENERATE_URL = '/api/auth/2fa/regenerate-backup'
CURRENT_BACKUP_CODE = 'DEADBEEF'
CURRENT_BACKUP_CODE_AS_TYPED = 'dead-beef'
UNKNOWN_BACKUP_CODE = 'FEEDFACE'
WRONG_PASSWORD = 'NotMyPassword!'
ISSUED_CODE_COUNT = 10
TOTP_MODULUS = 1_000_000
TOTP_DIGITS = 6
DENIED_EVENT = '2fa_backup_regeneration_denied'
CODE_REFUSAL = 'Invalid or missing 2FA code'
PASSWORD_REFUSAL = 'Password verification failed'
TWO_FACTOR_OFF_REFUSAL = '2FA is not enabled'


@pytest.fixture()
def protected_account(app, user):
    """The fixture user with 2FA on and one unused backup code: (user id, TOTP secret)."""
    with app.app_context():
        secret = _enable_2fa(user.id, backup_plain=CURRENT_BACKUP_CODE)
        return user.id, secret


def _live_code(secret):
    return pyotp.TOTP(secret).now()


def _wrong_code(secret):
    return str((int(_live_code(secret)) + 1) % TOTP_MODULUS).zfill(TOTP_DIGITS)


def _account(app, user_id):
    with app.app_context():
        db.session.remove()
        return db.session.get(User, user_id)


def _is_stored(app, user_id, backup_code):
    stored_codes = _account(app, user_id).two_factor_backup_codes or []
    return any(check_password_hash(hashed, backup_code) for hashed in stored_codes)


def _stored_codes_are(app, user_id, issued_codes):
    """Each stored hash against the code issued in its place: one slow hash per code, not one per pair."""
    stored_codes = _account(app, user_id).two_factor_backup_codes or []
    same_count = len(stored_codes) == len(issued_codes)
    return same_count and all(check_password_hash(hashed, code) for hashed, code in zip(stored_codes, issued_codes))


def _refusals(app, user_id):
    with app.app_context():
        return ActivityLog.query.filter_by(event_type=DENIED_EVENT, user_id=user_id).all()


def _regenerate(client, headers, **factors):
    return client.post(REGENERATE_URL, json={'password': PASSWORD, **factors}, headers=headers)


def _assert_refused_with_the_codes_untouched(app, user_id, response):
    assert response.status_code == 403, response.get_json()
    assert response.get_json() == {'error': CODE_REFUSAL}
    account = _account(app, user_id)
    assert account.two_factor_enabled is True
    assert len(account.two_factor_backup_codes) == 1
    assert _is_stored(app, user_id, CURRENT_BACKUP_CODE)


@pytest.mark.parametrize(
    'factors',
    [{}, {'totp_code': ''}, {'backup_code': ''}, {'totp_code': None, 'backup_code': None}],
    ids=['no code', 'blank authenticator code', 'blank backup code', 'null codes'],
)
def test_the_password_alone_gets_no_codes(app, client, protected_account, auth_headers, factors):
    user_id, _secret = protected_account

    response = _regenerate(client, auth_headers(user_id), **factors)

    _assert_refused_with_the_codes_untouched(app, user_id, response)


def test_a_wrong_authenticator_code_gets_no_codes(app, client, protected_account, auth_headers):
    user_id, secret = protected_account

    response = _regenerate(client, auth_headers(user_id), totp_code=_wrong_code(secret))

    _assert_refused_with_the_codes_untouched(app, user_id, response)


def test_an_unknown_backup_code_gets_no_codes(app, client, protected_account, auth_headers):
    user_id, _secret = protected_account

    response = _regenerate(client, auth_headers(user_id), backup_code=UNKNOWN_BACKUP_CODE)

    _assert_refused_with_the_codes_untouched(app, user_id, response)


def test_a_refusal_is_recorded(app, client, protected_account, auth_headers):
    user_id, _secret = protected_account

    _regenerate(client, auth_headers(user_id))

    refusals = _refusals(app, user_id)
    assert len(refusals) == 1
    assert refusals[0].success is False
    assert refusals[0].event_category == 'auth'


def test_the_password_and_a_live_code_issue_ten_new_codes(app, client, protected_account, auth_headers):
    user_id, secret = protected_account

    response = _regenerate(client, auth_headers(user_id), totp_code=_live_code(secret))

    assert response.status_code == 200, response.get_json()
    issued_codes = response.get_json()['backup_codes']
    assert len(set(issued_codes)) == ISSUED_CODE_COUNT
    assert _stored_codes_are(app, user_id, issued_codes)
    assert _account(app, user_id).two_factor_enabled is True
    assert not _is_stored(app, user_id, CURRENT_BACKUP_CODE)
    assert _refusals(app, user_id) == []


def test_an_unused_backup_code_issues_new_codes_and_ends_with_the_old_ones(app, client, protected_account, auth_headers):
    user_id, _secret = protected_account
    headers = auth_headers(user_id)

    response = _regenerate(client, headers, backup_code=CURRENT_BACKUP_CODE_AS_TYPED)

    assert response.status_code == 200, response.get_json()
    assert len(response.get_json()['backup_codes']) == ISSUED_CODE_COUNT
    assert not _is_stored(app, user_id, CURRENT_BACKUP_CODE)
    assert _regenerate(client, headers, backup_code=CURRENT_BACKUP_CODE).status_code == 403


def test_an_issued_code_is_a_second_factor_from_then_on(app, client, protected_account, auth_headers):
    user_id, secret = protected_account
    headers = auth_headers(user_id)
    first_codes = _regenerate(client, headers, totp_code=_live_code(secret)).get_json()['backup_codes']

    response = _regenerate(client, headers, backup_code=first_codes[0])

    assert response.status_code == 200, response.get_json()
    assert _stored_codes_are(app, user_id, response.get_json()['backup_codes'])


def test_a_live_code_issues_codes_only_once(app, client, protected_account, auth_headers):
    user_id, secret = protected_account
    headers = auth_headers(user_id)
    live_code = _live_code(secret)
    first_codes = _regenerate(client, headers, totp_code=live_code).get_json()['backup_codes']

    replayed = _regenerate(client, headers, totp_code=live_code)

    assert replayed.status_code == 403, replayed.get_json()
    assert _stored_codes_are(app, user_id, first_codes)


def test_a_wrong_password_is_refused_before_the_code_is_looked_at(app, client, protected_account, auth_headers):
    user_id, secret = protected_account
    headers = auth_headers(user_id)
    live_code = _live_code(secret)

    refused = client.post(REGENERATE_URL, json={'password': WRONG_PASSWORD, 'totp_code': live_code}, headers=headers)

    assert refused.status_code == 403, refused.get_json()
    assert refused.get_json() == {'error': PASSWORD_REFUSAL}
    assert _is_stored(app, user_id, CURRENT_BACKUP_CODE)
    assert _refusals(app, user_id) == []
    # The refused request did not use the code up.
    assert _regenerate(client, headers, totp_code=live_code).status_code == 200


def test_without_two_factor_there_is_nothing_to_regenerate(app, client, user, auth_headers):
    with app.app_context():
        user_id = user.id

    response = _regenerate(client, auth_headers(user_id))

    assert response.status_code == 400, response.get_json()
    assert response.get_json() == {'error': TWO_FACTOR_OFF_REFUSAL}
    assert _account(app, user_id).two_factor_backup_codes is None
