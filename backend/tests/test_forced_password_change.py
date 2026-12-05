"""An account with a temporary password may only change it, read its profile and sign out (audit L-5).

Administrators create accounts with a temporary password and the configured administrator starts with one;
both carry must_change_password. Before, only the web client sent such an account to the change page: the API
answered 200 and 201 to everything else.
"""
import pytest

from app import db
from app.models import User, Vehicle
from app.routes import auth

NEW_PASSWORD = 'Unbreached-Passphrase-4821'
CURRENT_PASSWORD = 'StrongPass123!'
REFUSED = 403
REFUSED_CODE = 'PASSWORD_CHANGE_REQUIRED'


@pytest.fixture()
def temporary_password(app, user, monkeypatch):
    monkeypatch.setattr(auth, 'check_password_breach', lambda password: 0)  # keeps the tests offline
    with app.app_context():
        db.session.get(User, user.id).must_change_password = True
        db.session.commit()


def owned_vehicles(app, user):
    with app.app_context():
        return Vehicle.query.filter_by(user_id=user.id).count()


@pytest.mark.parametrize('method, path, body', [
    ('get', '/api/vehicles', None),
    ('post', '/api/vehicles', {'name': 'Probe car'}),
    ('put', '/api/auth/me', {'language': 'ro'}),
    ('get', '/api/attachments/1/view', None),
], ids=['read-vehicles', 'create-a-vehicle', 'edit-the-profile', 'view-a-file'])
def test_everything_else_is_refused_until_the_password_is_changed(app, client, user, auth_headers, temporary_password,
                                                                  method, path, body):
    response = getattr(client, method)(path, headers=auth_headers(user.id), json=body)

    assert response.status_code == REFUSED, response.get_json()
    assert response.get_json()['code'] == REFUSED_CODE
    assert owned_vehicles(app, user) == 0


def test_the_profile_and_the_sign_in_identity_stay_readable(client, user, auth_headers, temporary_password):
    headers = auth_headers(user.id)

    profile = client.get('/api/auth/me', headers=headers)

    assert profile.status_code == 200
    assert profile.get_json()['must_change_password'] is True
    assert client.get('/api/auth/offline-identity', headers=headers).status_code == 200


def test_changing_the_password_lifts_the_restriction(app, client, user, auth_headers, temporary_password):
    headers = auth_headers(user.id)

    assert client.post('/api/auth/password/validate', headers=headers, json={'password': NEW_PASSWORD}).status_code == 200
    changed = client.put('/api/auth/password', headers=headers, json={
        'current_password': CURRENT_PASSWORD, 'new_password': NEW_PASSWORD, 'confirm_password': NEW_PASSWORD})

    assert changed.status_code == 200, changed.get_json()
    assert client.get('/api/auth/me', headers=headers).get_json()['must_change_password'] is False
    assert client.post('/api/vehicles', headers=headers, json={'name': 'First car'}).status_code == 201


def test_signing_out_is_allowed(client, user, auth_headers, temporary_password):
    assert client.post('/api/auth/logout', headers=auth_headers(user.id)).status_code == 200


def test_an_account_without_a_temporary_password_is_not_affected(client, user, auth_headers):
    assert client.get('/api/vehicles', headers=auth_headers(user.id)).status_code == 200
