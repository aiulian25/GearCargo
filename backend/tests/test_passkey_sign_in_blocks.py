"""A blocked address or device is refused a passkey sign-in, as it is refused a password one.

The address and device blocks were checked by the password route alone. A person at an address an
administrator had blocked was told "Access denied" for the password and then signed in with a
passkey. Nothing in WebAuthn is stubbed here: a software authenticator answers, as in
test_passkey_ceremony_rules.py.
"""

from http import HTTPStatus
from typing import NamedTuple

import pytest

from app import db
from app.models import ActivityLog, User
from app.routes import auth
from tests.test_2fa_disable import PASSWORD
from tests.test_passkey_ceremony_rules import (  # noqa: F401
    CREDENTIAL_FIELD,
    NEVER_USED,
    _recorded_use,
    enrolled_authenticator,
)
from tests.test_passkey_enrolment_step_up import (
    ACCOUNT_EMAIL,
    CURRENT_ACCOUNT_URL,
    SIGN_IN_OPTIONS_URL,
    SIGN_IN_URL,
)
from tests.test_passkeys import hosted  # noqa: F401

PASSWORD_SIGN_IN_URL = '/api/auth/login'
ADMINISTRATOR_NAME = 'administrator'
ADMINISTRATOR_EMAIL = 'administrator@example.invalid'
BLOCKED_ADDRESS = '203.0.113.7'
FREE_ADDRESS = '198.51.100.9'
BLOCKED_BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0'
FREE_BROWSER = ('Mozilla/5.0 (Macintosh; Intel Mac OS X 15_1) AppleWebKit/605.1.15 (KHTML, like Gecko) '
                'Version/18.1 Safari/605.1.15')
BLOCKED_FIELD = 'blocked'
BLOCK_TYPE_FIELD = 'block_type'
RECORD_ID_FIELD = 'id'
SIGN_IN_METHOD_FIELD = 'method'
PASSKEY_METHOD = 'passkey'


class Caller(NamedTuple):
    """Where a request comes from: its address and its browser."""
    address: str
    browser: str


class Block(NamedTuple):
    """One kind of block: how an administrator imposes it, a caller it catches and how a refusal names it."""
    admin_url: str
    target: dict
    record_field: str
    caught: Caller
    block_type: str
    event_type: str


FREE_CALLER = Caller(FREE_ADDRESS, FREE_BROWSER)
ADDRESS_BLOCK = Block('/api/admin/blocked/ip', {'ip_address': BLOCKED_ADDRESS}, 'blocked_ip',
                      Caller(BLOCKED_ADDRESS, FREE_BROWSER), 'ip', 'login_blocked_ip')
DEVICE_BLOCK = Block('/api/admin/blocked/device', {'user_agent': BLOCKED_BROWSER}, 'blocked_device',
                     Caller(FREE_ADDRESS, BLOCKED_BROWSER), 'device', 'login_blocked_device')
EITHER_BLOCK = [pytest.param(ADDRESS_BLOCK, id='address'), pytest.param(DEVICE_BLOCK, id='device')]


@pytest.fixture(autouse=True)
def database_lockout_counter(monkeypatch):
    """The database counter is per test; the Redis one CI shares is not."""
    monkeypatch.setattr(auth, 'redis_client', None)


@pytest.fixture()
def administrator_headers(app, auth_headers):
    with app.app_context():
        administrator = User(username=ADMINISTRATOR_NAME, email=ADMINISTRATOR_EMAIL, is_active=True, is_admin=True)
        administrator.set_password(PASSWORD)
        db.session.add(administrator)
        db.session.commit()
        return auth_headers(administrator.id, is_admin=True)


def _impose(app, administrator_headers, block):
    """Block as an administrator does, and return the URL that lifts the block again."""
    imposed = app.test_client().post(block.admin_url, json=block.target, headers=administrator_headers)
    assert imposed.status_code == HTTPStatus.CREATED, imposed.get_json()
    return f'{block.admin_url}/{imposed.get_json()[block.record_field][RECORD_ID_FIELD]}/unblock'


def _sent_by(caller):
    """What makes a test request arrive from that caller's address and browser."""
    return {'headers': {'User-Agent': caller.browser}, 'environ_base': {'REMOTE_ADDR': caller.address}}


def _challenge(visitor, caller):
    return visitor.post(SIGN_IN_OPTIONS_URL, **_sent_by(caller))


def _answer(visitor, authenticator, challenge, caller):
    credential = authenticator.get(challenge.get_json())
    return visitor.post(SIGN_IN_URL, json={CREDENTIAL_FIELD: credential}, **_sent_by(caller))


def _passkey_sign_in(app, authenticator, caller):
    visitor = app.test_client()
    return _answer(visitor, authenticator, _challenge(visitor, caller), caller)


def _blocked_sign_ins_logged(app, block):
    """The way of signing in that each logged refusal of this kind names."""
    with app.app_context():
        refusals = ActivityLog.query.filter_by(event_type=block.event_type).order_by(ActivityLog.id).all()
        return [refusal.extra_data.get(SIGN_IN_METHOD_FIELD) for refusal in refusals]


def _assert_refused_as_blocked(refused, block):
    assert refused.status_code == HTTPStatus.FORBIDDEN, refused.get_json()
    assert refused.get_json()[BLOCKED_FIELD] is True
    assert refused.get_json()[BLOCK_TYPE_FIELD] == block.block_type


@pytest.mark.parametrize('block', EITHER_BLOCK)
def test_a_blocked_caller_is_given_no_sign_in_challenge(app, administrator_headers, enrolled_authenticator, block):
    _impose(app, administrator_headers, block)

    refused = _challenge(app.test_client(), block.caught)

    _assert_refused_as_blocked(refused, block)
    assert _blocked_sign_ins_logged(app, block) == [PASSKEY_METHOD]


@pytest.mark.parametrize('block', EITHER_BLOCK)
def test_a_blocked_caller_cannot_sign_in_with_a_passkey(app, user, administrator_headers, enrolled_authenticator,
                                                       block):
    """The challenge is taken where no block applies, as by a caller that was blocked a moment later."""
    _impose(app, administrator_headers, block)
    visitor = app.test_client()
    challenge = _challenge(visitor, FREE_CALLER)

    refused = _answer(visitor, enrolled_authenticator, challenge, block.caught)

    _assert_refused_as_blocked(refused, block)
    assert visitor.get(CURRENT_ACCOUNT_URL).status_code == HTTPStatus.UNAUTHORIZED
    assert _recorded_use(app, user.id) == NEVER_USED
    assert _blocked_sign_ins_logged(app, block) == [PASSKEY_METHOD]


@pytest.mark.parametrize('block', EITHER_BLOCK)
def test_the_passkey_and_the_password_are_refused_alike(app, administrator_headers, enrolled_authenticator, block):
    _impose(app, administrator_headers, block)
    credentials = {'email': ACCOUNT_EMAIL, 'password': PASSWORD}

    by_password = app.test_client().post(PASSWORD_SIGN_IN_URL, json=credentials, **_sent_by(block.caught))
    by_passkey = _challenge(app.test_client(), block.caught)

    _assert_refused_as_blocked(by_password, block)
    assert (by_passkey.status_code, by_passkey.get_json()) == (by_password.status_code, by_password.get_json())


@pytest.mark.parametrize('block', EITHER_BLOCK)
def test_a_caller_the_block_does_not_catch_still_signs_in(app, administrator_headers, enrolled_authenticator, block):
    _impose(app, administrator_headers, block)

    signed_in = _passkey_sign_in(app, enrolled_authenticator, FREE_CALLER)

    assert signed_in.status_code == HTTPStatus.OK, signed_in.get_json()
    assert _blocked_sign_ins_logged(app, block) == []


@pytest.mark.parametrize('block', EITHER_BLOCK)
def test_a_lifted_block_lets_the_passkey_sign_in_again(app, administrator_headers, enrolled_authenticator, block):
    lift_url = _impose(app, administrator_headers, block)
    lifted = app.test_client().post(lift_url, json={}, headers=administrator_headers)

    signed_in = _passkey_sign_in(app, enrolled_authenticator, block.caught)

    assert lifted.status_code == HTTPStatus.OK, lifted.get_json()
    assert signed_in.status_code == HTTPStatus.OK, signed_in.get_json()
