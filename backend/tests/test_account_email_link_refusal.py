"""An account e-mail verification link that no longer verifies answers 403, never 401.

Anyone may open the link, signed in or not. The web client reads every 401 as an expired
session: for someone signed in it refreshes, retries, and then clears their sign-in, so an
old or already-used link used to sign them out.
"""
from datetime import datetime, timedelta, timezone

from app import db
from app.models import User

VERIFY_URL = '/api/auth/email/verify'
ACCOUNT_URL = '/api/auth/me'
REFUSED = 403
ACCEPTED = 200
SESSION_SOUND = 200
TOKEN_NEVER_ISSUED = 'never-issued-by-the-server'
EXPIRED_FOR = timedelta(hours=1)
LINK_REFUSED = {'error': 'Invalid or expired verification token'}


def _issue_link_token(user_id):
    account = db.session.get(User, user_id)
    account.email_verified = False
    return account.generate_verification_token()


def _expire_link(user_id):
    account = db.session.get(User, user_id)
    account.email_verification_expires = datetime.now(timezone.utc) - EXPIRED_FOR
    db.session.commit()


def _account_is_verified(user_id):
    db.session.expire_all()
    return bool(db.session.get(User, user_id).email_verified)


def _open_link(app, token, headers=None):
    return app.test_client().post(VERIFY_URL, headers=headers, json={'token': token})


def _assert_refused(response):
    assert response.status_code == REFUSED, response.get_json()
    assert response.get_json() == LINK_REFUSED


def _assert_refused_with_the_session_intact(app, headers, response):
    _assert_refused(response)
    assert app.test_client().get(ACCOUNT_URL, headers=headers).status_code == SESSION_SOUND


def test_a_link_the_server_never_issued_answers_403_and_keeps_the_session(app, user, auth_headers):
    _issue_link_token(user.id)
    headers = auth_headers(user.id)

    response = _open_link(app, TOKEN_NEVER_ISSUED, headers)

    _assert_refused_with_the_session_intact(app, headers, response)
    assert not _account_is_verified(user.id)


def test_an_expired_link_answers_403_and_keeps_the_session(app, user, auth_headers):
    token = _issue_link_token(user.id)
    _expire_link(user.id)
    headers = auth_headers(user.id)

    response = _open_link(app, token, headers)

    _assert_refused_with_the_session_intact(app, headers, response)
    assert not _account_is_verified(user.id)


def test_a_link_opened_a_second_time_answers_403_and_the_account_stays_verified(app, user, auth_headers):
    token = _issue_link_token(user.id)
    headers = auth_headers(user.id)
    assert _open_link(app, token, headers).status_code == ACCEPTED

    response = _open_link(app, token, headers)

    _assert_refused_with_the_session_intact(app, headers, response)
    assert _account_is_verified(user.id)


def test_a_signed_out_visitor_with_a_link_the_server_never_issued_gets_403(app, user):
    _issue_link_token(user.id)

    response = _open_link(app, TOKEN_NEVER_ISSUED)

    _assert_refused(response)
    assert not _account_is_verified(user.id)
