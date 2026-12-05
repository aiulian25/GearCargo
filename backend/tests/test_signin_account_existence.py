"""A failed sign-in costs the same whether or not the account exists (audit M-2).

A wrong password for an existing account went through two bcrypt checks (the current scheme, then the legacy
one) while an address without an account was refused at once: about 400 ms against 10 ms, so the answer time
told which addresses have accounts. The tests count bcrypt checks rather than time them.
"""
import pytest

from app import bcrypt
from app.models import User
from app.models import user as user_model
from app.routes import auth

EXISTING_EMAIL = 'test@example.com'  # the `user` fixture
WRONG_PASSWORD = 'WrongPass123!'
LONGER_THAN_BCRYPT_INPUT = 'L' * 100  # past bcrypt's 72 bytes the legacy check raises instead of hashing
COST_FIELD = 2  # $2b$<cost>$<salt and hash>


@pytest.fixture(autouse=True)
def database_lockout_counter(monkeypatch):
    monkeypatch.setattr(auth, 'redis_client', None)


@pytest.fixture()
def bcrypt_checks(monkeypatch):
    calls = []
    original = bcrypt.check_password_hash

    def counting(*arguments):
        calls.append(arguments)
        return original(*arguments)
    monkeypatch.setattr(bcrypt, 'check_password_hash', counting)
    return calls


def failed_sign_in(app, email, password, address):
    return app.test_client().post('/api/auth/login', json={'email': email, 'password': password},
                                  environ_base={'REMOTE_ADDR': address})


@pytest.mark.parametrize('password', [WRONG_PASSWORD, LONGER_THAN_BCRYPT_INPUT], ids=['wrong', 'past bcrypt input'])
def test_a_missing_account_costs_the_same_bcrypt_checks_as_a_wrong_password(app, user, bcrypt_checks, password):
    failed_sign_in(app, EXISTING_EMAIL, password, '8.8.8.1')
    checks_for_an_existing_account = len(bcrypt_checks)
    bcrypt_checks.clear()

    failed_sign_in(app, 'nobody@example.invalid', password, '8.8.8.2')

    assert checks_for_an_existing_account > 0
    assert len(bcrypt_checks) == checks_for_an_existing_account


def test_both_get_the_same_answer(app, user):
    existing = failed_sign_in(app, EXISTING_EMAIL, WRONG_PASSWORD, '8.8.8.1')
    missing = failed_sign_in(app, 'nobody@example.invalid', WRONG_PASSWORD, '8.8.8.2')

    assert (missing.status_code, missing.get_json()) == (existing.status_code, existing.get_json())


def test_the_unknown_account_hash_costs_what_a_real_one_does_and_never_matches(app, user):
    unknown_account_hash = user_model._unknown_account_password_hash()

    assert unknown_account_hash.split('$')[COST_FIELD] == user.password_hash.split('$')[COST_FIELD]
    assert User.check_password_of_unknown_account('') is False
    assert User.check_password_of_unknown_account(WRONG_PASSWORD) is False
