"""A notification-e-mail verification link that no longer verifies answers 403, never 401.

The Settings page opens the e-mailed link by itself, with the session of whoever clicked it.
That session is sound, and the web client reads every 401 as an expired session: it refreshes,
retries, and then signs the person out. An old, replaced or already-used link used to do that.
"""
from datetime import datetime, timedelta, timezone

from app import db
from app.models import User

VERIFY_URL = '/api/auth/notification-email/verify'
ACCOUNT_URL = '/api/auth/me'
REFUSED = 403
ACCEPTED = 200
SESSION_SOUND = 200
NOTIFICATION_ADDRESS = 'alerts@example.com'
TOKEN_NEVER_ISSUED = 'never-issued-by-the-server'
LINK_LIFETIME_HOURS = 72
EXPIRED_FOR = timedelta(hours=1)
LINK_INVALID = {'error': 'Invalid verification token'}
LINK_EXPIRED = {'error': 'Verification token has expired. Please request a new one.'}


def _issue_link_token(user_id):
    account = db.session.get(User, user_id)
    account.set_notification_email_encrypted(NOTIFICATION_ADDRESS)
    account.notification_email_verified = False
    token = account.generate_notification_email_token(expires_hours=LINK_LIFETIME_HOURS)
    db.session.commit()
    return token


def _expire_link(user_id):
    account = db.session.get(User, user_id)
    account.notification_email_token_exp = datetime.now(timezone.utc) - EXPIRED_FOR
    db.session.commit()


def _address_is_verified(user_id):
    db.session.expire_all()
    return bool(db.session.get(User, user_id).notification_email_verified)


def _open_link(app, headers, token):
    return app.test_client().post(VERIFY_URL, headers=headers, json={'token': token})


def _assert_refused_with_the_session_intact(app, headers, response, refusal):
    assert response.status_code == REFUSED, response.get_json()
    assert response.get_json() == refusal
    assert app.test_client().get(ACCOUNT_URL, headers=headers).status_code == SESSION_SOUND


def test_a_link_the_server_never_issued_answers_403_and_keeps_the_session(app, user, auth_headers):
    _issue_link_token(user.id)
    headers = auth_headers(user.id)

    response = _open_link(app, headers, TOKEN_NEVER_ISSUED)

    _assert_refused_with_the_session_intact(app, headers, response, LINK_INVALID)
    assert not _address_is_verified(user.id)


def test_an_expired_link_answers_403_and_keeps_the_session(app, user, auth_headers):
    token = _issue_link_token(user.id)
    _expire_link(user.id)
    headers = auth_headers(user.id)

    response = _open_link(app, headers, token)

    _assert_refused_with_the_session_intact(app, headers, response, LINK_EXPIRED)
    assert not _address_is_verified(user.id)


def test_a_link_replaced_by_a_newer_one_answers_403_and_the_newer_one_still_verifies(app, user, auth_headers):
    replaced_token = _issue_link_token(user.id)
    newer_token = _issue_link_token(user.id)
    headers = auth_headers(user.id)

    response = _open_link(app, headers, replaced_token)

    _assert_refused_with_the_session_intact(app, headers, response, LINK_INVALID)
    assert not _address_is_verified(user.id)
    assert _open_link(app, headers, newer_token).status_code == ACCEPTED
    assert _address_is_verified(user.id)


def test_a_link_opened_a_second_time_answers_403_and_the_address_stays_verified(app, user, auth_headers):
    token = _issue_link_token(user.id)
    headers = auth_headers(user.id)
    assert _open_link(app, headers, token).status_code == ACCEPTED

    response = _open_link(app, headers, token)

    _assert_refused_with_the_session_intact(app, headers, response, LINK_INVALID)
    assert _address_is_verified(user.id)


def test_a_link_for_an_account_with_no_address_waiting_answers_403_and_keeps_the_session(app, user, auth_headers):
    headers = auth_headers(user.id)

    response = _open_link(app, headers, TOKEN_NEVER_ISSUED)

    _assert_refused_with_the_session_intact(app, headers, response, LINK_INVALID)
