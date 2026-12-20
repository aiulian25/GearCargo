"""Finding acf_74af4ed5: deactivating an account or changing its administrator role ends its sessions.

Before, the change only paused them: each request checks the account's current flags, so a stolen or forgotten
session worked again, administrator rights included, as soon as the account or the role was restored.
"""
import pytest

from app import db
from app.models import User

ADMIN_USERS_URL = '/api/admin/users'
OWN_PROFILE_URL = '/api/auth/me'
ANSWERED = 200
SIGNED_OUT = 401


@pytest.fixture()
def administrator(user):
    admin = User(username='administrator', email='administrator@example.invalid', is_active=True, is_admin=True)
    admin.set_password('Administrator-Pass-2026!')
    db.session.add(admin)
    db.session.commit()
    return admin


def update(client, headers, user_id, **changes):
    return client.put(f'{ADMIN_USERS_URL}/{user_id}', headers=headers, json=changes)


def test_a_reactivated_account_comes_back_without_its_old_sessions(client, user, administrator, auth_headers):
    old_session = auth_headers(user.id)
    admin_session = auth_headers(administrator.id, is_admin=True)

    assert update(client, admin_session, user.id, is_active=False).status_code == ANSWERED
    assert update(client, admin_session, user.id, is_active=True).status_code == ANSWERED

    assert client.get(OWN_PROFILE_URL, headers=old_session).status_code == SIGNED_OUT


def test_a_restored_administrator_role_does_not_revive_old_sessions(client, user, administrator, auth_headers):
    user.is_admin = True
    db.session.commit()
    old_session = auth_headers(user.id, is_admin=True)
    admin_session = auth_headers(administrator.id, is_admin=True)

    assert update(client, admin_session, user.id, is_admin=False).status_code == ANSWERED
    assert update(client, admin_session, user.id, is_admin=True).status_code == ANSWERED

    assert client.get(ADMIN_USERS_URL, headers=old_session).status_code == SIGNED_OUT


def test_other_changes_keep_the_sessions(client, user, administrator, auth_headers):
    session = auth_headers(user.id)
    admin_session = auth_headers(administrator.id, is_admin=True)

    assert update(client, admin_session, user.id, vehicle_limit=3).status_code == ANSWERED

    assert client.get(OWN_PROFILE_URL, headers=session).status_code == ANSWERED


def test_the_administrator_who_made_the_change_stays_signed_in(client, user, administrator, auth_headers):
    admin_session = auth_headers(administrator.id, is_admin=True)

    update(client, admin_session, user.id, is_active=False)

    assert client.get(ADMIN_USERS_URL, headers=admin_session).status_code == ANSWERED
