"""FIX-137: saving a notification address and sending its verification email are reported apart."""
import pytest

from app import db
from app.services import email_service

ADDRESS = 'alerts@example.invalid'
NOT_SENT = 'settings.notifEmailNotSent'


@pytest.fixture
def mail(app, monkeypatch):
    """The mail service's answer for each message, and the messages it was handed."""
    state = {'accepts': True, 'handed': []}

    def send_email(*args, **kwargs):
        state['handed'].append(kwargs.get('to'))
        return state['accepts']
    monkeypatch.setattr(email_service.EmailService, 'send_email', staticmethod(send_email))
    app.config['MAIL_ENABLED'] = True
    return state


def add_address(client, auth_headers, user):
    return client.post('/api/auth/notification-email', headers=auth_headers(user.id), json={'email': ADDRESS, 'consent': True})


def pending_address(client, auth_headers, user):
    settings = client.get('/api/auth/email/settings', headers=auth_headers(user.id)).get_json()
    return settings['notification_email'], settings['notification_email_verified']


def test_a_sent_verification_is_reported_as_sent(client, user, auth_headers, mail):
    answer = add_address(client, auth_headers, user)

    assert answer.status_code == 200
    assert answer.get_json()['verification_sent'] is True
    assert mail['handed'] == [ADDRESS]
    assert pending_address(client, auth_headers, user) == (ADDRESS, False)


def test_an_unsent_verification_keeps_the_address_and_says_it_was_not_sent(client, user, auth_headers, mail):
    mail['accepts'] = False

    answer = add_address(client, auth_headers, user)

    body = answer.get_json()
    assert answer.status_code == 200
    assert body['verification_sent'] is False and body['message_key'] == NOT_SENT
    assert 'sent' not in body['message'].split('.')[0]
    assert pending_address(client, auth_headers, user) == (ADDRESS, False)


def test_a_resend_the_mail_service_refused_fails_and_a_retry_succeeds(client, user, auth_headers, mail):
    mail['accepts'] = False
    add_address(client, auth_headers, user)

    refused = client.post('/api/auth/notification-email/resend', headers=auth_headers(user.id))
    assert refused.status_code == 502
    assert refused.get_json() == {'error': 'The verification email could not be sent. Try again later.',
                                  'message_key': NOT_SENT, 'verification_sent': False}
    assert pending_address(client, auth_headers, user) == (ADDRESS, False)

    mail['accepts'] = True
    retried = client.post('/api/auth/notification-email/resend', headers=auth_headers(user.id))
    assert retried.status_code == 200 and retried.get_json()['verification_sent'] is True
    assert mail['handed'] == [ADDRESS, ADDRESS, ADDRESS]
    assert pending_address(client, auth_headers, user) == (ADDRESS, False)
