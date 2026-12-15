"""Audit N-01: adding a passkey takes the account's existing factors, not just a session.

A passkey signs in on its own. If a signed-in session alone could add one, whoever held a
session for a moment could keep the account for good. Enrolment therefore asks for the
password, and for a live TOTP or an unused backup code while 2FA is on.

Unlike test_passkeys.py, nothing in WebAuthn is stubbed here: a software authenticator makes
real keys, attestation and signatures, and py_webauthn verifies them, so these tests follow a
whole enrolment and the sign-in after it.
"""

import pyotp
import pytest

from app import PASSKEY_ENROLMENT_ATTEMPTS_PER_HOUR, create_app, db, mail
from app.config import TestingConfig
from app.models import ActivityLog, User
from app.models.passkey import Passkey
from app.routes.auth import (
    EVENT_PASSKEY_ENROLMENT_DENIED,
    MESSAGE_PASSKEY_CODE_INVALID,
    MESSAGE_PASSKEY_PASSWORD_INVALID,
)
from app.services import passkey_service
from app.services.email_service import PASSKEY_ADDED_SUBJECT, EmailService
from tests.software_authenticator import SoftwareAuthenticator
from tests.test_2fa_disable import PASSWORD, _enable_2fa
from tests.test_passkeys import HOSTED_ORIGIN, HOSTED_RELYING_PARTY, hosted  # noqa: F401
from tests.test_session_management import _bearer, _issue_tokens, _other_user

ENROLMENT_OPTIONS_URL = '/api/auth/passkeys/options'
ENROLMENT_URL = '/api/auth/passkeys'
SIGN_IN_OPTIONS_URL = '/api/auth/passkeys/login/options'
SIGN_IN_URL = '/api/auth/passkeys/login'
CURRENT_ACCOUNT_URL = '/api/auth/me'

BACKUP_CODE = 'DEADBEEF'
WRONG_PASSWORD = 'NotMyPassword!'
TOTP_CODE_SPACE = 1_000_000
TOTP_CODE_DIGITS = 6
ACCOUNT_EMAIL = 'test@example.com'
PASSKEY_NAME = 'Work laptop'
MARKUP_NAME = '<img src=x onerror=alert(1)>'
ESCAPED_MARKUP_NAME = '&lt;img src=x onerror=alert(1)&gt;'
# The page that lists passkeys, where one that was not expected can be removed.
REVIEW_LINK = f'href="{HOSTED_ORIGIN}/settings"'


@pytest.fixture()
def protected_account(app, user):
    """An account with 2FA on: its id and the secret its authenticator app holds."""
    with app.app_context():
        secret = _enable_2fa(user.id, backup_plain=BACKUP_CODE)
        return user.id, secret


def _authenticator():
    return SoftwareAuthenticator(HOSTED_RELYING_PARTY, HOSTED_ORIGIN)


def _live_code(secret):
    return pyotp.TOTP(secret).now()


def _wrong_code(secret):
    return str((int(_live_code(secret)) + 1) % TOTP_CODE_SPACE).zfill(TOTP_CODE_DIGITS)


def _passkey_count(app, user_id):
    with app.app_context():
        db.session.remove()
        return Passkey.query.filter_by(user_id=user_id).count()


def _enrol(client, headers, factors, authenticator, name=None):
    """Run a whole enrolment; the response that ended it."""
    options = client.post(ENROLMENT_OPTIONS_URL, json=factors, headers=headers)
    if options.status_code != 200:
        return options
    return client.post(ENROLMENT_URL, headers=headers,
                       json={'credential': authenticator.create(options.get_json()), 'name': name})


def _sign_in(app, authenticator):
    """Sign in with the passkey alone, from a browser that holds no session."""
    visitor = app.test_client()
    options = visitor.post(SIGN_IN_OPTIONS_URL).get_json()
    response = visitor.post(SIGN_IN_URL, json={'credential': authenticator.get(options)})
    return visitor, response


# --- a session alone ----------------------------------------------------------

@pytest.mark.parametrize('body', [None, {}, {'password': ''}], ids=['no body', 'empty body', 'blank password'])
def test_a_session_alone_cannot_start_an_enrolment(app, hosted, client, auth_headers, protected_account, body):
    """The audited sequence: a valid session, a new authenticator, and none of the account's factors."""
    user_id, _secret = protected_account

    refused = client.post(ENROLMENT_OPTIONS_URL, json=body, headers=auth_headers(user_id))

    assert refused.status_code == 403, refused.get_json()
    assert refused.get_json()['message_key'] == MESSAGE_PASSKEY_PASSWORD_INVALID
    assert 'challenge' not in refused.get_json()
    assert hosted.store == {}
    assert _passkey_count(app, user_id) == 0


def test_a_session_alone_cannot_start_an_enrolment_without_two_factor(app, hosted, client, user, auth_headers):
    refused = client.post(ENROLMENT_OPTIONS_URL, json={}, headers=auth_headers(user.id))

    assert refused.status_code == 403
    assert hosted.store == {}


def test_an_authenticator_cannot_finish_an_enrolment_nobody_proved(app, hosted, client, auth_headers,
                                                                   protected_account):
    """The storing route has no ceremony to consume unless the factors were proven first."""
    user_id, _secret = protected_account
    with app.app_context():
        unissued = passkey_service.registration_options(db.session.get(User, user_id))
    hosted.store.clear()

    refused = client.post(ENROLMENT_URL, json={'credential': _authenticator().create(unissued)},
                          headers=auth_headers(user_id))

    assert refused.status_code == 400
    assert _passkey_count(app, user_id) == 0


# --- one factor is not both ---------------------------------------------------

def test_a_wrong_password_is_refused_even_with_a_live_code(app, hosted, client, auth_headers, protected_account):
    user_id, secret = protected_account

    refused = client.post(ENROLMENT_OPTIONS_URL, headers=auth_headers(user_id),
                          json={'password': WRONG_PASSWORD, 'totp_code': _live_code(secret)})

    assert refused.status_code == 403
    assert refused.get_json()['message_key'] == MESSAGE_PASSKEY_PASSWORD_INVALID
    assert hosted.store == {}


@pytest.mark.parametrize('second_factor', [
    lambda secret: {},
    lambda secret: {'totp_code': _wrong_code(secret)},
    lambda secret: {'backup_code': 'FFFFFFFF'},
], ids=['no code', 'wrong code', 'wrong backup code'])
def test_the_password_alone_is_refused_while_two_factor_is_on(app, hosted, client, auth_headers,
                                                              protected_account, second_factor):
    user_id, secret = protected_account

    refused = client.post(ENROLMENT_OPTIONS_URL, headers=auth_headers(user_id),
                          json={'password': PASSWORD, **second_factor(secret)})

    assert refused.status_code == 403, refused.get_json()
    assert refused.get_json()['message_key'] == MESSAGE_PASSKEY_CODE_INVALID
    assert hosted.store == {}


def test_a_refused_enrolment_is_recorded(app, hosted, client, auth_headers, protected_account):
    user_id, _secret = protected_account

    client.post(ENROLMENT_OPTIONS_URL, json={'password': WRONG_PASSWORD}, headers=auth_headers(user_id))

    with app.app_context():
        denied = ActivityLog.query.filter_by(user_id=user_id, event_type=EVENT_PASSKEY_ENROLMENT_DENIED).all()
        assert len(denied) == 1
        assert denied[0].success is False


# --- proven factors: the whole ceremony ---------------------------------------

def test_the_password_and_a_live_code_add_a_passkey_that_signs_in(app, hosted, client, auth_headers,
                                                                 protected_account):
    user_id, secret = protected_account
    authenticator = _authenticator()

    added = _enrol(client, auth_headers(user_id), {'password': PASSWORD, 'totp_code': _live_code(secret)},
                   authenticator)

    assert added.status_code == 201, added.get_json()
    assert _passkey_count(app, user_id) == 1
    visitor, signed_in = _sign_in(app, authenticator)
    assert signed_in.status_code == 200, signed_in.get_json()
    assert visitor.get(CURRENT_ACCOUNT_URL).get_json()['id'] == user_id


def test_the_password_alone_adds_a_passkey_while_two_factor_is_off(app, hosted, client, user, auth_headers):
    authenticator = _authenticator()

    added = _enrol(client, auth_headers(user.id), {'password': PASSWORD}, authenticator)

    assert added.status_code == 201, added.get_json()
    _visitor, signed_in = _sign_in(app, authenticator)
    assert signed_in.status_code == 200, signed_in.get_json()


def test_a_backup_code_adds_a_passkey_once(app, hosted, client, auth_headers, protected_account):
    """A backup code is single-use here as at sign-in: enrolment keeps the account's 2FA, so the code is spent."""
    user_id, _secret = protected_account
    headers = auth_headers(user_id)
    factors = {'password': PASSWORD, 'backup_code': 'dead-beef'}

    added = _enrol(client, headers, factors, _authenticator())
    again = client.post(ENROLMENT_OPTIONS_URL, json=factors, headers=headers)

    assert added.status_code == 201, added.get_json()
    assert again.status_code == 403
    assert again.get_json()['message_key'] == MESSAGE_PASSKEY_CODE_INVALID
    with app.app_context():
        db.session.remove()
        assert db.session.get(User, user_id).two_factor_backup_codes is None


def test_a_live_code_starts_one_enrolment(app, hosted, client, auth_headers, protected_account):
    user_id, secret = protected_account
    headers = auth_headers(user_id)
    factors = {'password': PASSWORD, 'totp_code': _live_code(secret)}

    first = client.post(ENROLMENT_OPTIONS_URL, json=factors, headers=headers)
    replayed = client.post(ENROLMENT_OPTIONS_URL, json=factors, headers=headers)

    assert first.status_code == 200, first.get_json()
    assert replayed.status_code == 403


def test_a_passkey_that_nobody_holds_does_not_sign_in(app, hosted, client, auth_headers, protected_account):
    """The software authenticator is checked for real: another device's signature is refused."""
    user_id, secret = protected_account
    enrolled, impostor = _authenticator(), _authenticator()
    _enrol(client, auth_headers(user_id), {'password': PASSWORD, 'totp_code': _live_code(secret)}, enrolled)
    impostor.credential_id, impostor.user_handle = enrolled.credential_id, enrolled.user_handle

    _visitor, refused = _sign_in(app, impostor)

    assert refused.status_code == 401


# --- the owner is told ---------------------------------------------------------

@pytest.fixture()
def outbox(app, monkeypatch):
    """Every e-mail handed to the mail service, with mail switched on."""
    app.config['MAIL_ENABLED'] = True
    sent = []

    def record(to, subject, content_html, **_options):
        sent.append({'to': to, 'subject': subject, 'html': content_html})
        return True

    monkeypatch.setattr(EmailService, 'send_email', staticmethod(record))
    return sent


def _factors(secret):
    return {'password': PASSWORD, 'totp_code': _live_code(secret)}


def test_adding_a_passkey_emails_the_account(app, hosted, client, auth_headers, protected_account, outbox):
    user_id, secret = protected_account

    added = _enrol(client, auth_headers(user_id), _factors(secret), _authenticator(), name=PASSKEY_NAME)

    assert added.status_code == 201, added.get_json()
    assert [(message['to'], message['subject']) for message in outbox] == [(ACCOUNT_EMAIL, PASSKEY_ADDED_SUBJECT)]
    assert PASSKEY_NAME in outbox[0]['html']
    assert REVIEW_LINK in outbox[0]['html']


def test_the_email_is_sent_even_with_login_alerts_switched_off(app, hosted, client, auth_headers,
                                                              protected_account, outbox):
    """A session holder can switch login alerts off, so this notice does not depend on them."""
    user_id, secret = protected_account
    with app.app_context():
        db.session.get(User, user_id).login_alerts_enabled = False
        db.session.commit()

    _enrol(client, auth_headers(user_id), _factors(secret), _authenticator())

    assert len(outbox) == 1


def test_the_email_shows_the_passkey_name_as_text(app, hosted, client, auth_headers, protected_account, outbox):
    user_id, secret = protected_account

    _enrol(client, auth_headers(user_id), _factors(secret), _authenticator(), name=MARKUP_NAME)

    assert ESCAPED_MARKUP_NAME in outbox[0]['html']
    assert MARKUP_NAME not in outbox[0]['html']


def test_the_email_goes_out_as_a_whole_message(app, hosted, client, auth_headers, protected_account):
    """Through the real mail service, which a test run records instead of delivering."""
    user_id, secret = protected_account
    app.config['MAIL_ENABLED'] = True

    with mail.record_messages() as delivered:
        _enrol(client, auth_headers(user_id), _factors(secret), _authenticator(), name=PASSKEY_NAME)

    assert [message.recipients for message in delivered] == [[ACCOUNT_EMAIL]]
    assert PASSKEY_ADDED_SUBJECT in delivered[0].subject
    assert PASSKEY_NAME in delivered[0].html


def test_a_refused_enrolment_sends_no_email(app, hosted, client, auth_headers, protected_account, outbox):
    user_id, _secret = protected_account

    _enrol(client, auth_headers(user_id), {'password': WRONG_PASSWORD}, _authenticator())

    assert outbox == []


def test_no_email_is_sent_while_mail_is_off(app, hosted, client, auth_headers, protected_account, outbox):
    user_id, secret = protected_account
    app.config['MAIL_ENABLED'] = False

    added = _enrol(client, auth_headers(user_id), _factors(secret), _authenticator())

    assert added.status_code == 201, added.get_json()
    assert outbox == []


def test_an_email_that_cannot_be_sent_leaves_the_passkey_in_place(app, hosted, client, auth_headers,
                                                                 protected_account, monkeypatch):
    user_id, secret = protected_account
    app.config['MAIL_ENABLED'] = True

    def unreachable(*_arguments, **_options):
        raise RuntimeError('mail server unreachable')

    monkeypatch.setattr(EmailService, 'send_email', staticmethod(unreachable))

    added = _enrol(client, auth_headers(user_id), _factors(secret), _authenticator())

    assert added.status_code == 201, added.get_json()
    assert _passkey_count(app, user_id) == 1


# --- guesses are bounded per account ------------------------------------------

def test_enrolment_attempts_are_limited_per_account(tmp_path):
    """The password and the code can be guessed here by whoever holds a session, from any address."""

    class LimitedConfig(TestingConfig):
        SQLALCHEMY_DATABASE_URI = f'sqlite:///{tmp_path}/limited.sqlite'
        SESSION_TYPE = 'filesystem'
        SESSION_FILE_DIR = str(tmp_path / 'sessions')
        VOLUMES_PATH = UPLOAD_FOLDER = BACKUP_FOLDER = str(tmp_path)
        REDIS_URL = 'memory://'
        RATELIMIT_ENABLED = True
        RATELIMIT_STORAGE_URL = 'memory://'
        RATELIMIT_DEFAULT = '1000 per hour'

    limited_app = create_app(LimitedConfig)
    with limited_app.app_context():
        db.create_all()
        first_user = db.session.get(User, _other_user('first'))
        second_user = db.session.get(User, _other_user('second'))
        first_headers = _bearer(_issue_tokens(limited_app, first_user)[0])
        second_headers = _bearer(_issue_tokens(limited_app, second_user)[0])

    limited_client = limited_app.test_client()
    wrong_password = {'password': WRONG_PASSWORD}
    statuses = [limited_client.post(ENROLMENT_OPTIONS_URL, json=wrong_password, headers=first_headers).status_code
                for _ in range(PASSKEY_ENROLMENT_ATTEMPTS_PER_HOUR + 1)]
    second_status = limited_client.post(ENROLMENT_OPTIONS_URL, json=wrong_password,
                                        headers=second_headers).status_code

    with limited_app.app_context():
        db.session.remove()
        db.drop_all()

    assert statuses == [403] * PASSKEY_ENROLMENT_ATTEMPTS_PER_HOUR + [429]
    assert second_status == 403
