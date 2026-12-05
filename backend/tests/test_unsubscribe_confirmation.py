"""The unsubscribe link asks first; notifications go off on POST (audit L-10).

Before, opening the link switched e-mail notifications off, so a mail scanner that follows links
unsubscribed people, while the RFC 8058 one-click POST that every e-mail announces
(List-Unsubscribe-Post) answered 405.
"""
import pytest

from app import db
from app.models import User
from app.models.email_consent_log import EmailConsentLog

UNSUBSCRIBE_PATH = '/api/auth/unsubscribe'
ONE_CLICK_BODY = {'List-Unsubscribe': 'One-Click'}  # what a mail client posts (RFC 8058)
UNSUBSCRIBE_ACTION = 'unsubscribe'


@pytest.fixture()
def subscriber(app):
    with app.app_context():
        user = User(username='letters', email='letters@example.com', is_active=True,
                    notifications_enabled=True, notification_email_verified=True)
        user.set_password('StrongPass123!')
        db.session.add(user)
        db.session.flush()
        token = user.generate_unsubscribe_token()
        db.session.commit()
        return user.id, token


@pytest.fixture()
def browser_proof_required(app, monkeypatch):
    # A mail provider's POST carries no cookie, origin or CSRF header.
    monkeypatch.setitem(app.config, 'WTF_CSRF_ENABLED', True)


def notifications_enabled(app, user_id):
    with app.app_context():
        return db.session.get(User, user_id).notifications_enabled


@pytest.mark.parametrize('method', ['get', 'head'])
def test_opening_the_link_only_asks(app, client, subscriber, method):
    user_id, token = subscriber

    response = getattr(client, method)(UNSUBSCRIBE_PATH, query_string={'token': token})

    assert response.status_code == 200
    assert notifications_enabled(app, user_id) is True
    if method == 'get':
        assert '<form method="post">' in response.get_data(as_text=True)


def test_the_one_click_post_of_a_mail_client_unsubscribes(app, client, subscriber, browser_proof_required):
    user_id, token = subscriber

    response = client.post(UNSUBSCRIBE_PATH, query_string={'token': token}, data=ONE_CLICK_BODY)

    assert response.status_code == 200
    assert notifications_enabled(app, user_id) is False
    with app.app_context():
        assert EmailConsentLog.query.filter_by(user_id=user_id, action=UNSUBSCRIBE_ACTION).count() == 1


def test_the_button_on_the_page_unsubscribes(app, client, subscriber, browser_proof_required):
    user_id, token = subscriber

    # The page's form posts to the page's own address.
    response = client.post(UNSUBSCRIBE_PATH, query_string={'token': token})

    assert response.status_code == 200 and 'Unsubscribed' in response.get_data(as_text=True)
    assert notifications_enabled(app, user_id) is False


def test_a_post_without_a_token_changes_nobody(app, client, subscriber, browser_proof_required):
    user_id, _ = subscriber

    response = client.post(UNSUBSCRIBE_PATH, data=ONE_CLICK_BODY)

    assert response.status_code in (400, 403)
    assert notifications_enabled(app, user_id) is True
