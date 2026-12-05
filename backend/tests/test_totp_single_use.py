"""A one-time code works once (audit M-4).

Every second-factor check accepted any code of the current or an adjacent 30 s step (R4-26) and remembered
nothing, so a code seen once - through a phishing proxy or over a shoulder - signed in again for up to about
90 seconds. The step of each accepted code is now stored with the account, and only a newer one is accepted.
"""
import importlib.util
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pyotp
import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine, inspect, text

from app import db
from app.routes import auth
from app.routes.auth import _set_totp_secret

MIGRATION_FILE = Path(__file__).parents[1] / 'migrations/versions/remember_two_factor_step.py'
EMAIL = 'test@example.com'  # the `user` fixture
PASSWORD = 'StrongPass123!'
NEW_PASSWORD = 'NewStrongerPass123!'
STEP_SECONDS = 30
PENDING_SECRET_KEY = '2fa_pending:{user_id}'
BARRIER_TIMEOUT_SECONDS = 10
SIGNED_IN = 200
ENABLED = 200
REFUSED = 401
DELETION_REFUSED = 403  # never 401 there: the web client signs out on any 401


@pytest.fixture(autouse=True)
def database_lockout_counter(monkeypatch):
    monkeypatch.setattr(auth, 'redis_client', None)
    monkeypatch.setattr(auth, 'check_password_breach', lambda password: 0)


@pytest.fixture()
def secret(user):
    value = pyotp.random_base32()
    _set_totp_secret(user, value)
    user.two_factor_enabled = True
    db.session.commit()
    return value


class StagedSecretCache:
    """Just what /2fa/verify asks of Redis when setup staged the secret there."""

    def __init__(self, user_id, staged):
        self.values = {PENDING_SECRET_KEY.format(user_id=user_id): staged.encode()}

    def get(self, key):
        return self.values.get(key)

    def delete(self, key):
        self.values.pop(key, None)


def code(secret, steps_ahead=0):
    return pyotp.TOTP(secret).at(time.time() + steps_ahead * STEP_SECONDS)


def sign_in(app, one_time_code):
    return app.test_client().post('/api/auth/login',
                                  json={'email': EMAIL, 'password': PASSWORD, 'totp_code': one_time_code})


def test_a_code_signs_in_once(app, secret):
    used = code(secret)

    assert sign_in(app, used).status_code == SIGNED_IN
    assert sign_in(app, used).status_code == REFUSED


def test_an_older_code_is_refused_after_a_newer_one(app, secret):
    assert sign_in(app, code(secret, steps_ahead=1)).status_code == SIGNED_IN  # a phone clock running fast
    assert sign_in(app, code(secret)).status_code == REFUSED


def test_the_next_code_still_signs_in(app, secret):
    assert sign_in(app, code(secret)).status_code == SIGNED_IN
    assert sign_in(app, code(secret, steps_ahead=1)).status_code == SIGNED_IN


@pytest.mark.parametrize('method, path, body, refused', [
    ('PUT', '/api/auth/password', {'current_password': PASSWORD, 'new_password': NEW_PASSWORD}, REFUSED),
    ('POST', '/api/auth/2fa/disable', {'password': PASSWORD}, REFUSED),
    ('PUT', '/api/auth/me', {'email': 'renamed@example.com', 'current_password': PASSWORD}, REFUSED),
    ('DELETE', '/api/auth/account', {'password': PASSWORD}, DELETION_REFUSED),
], ids=['password change', 'disabling 2FA', 'sensitive profile change', 'account deletion'])
def test_a_code_used_to_sign_in_confirms_nothing_else(app, user, secret, auth_headers, method, path, body, refused):
    used = code(secret)
    assert sign_in(app, used).status_code == SIGNED_IN

    response = app.test_client().open(path, method=method, headers=auth_headers(user.id),
                                      json={**body, 'totp_code': used})

    assert response.status_code == refused, response.get_json()


@pytest.mark.parametrize('staged_in', ['database', 'cache'])
def test_the_code_that_enables_2fa_cannot_sign_in(app, user, auth_headers, monkeypatch, staged_in):
    staged = pyotp.random_base32()
    if staged_in == 'database':
        _set_totp_secret(user, staged)
        db.session.commit()
    else:
        monkeypatch.setattr(auth, 'redis_client', StagedSecretCache(user.id, staged))
    used = code(staged)

    enabled = app.test_client().post('/api/auth/2fa/verify', headers=auth_headers(user.id), json={'code': used})
    monkeypatch.setattr(auth, 'redis_client', None)

    assert enabled.status_code == ENABLED, enabled.get_json()
    assert sign_in(app, used).status_code == REFUSED


def test_two_sign_ins_with_one_code_at_the_same_moment_let_one_in(app, secret, monkeypatch):
    used = code(secret)
    both_matched = threading.Barrier(2, timeout=BARRIER_TIMEOUT_SECONDS)
    matching_step = auth._matching_totp_step

    def matched_together(*arguments):
        step = matching_step(*arguments)
        both_matched.wait()
        return step
    monkeypatch.setattr(auth, '_matching_totp_step', matched_together)
    db.session.remove()
    with ThreadPoolExecutor(max_workers=2) as pool:
        statuses = sorted(pool.map(lambda _: sign_in(app, used).status_code, range(2)))
    db.session.remove()

    assert statuses == [SIGNED_IN, REFUSED]


def test_the_upgrade_adds_the_step_and_the_downgrade_removes_it():
    spec = importlib.util.spec_from_file_location('remember_two_factor_step', MIGRATION_FILE)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    engine = create_engine('sqlite://')
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)'))
        connection.execute(text("INSERT INTO users VALUES (1, 'owner@example.invalid')"))
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
            upgraded = {column['name'] for column in inspect(connection).get_columns('users')}
            migration.downgrade()
        downgraded = {column['name'] for column in inspect(connection).get_columns('users')}
        emails = connection.execute(text('SELECT email FROM users')).scalars().all()
    engine.dispose()

    assert upgraded == {'id', 'email', 'two_factor_last_step'}
    assert downgraded == {'id', 'email'}
    assert emails == ['owner@example.invalid']
