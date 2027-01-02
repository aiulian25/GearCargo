"""FIX-101: a saved one-word name is shown, in lists and mail, instead of the username."""
import pytest

from app import db
from app.models import User
from tests.test_access_change_ends_sessions import administrator  # noqa: F401  (fixture)
from tests.test_email_html_escaping import _capture_send_email

ADMIN_USERS_URL = '/api/admin/users'


@pytest.mark.parametrize('first, last, shown', [
    ('Ada', None, 'Ada'), ('Ada', 'Lovelace', 'Ada Lovelace'), (None, 'Lovelace', 'Lovelace'),
    (None, None, 'countess'), ('  ', '', 'countess'), ('Ada', 'King Lovelace', 'Ada King Lovelace'),
])
def test_the_display_name_joins_the_saved_parts(first, last, shown):
    assert User(username='countess', first_name=first, last_name=last).display_name == shown


@pytest.mark.parametrize('given, shown', [('Ada', 'Ada'), ('Ada Lovelace', 'Ada Lovelace'), ('', 'countess7')])
def test_an_administrator_created_name_is_listed_after_reload(client, administrator, auth_headers,  # noqa: F811
                                                             given, shown):
    headers = auth_headers(administrator.id, is_admin=True)
    created = client.post(ADMIN_USERS_URL, headers=headers, json={
        'email': 'countess7@example.invalid', 'username': 'countess7',
        'password': 'Countess-Pass-2026-Long!', 'display_name': given})
    assert created.status_code == 201, created.get_json()
    assert created.get_json()['user']['display_name'] == shown
    user_id = created.get_json()['user']['id']

    db.session.expire_all()
    listed = client.get(ADMIN_USERS_URL, headers=headers).get_json()['users']
    row = next(row for row in listed if row['id'] == user_id)
    assert (row['display_name'], row['name'], row['username']) == (shown, shown, 'countess7')


def test_mail_greets_a_one_word_name(app, client, user, auth_headers, monkeypatch):
    captured = _capture_send_email(monkeypatch)
    app.config['MAIL_ENABLED'] = True
    stored = db.session.get(User, user.id)
    stored.first_name, stored.last_name = 'Ada', None
    db.session.commit()

    answer = client.post('/api/auth/notification-email', json={'email': 'ada@example.com', 'consent': True},
                         headers=auth_headers(user.id))

    assert answer.status_code == 200, answer.get_json()
    assert 'Hi Ada,' in captured['html']
