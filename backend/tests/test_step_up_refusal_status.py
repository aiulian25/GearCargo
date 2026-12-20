"""A password or code refused by one of the web app's signed-in forms answers 403, never 401.

The session is sound when such a check fails. The web client reads every 401 as an
expired session: it refreshes, retries, and then signs the person out, so a mistyped
password on the profile, password or two-factor forms used to end the session.
The words and flags of each refusal are what those forms read, and stay as they were.
"""
import pyotp
import pytest

from app import db
from app.routes import auth
from app.routes.auth import _set_totp_secret
from tests.test_2fa_disable import PASSWORD, _enable_2fa
from tests.test_totp_single_use import StagedSecretCache

PROFILE_URL = '/api/auth/me'
PASSWORD_URL = '/api/auth/password'
SETUP_VERIFY_URL = '/api/auth/2fa/verify'
DISABLE_URL = '/api/auth/2fa/disable'
REGENERATE_URL = '/api/auth/2fa/regenerate-backup'
REFUSED = 403
SESSION_SOUND = 200
WRONG_PASSWORD = 'NotMyPassword!'
NEW_PASSWORD = 'NewStrongerPass123!'
NEW_EMAIL = 'renamed@example.com'
# Stands for a code that is not the account's; each test swaps in a real wrong one.
A_WRONG_CODE = '<a wrong code>'
TOTP_MODULUS = 1_000_000
TOTP_DIGITS = 6

PASSWORD_REQUIRED = {'error': 'Password required for account changes', 'requires_verification': True}
CODE_REQUIRED = {'error': '2FA code required', 'requires_2fa': True}
CODE_INVALID = {'error': 'Invalid 2FA code'}
SECOND_FACTOR_INVALID = {'error': 'Invalid or missing 2FA code'}
PASSWORD_VERIFICATION_FAILED = {'error': 'Password verification failed'}
SETUP_CODE_INVALID = {'error': 'Invalid verification code'}

PROFILE_CHANGE = {'email': NEW_EMAIL}
PASSWORD_CHANGE = {'new_password': NEW_PASSWORD}

WHILE_TWO_FACTOR_IS_OFF = [
    pytest.param('PUT', PROFILE_URL, PROFILE_CHANGE, PASSWORD_REQUIRED, id='profile change, no password'),
    pytest.param('PUT', PROFILE_URL, {**PROFILE_CHANGE, 'current_password': WRONG_PASSWORD},
                 {'error': 'Incorrect password'}, id='profile change, wrong password'),
    pytest.param('PUT', PASSWORD_URL, {**PASSWORD_CHANGE, 'current_password': WRONG_PASSWORD},
                 {'error': 'Current password is incorrect'}, id='password change, wrong password'),
]

WHILE_TWO_FACTOR_IS_ON = [
    pytest.param('PUT', PROFILE_URL, {**PROFILE_CHANGE, 'current_password': PASSWORD},
                 CODE_REQUIRED, id='profile change, no code'),
    pytest.param('PUT', PROFILE_URL, {**PROFILE_CHANGE, 'current_password': PASSWORD, 'totp_code': A_WRONG_CODE},
                 CODE_INVALID, id='profile change, wrong code'),
    pytest.param('PUT', PASSWORD_URL, {**PASSWORD_CHANGE, 'current_password': PASSWORD},
                 CODE_REQUIRED, id='password change, no code'),
    pytest.param('PUT', PASSWORD_URL, {**PASSWORD_CHANGE, 'current_password': PASSWORD, 'totp_code': A_WRONG_CODE},
                 CODE_INVALID, id='password change, wrong code'),
    pytest.param('POST', DISABLE_URL, {'password': WRONG_PASSWORD},
                 PASSWORD_VERIFICATION_FAILED, id='disabling 2FA, wrong password'),
    pytest.param('POST', DISABLE_URL, {'password': PASSWORD},
                 SECOND_FACTOR_INVALID, id='disabling 2FA, no code'),
    pytest.param('POST', DISABLE_URL, {'password': PASSWORD, 'totp_code': A_WRONG_CODE},
                 SECOND_FACTOR_INVALID, id='disabling 2FA, wrong code'),
    pytest.param('POST', REGENERATE_URL, {'password': WRONG_PASSWORD},
                 PASSWORD_VERIFICATION_FAILED, id='new backup codes, wrong password'),
    pytest.param('POST', REGENERATE_URL, {'password': PASSWORD, 'totp_code': A_WRONG_CODE},
                 SECOND_FACTOR_INVALID, id='new backup codes, wrong code'),
]


def _wrong_code(secret):
    live_code = pyotp.TOTP(secret).now()
    return str((int(live_code) + 1) % TOTP_MODULUS).zfill(TOTP_DIGITS)


def _with_a_real_wrong_code(body, secret):
    return {field: _wrong_code(secret) if value == A_WRONG_CODE else value for field, value in body.items()}


def _assert_refused_with_the_session_intact(app, headers, response, refusal):
    assert response.status_code == REFUSED, response.get_json()
    assert response.get_json() == refusal
    assert app.test_client().get(PROFILE_URL, headers=headers).status_code == SESSION_SOUND


@pytest.mark.parametrize('method, path, body, refusal', WHILE_TWO_FACTOR_IS_OFF)
def test_a_refused_password_answers_403_and_keeps_the_session(app, user, auth_headers, method, path, body, refusal):
    headers = auth_headers(user.id)

    response = app.test_client().open(path, method=method, headers=headers, json=body)

    _assert_refused_with_the_session_intact(app, headers, response, refusal)


@pytest.mark.parametrize('method, path, body, refusal', WHILE_TWO_FACTOR_IS_ON)
def test_a_refusal_while_2fa_is_on_answers_403_and_keeps_the_session(app, user, auth_headers, method, path, body, refusal):
    secret = _enable_2fa(user.id)
    headers = auth_headers(user.id)

    response = app.test_client().open(path, method=method, headers=headers,
                                      json=_with_a_real_wrong_code(body, secret))

    _assert_refused_with_the_session_intact(app, headers, response, refusal)


def test_a_mistyped_setup_code_answers_403_and_keeps_the_session(app, user, auth_headers):
    staged = pyotp.random_base32()
    _set_totp_secret(user, staged)
    db.session.commit()
    headers = auth_headers(user.id)

    response = app.test_client().post(SETUP_VERIFY_URL, headers=headers, json={'code': _wrong_code(staged), 'password': PASSWORD})

    _assert_refused_with_the_session_intact(app, headers, response, SETUP_CODE_INVALID)


def test_a_mistyped_setup_code_for_a_secret_staged_in_the_cache_answers_403(app, user, auth_headers, monkeypatch):
    staged = pyotp.random_base32()
    monkeypatch.setattr(auth, 'redis_client', StagedSecretCache(user.id, staged))
    headers = auth_headers(user.id)

    response = app.test_client().post(SETUP_VERIFY_URL, headers=headers, json={'code': _wrong_code(staged), 'password': PASSWORD})
    monkeypatch.setattr(auth, 'redis_client', None)

    _assert_refused_with_the_session_intact(app, headers, response, SETUP_CODE_INVALID)
