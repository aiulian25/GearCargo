"""Finding acf_230a1e16: a disabled account's calendar feed stops answering, and no lasting link comes back with it.

Before, the public feed checked the token, the account's existence and its feed secret but not whether the account
was active, so a disabled account's 90-day feed URL kept serving reminder titles, descriptions, due dates and
vehicle names. Deactivating or reactivating an account now also ends its feed links and widget API key, as it ends
its sessions, so restoring the account restores none of them.
"""
import pytest

from app import db
from app.models import User
from tests.test_2fa_disable import PASSWORD

FEED_TOKEN_URL = '/api/calendar/feed-token'
API_KEY_URL = '/api/widget/api-key'
HOMEPAGE_URL = '/api/widget/v1/homepage'
ADMIN_USERS_URL = '/api/admin/users'
KEY_HEADER = 'X-API-Key'
ANSWERED = 200
NOT_FOUND = 404
REVOKED = 401


@pytest.fixture()
def administrator(user):
    admin = User(username='administrator', email='administrator@example.invalid', is_active=True, is_admin=True)
    admin.set_password('Administrator-Pass-2026!')
    db.session.add(admin)
    db.session.commit()
    return admin


def feed_link(client, headers):
    return client.post(FEED_TOKEN_URL, headers=headers).get_json()['token']


def feed(client, token):
    return client.get(f'/api/calendar/feed/{token}')


def set_active(client, admin_headers, user_id, active):
    answer = client.put(f'{ADMIN_USERS_URL}/{user_id}', headers=admin_headers, json={'is_active': active})
    assert answer.status_code == ANSWERED, answer.get_json()


def test_a_disabled_accounts_feed_answers_as_a_missing_one(client, user, auth_headers):
    token = feed_link(client, auth_headers(user.id))
    assert feed(client, token).status_code == ANSWERED

    user.is_active = False
    db.session.commit()

    assert feed(client, token).status_code == NOT_FOUND


def test_a_reactivated_account_gets_no_old_feed_link_or_widget_key_back(client, user, administrator, auth_headers):
    headers = auth_headers(user.id)
    token = feed_link(client, headers)
    key = client.post(API_KEY_URL, headers=headers, json={'password': PASSWORD}).get_json()['raw_key']
    admin_headers = auth_headers(administrator.id, is_admin=True)

    set_active(client, admin_headers, user.id, False)
    set_active(client, admin_headers, user.id, True)

    assert feed(client, token).status_code == REVOKED
    assert client.get(HOMEPAGE_URL, headers={KEY_HEADER: key}).status_code == REVOKED


def test_a_reactivated_account_can_issue_a_new_feed_link(client, user, administrator, auth_headers):
    admin_headers = auth_headers(administrator.id, is_admin=True)
    set_active(client, admin_headers, user.id, False)
    set_active(client, admin_headers, user.id, True)

    token = feed_link(client, auth_headers(user.id))

    assert feed(client, token).status_code == ANSWERED
