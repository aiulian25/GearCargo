"""Audit N-05: password reset jobs that run at the same moment send one link, and that link works.

The job read the account, judged the cooldown from what it had read, then stored a new token and
mailed it. Jobs that had all read the account before any stored its token all passed the cooldown:
each mailed a link, and each new token replaced the one before, so only the last link worked.
"""
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import event

from app import db
from app.models import User
from app.models.user import PASSWORD_RESET_TTL_HOURS
from app.routes import auth
from app.services import task_queue
from app.services.email_service import PasswordResetEmailService
from tests.test_lockout_fallback_concurrency import WAIT_TIMEOUT_SECONDS, _in_parallel

RESET_URL = '/api/auth/password-reset/request'
EMAIL = 'test@example.com'  # the `user` fixture
TOKEN_LIFETIME = timedelta(hours=PASSWORD_RESET_TTL_HOURS)
WITHIN_THE_COOLDOWN = auth.PASSWORD_RESET_COOLDOWN - timedelta(minutes=1)
PAST_THE_COOLDOWN = auth.PASSWORD_RESET_COOLDOWN + timedelta(minutes=1)
THREAD_BACKEND_WORKERS = 2  # the thread backend runs two tasks at a time
MORE_WORKERS_THAN_THE_THREAD_BACKEND = 5
ACCEPTED = 200


@pytest.fixture()
def mail_app(app, user):
    app.config['MAIL_ENABLED'] = True
    return app


@pytest.fixture()
def links_sent(monkeypatch):
    """The reset tokens mailed, in the order they went out. Nothing reaches a mail server."""
    tokens = []
    monkeypatch.setattr(PasswordResetEmailService, 'send_password_reset_email',
                        staticmethod(lambda account, token: tokens.append(token) or True))
    return tokens


def _send_a_link(sent_ago):
    """Store a reset token as if its link had been mailed `sent_ago` earlier; returns the token."""
    account = User.query.filter_by(email=EMAIL).one()
    token = account.generate_reset_token()
    account.password_reset_expires = datetime.now(timezone.utc) + TOKEN_LIFETIME - sent_ago
    db.session.commit()
    return token


def _opens_the_account(token):
    db.session.expire_all()
    account = User.verify_reset_token(token)
    return account is not None and account.email == EMAIL


@contextmanager
def _each_job_held_after_reading_the_account(job_count):
    """Hold each job once it has read the account, and with it the cooldown, until all have read
    it, so none has stored a token when another reads."""
    all_read = threading.Barrier(job_count, timeout=WAIT_TIMEOUT_SECONDS)
    held = threading.local()
    held.already = True  # this thread starts the jobs; only they are held

    def hold_at_the_first_read(account, context):
        if getattr(held, 'already', False):
            return
        held.already = True
        all_read.wait()

    event.listen(User, 'load', hold_at_the_first_read)
    try:
        yield
    finally:
        event.remove(User, 'load', hold_at_the_first_read)


def _reset_jobs_at_the_same_moment(app, job_count):
    def reset_job():
        with app.app_context():
            auth.send_password_reset(EMAIL)

    with _each_job_held_after_reading_the_account(job_count):
        _in_parallel([reset_job] * job_count)


@pytest.mark.parametrize('job_count', [THREAD_BACKEND_WORKERS, MORE_WORKERS_THAN_THE_THREAD_BACKEND])
def test_jobs_at_the_same_moment_send_one_link_and_it_works(mail_app, links_sent, job_count):
    _reset_jobs_at_the_same_moment(mail_app, job_count)

    assert len(links_sent) == 1
    assert _opens_the_account(links_sent[0])


def test_jobs_at_the_same_moment_replace_a_link_older_than_the_cooldown_once(mail_app, links_sent):
    earlier_link = _send_a_link(sent_ago=PAST_THE_COOLDOWN)

    _reset_jobs_at_the_same_moment(mail_app, THREAD_BACKEND_WORKERS)

    assert len(links_sent) == 1
    assert _opens_the_account(links_sent[0])
    assert not _opens_the_account(earlier_link)


def test_jobs_at_the_same_moment_within_the_cooldown_keep_the_link_already_sent(mail_app, links_sent):
    earlier_link = _send_a_link(sent_ago=WITHIN_THE_COOLDOWN)

    _reset_jobs_at_the_same_moment(mail_app, THREAD_BACKEND_WORKERS)

    assert links_sent == []
    assert _opens_the_account(earlier_link)


def test_requests_at_the_same_moment_send_one_link_through_the_thread_backend(
        mail_app, client, links_sent, monkeypatch):
    workers = ThreadPoolExecutor(max_workers=THREAD_BACKEND_WORKERS)
    monkeypatch.setattr(task_queue, '_executor', workers)
    db.session.remove()

    with _each_job_held_after_reading_the_account(THREAD_BACKEND_WORKERS):
        responses = [client.post(RESET_URL, json={'email': EMAIL}) for _ in range(THREAD_BACKEND_WORKERS)]
        workers.shutdown(wait=True)

    assert [response.status_code for response in responses] == [ACCEPTED] * THREAD_BACKEND_WORKERS
    assert len(links_sent) == 1
    assert _opens_the_account(links_sent[0])


def test_a_job_refused_by_the_cooldown_ends_its_transaction(mail_app, links_sent):
    # An RQ worker keeps one session for all its jobs: left open, the refused write would hold the account's row.
    _send_a_link(sent_ago=WITHIN_THE_COOLDOWN)

    auth.send_password_reset(EMAIL)

    assert links_sent == []
    assert not db.session().in_transaction()


def test_a_link_sent_lasts_a_token_lifetime(mail_app, links_sent):
    earliest_expiry = datetime.now(timezone.utc) + TOKEN_LIFETIME

    auth.send_password_reset(EMAIL)

    latest_expiry = datetime.now(timezone.utc) + TOKEN_LIFETIME
    db.session.expire_all()
    stored_expiry = User.query.filter_by(email=EMAIL).one().password_reset_expires.replace(tzinfo=timezone.utc)
    assert len(links_sent) == 1
    assert earliest_expiry <= stored_expiry <= latest_expiry
