"""Changing the password signs out every other session and keeps this one (audit M-3).

The password change stored the new hash and answered: whoever held another session - a stolen one, the reason
the owner changed the password - stayed signed in for up to the 30-day refresh lifetime.
"""
import pytest

from app import db
from app.routes import auth

PASSWORD = 'StrongPass123!'  # the `user` fixture
NEW_PASSWORD = 'NewStrongerPass123!'
WRONG_PASSWORD = 'WrongPass123!'
OTHER_DEVICES = 2
CHANGED = 200
SIGNED_IN = 200
SIGNED_OUT = 401
REFUSED = 403  # never 401: the web client signs out on any 401


@pytest.fixture(autouse=True)
def no_breach_lookup(monkeypatch):
    monkeypatch.setattr(auth, 'check_password_breach', lambda password: 0)


def sign_in(app, user):
    with app.test_request_context():
        return auth.generate_tokens(user)


def me(app, access):
    return app.test_client().get('/api/auth/me', headers={'Authorization': f'Bearer {access}'})


def refresh(app, refresh_token):
    return app.test_client().post('/api/auth/refresh', json={'refresh_token': refresh_token})


def change_password(app, access, current=PASSWORD):
    return app.test_client().put('/api/auth/password', headers={'Authorization': f'Bearer {access}'},
                                 json={'current_password': current, 'new_password': NEW_PASSWORD,
                                       'confirm_password': NEW_PASSWORD})


def test_changing_the_password_signs_out_every_other_session(app, user):
    this_device, _ = sign_in(app, user)
    other_devices = [sign_in(app, user) for _ in range(OTHER_DEVICES)]

    assert change_password(app, this_device).status_code == CHANGED

    assert me(app, this_device).status_code == SIGNED_IN
    for access, refresh_token in other_devices:
        assert me(app, access).status_code == SIGNED_OUT
        assert refresh(app, refresh_token).status_code == SIGNED_OUT
    db.session.refresh(user)
    assert user.check_password(NEW_PASSWORD) and not user.check_password(PASSWORD)


def test_a_refused_password_change_signs_out_nobody(app, user):
    this_device, _ = sign_in(app, user)
    other_device, _ = sign_in(app, user)

    assert change_password(app, this_device, current=WRONG_PASSWORD).status_code == REFUSED

    assert me(app, other_device).status_code == SIGNED_IN
