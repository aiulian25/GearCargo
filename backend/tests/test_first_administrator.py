"""The first account of an instance becomes its only administrator, also when several arrive at once (audit H-1).

Before, every registration that started before the first one had committed saw no administrator and no
account, and became an administrator as well: four simultaneous registrations made four administrators.
"""
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app import init_default_admin
from app.models import User
from app.routes import auth

PASSWORD = 'Unbreached-Passphrase-4821'
SIMULTANEOUS_REGISTRATIONS = 4
# About what bcrypt takes in production; the tests otherwise hash too fast to leave a window open.
HASHING_SECONDS = 0.3
BARRIER_TIMEOUT_SECONDS = 10
CREATED = 201
SIGNUP_CLOSED = 403
CONFIGURED_ADMINISTRATOR = 'configured@example.invalid'


@pytest.fixture()
def production_like_hashing(monkeypatch):
    hash_password = User.set_password

    def hash_slowly(user, password):
        hash_password(user, password)
        time.sleep(HASHING_SECONDS)

    monkeypatch.setattr(User, 'set_password', hash_slowly)
    monkeypatch.setattr(auth, 'check_password_breach', lambda password: 0)  # keeps the tests offline


def register(app, index):
    return app.test_client().post('/api/auth/register', json={
        'email': f'owner{index}@example.invalid', 'username': f'owner{index}', 'password': PASSWORD})


def accounts(app):
    with app.app_context():
        return [(user.email, user.is_admin) for user in User.query.order_by(User.id)]


def test_simultaneous_first_registrations_make_one_administrator(app, production_like_hashing):
    barrier = Barrier(SIMULTANEOUS_REGISTRATIONS)

    def register_together(index):
        barrier.wait(timeout=BARRIER_TIMEOUT_SECONDS)
        response = register(app, index)
        return response.status_code, response.get_json()

    with ThreadPoolExecutor(max_workers=SIMULTANEOUS_REGISTRATIONS) as pool:
        outcomes = list(pool.map(register_together, range(SIMULTANEOUS_REGISTRATIONS)))
    late = register(app, SIMULTANEOUS_REGISTRATIONS)

    assert sorted(status for status, _ in outcomes) == [CREATED] + [SIGNUP_CLOSED] * (SIMULTANEOUS_REGISTRATIONS - 1), outcomes
    created = next(body['user'] for status, body in outcomes if status == CREATED)
    assert accounts(app) == [(created['email'], True)]
    # Losing the race is answered exactly like registering after the first administrator exists.
    assert late.status_code == SIGNUP_CLOSED
    assert all(body == late.get_json() for status, body in outcomes if status == SIGNUP_CLOSED)


def test_configured_administrator_and_a_simultaneous_registration_make_one_administrator(
        app, production_like_hashing, monkeypatch):
    monkeypatch.setenv('ADMIN_EMAIL', CONFIGURED_ADMINISTRATOR)
    monkeypatch.setenv('ADMIN_PASSWORD', PASSWORD)
    barrier = Barrier(2)

    def create_configured_administrator():
        barrier.wait(timeout=BARRIER_TIMEOUT_SECONDS)
        with app.app_context():
            init_default_admin(app)

    def register_meanwhile():
        barrier.wait(timeout=BARRIER_TIMEOUT_SECONDS)
        return register(app, 0).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        configured = pool.submit(create_configured_administrator)
        registration = pool.submit(register_meanwhile)
        configured.result()
        status = registration.result()

    # The configured administrator decides at once and hashes inside the lock; the registration hashes
    # first, so it reaches the decision after the administrator exists.
    assert accounts(app) == [(CONFIGURED_ADMINISTRATOR, True)]
    assert status == SIGNUP_CLOSED
