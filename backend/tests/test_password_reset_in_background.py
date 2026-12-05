"""A password-reset request does the same work for every address; the e-mail goes out in the background (audit L-16).

Before, the request looked the account up and, when it existed, issued the token and sent the e-mail
before answering, so with mail enabled the answer time told which addresses have an account.
"""
import pytest

from app import db
from app.models import User
from app.routes import auth as auth_routes
from app.services import task_queue
from app.services.email_service import PasswordResetEmailService

RESET_URL = '/api/auth/password-reset/request'
ACCOUNT = 'owner@example.com'
UNKNOWN = 'nobody@example.com'


@pytest.fixture()
def mail_app(app):
    app.config['MAIL_ENABLED'] = True
    with app.app_context():
        user = User(username='owner', email=ACCOUNT, is_active=True, email_verified=True)
        user.set_password('StrongPass123!')
        db.session.add(user)
        db.session.commit()
    return app


@pytest.fixture()
def sent(monkeypatch):
    deliveries = []
    monkeypatch.setattr(PasswordResetEmailService, 'send_password_reset_email',
                        staticmethod(lambda user, token: deliveries.append(user.email) or True))
    return deliveries


@pytest.fixture()
def queued(monkeypatch):
    jobs = []
    monkeypatch.setattr(task_queue, 'enqueue_task',
                        lambda function, *args, description=None: jobs.append((function, args)))
    return jobs


def test_the_request_does_the_same_for_every_address(mail_app, client, sent, queued):
    known = client.post(RESET_URL, json={'email': ACCOUNT})
    unknown = client.post(RESET_URL, json={'email': UNKNOWN})

    assert known.status_code == unknown.status_code == 200
    assert known.get_json() == unknown.get_json()
    assert sent == []
    assert queued == [(auth_routes.send_password_reset, (ACCOUNT,)), (auth_routes.send_password_reset, (UNKNOWN,))]


def test_the_background_job_mails_only_an_account(mail_app, client, sent, queued):
    client.post(RESET_URL, json={'email': ACCOUNT})
    client.post(RESET_URL, json={'email': UNKNOWN})

    with mail_app.app_context():
        for function, args in queued:
            function(*args)
        assert User.query.filter_by(email=ACCOUNT).one().password_reset_token

    assert sent == [ACCOUNT]


def test_an_unavailable_queue_sends_nothing_inside_the_request(mail_app, client, sent, monkeypatch):
    # Sending inside the request would make the answer slower for an account than for an unknown address.
    def unavailable(*args, **kwargs):
        raise task_queue.QueueUnavailable('Background task queue is full')
    monkeypatch.setattr(task_queue, 'enqueue_task', unavailable)

    known = client.post(RESET_URL, json={'email': ACCOUNT})
    unknown = client.post(RESET_URL, json={'email': UNKNOWN})

    assert known.status_code == unknown.status_code == 200
    assert known.get_json() == unknown.get_json()
    assert sent == []
    with mail_app.app_context():
        assert not User.query.filter_by(email=ACCOUNT).one().password_reset_token
