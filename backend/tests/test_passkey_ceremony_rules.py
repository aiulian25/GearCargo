"""Passkeys: the rules of a ceremony, checked by the real verification.

test_passkeys.py puts a stub in py_webauthn's place and reads what one sign-in asked of it. That
shows nothing about an enrolment, and nothing about what the library then decides. Nothing in
WebAuthn is stubbed here: a software authenticator answers and py_webauthn verifies the answer,
as in test_passkey_enrolment_step_up.py. Each rule is shown by an answer that breaks it: made on
another site, made for another relying party, made without the device's lock, signed with
another key, sent twice, or sent by a copy whose counter stayed behind.

The last two tests read what a browser is told, where a real browser is otherwise the only check
(frontend/browser-tests/passkeyCeremony.mjs): which passkey to leave out of a new enrolment, and a
relying party without the port of the address.
"""

import copy
from http import HTTPStatus

import pytest
from webauthn.helpers import bytes_to_base64url

from app import db
from app.models.passkey import Passkey
from app.services import passkey_service
from tests.test_2fa_disable import PASSWORD
from tests.test_passkey_enrolment_step_up import (
    CURRENT_ACCOUNT_URL,
    ENROLMENT_OPTIONS_URL,
    SIGN_IN_OPTIONS_URL,
    SIGN_IN_URL,
    _authenticator,
    _enrol,
    _passkey_count,
    _sign_in,
)
from tests.test_passkeys import HOSTED_ORIGIN, HOSTED_RELYING_PARTY, hosted  # noqa: F401

ANOTHER_SITE = 'https://cars.example.net'
ANOTHER_RELYING_PARTY = 'garage.example.org'
ADDRESS_WITH_A_PORT = f'{HOSTED_ORIGIN}:8443'
APP_URL_SETTING = 'APP_URL'
RELYING_PARTY_OPTION = 'rpId'
LEFT_OUT_OPTION = 'excludeCredentials'
CREDENTIAL_ID_FIELD = 'id'
MESSAGE_KEY_FIELD = 'message_key'
CREDENTIAL_FIELD = 'credential'
PASSWORD_ALONE = {'password': PASSWORD}
# What the server holds for a passkey that has not signed in: its counter and its time of last use.
NEVER_USED = (0, None)


def _answers_on_another_site(authenticator):
    authenticator.origin = ANOTHER_SITE


def _answers_for_another_relying_party(authenticator):
    authenticator.relying_party_id = ANOTHER_RELYING_PARTY


def _skips_the_device_lock(authenticator):
    authenticator.user_verified = False


def _signs_with_another_key(authenticator):
    authenticator.private_key = _authenticator().private_key


RULES_OF_EVERY_ANSWER = [
    pytest.param(_answers_on_another_site, id='another site'),
    pytest.param(_answers_for_another_relying_party, id='another relying party'),
    pytest.param(_skips_the_device_lock, id='no user verification'),
]
RULES_OF_A_SIGN_IN_ANSWER = [*RULES_OF_EVERY_ANSWER, pytest.param(_signs_with_another_key, id='another key')]


def _enrolled(client, headers, authenticator):
    added = _enrol(client, headers, PASSWORD_ALONE, authenticator)
    assert added.status_code == HTTPStatus.CREATED, added.get_json()
    return authenticator


@pytest.fixture()
def enrolled_authenticator(hosted, client, user, auth_headers):
    """The device that holds the account's passkey, added through the routes."""
    return _enrolled(client, auth_headers(user.id), _authenticator())


@pytest.fixture()
def counterless_authenticator(hosted, client, user, auth_headers):
    """The same, for a passkey that keeps no count of its uses, as one synced between devices does."""
    authenticator = _authenticator()
    authenticator.keeps_counter = False
    return _enrolled(client, auth_headers(user.id), authenticator)


def _recorded_use(app, user_id):
    """The counter and the time of last use that the server holds for the account's passkey."""
    with app.app_context():
        db.session.remove()
        passkey = Passkey.query.filter_by(user_id=user_id).one()
        return passkey.sign_count, passkey.last_used_at


def _assert_not_added(refused):
    assert refused.status_code == HTTPStatus.BAD_REQUEST, refused.get_json()
    assert refused.get_json()[MESSAGE_KEY_FIELD] == passkey_service.MESSAGE_NOT_ADDED


def _assert_nobody_signed_in(visitor, refused):
    assert refused.status_code == HTTPStatus.UNAUTHORIZED, refused.get_json()
    assert refused.get_json()[MESSAGE_KEY_FIELD] == passkey_service.MESSAGE_REFUSED
    assert visitor.get(CURRENT_ACCOUNT_URL).status_code == HTTPStatus.UNAUTHORIZED


# --- enrolment -----------------------------------------------------------------

@pytest.mark.parametrize('break_a_rule', RULES_OF_EVERY_ANSWER)
def test_an_enrolment_answer_that_breaks_a_rule_stores_nothing(app, hosted, client, user, auth_headers,
                                                              break_a_rule):
    authenticator = _authenticator()
    break_a_rule(authenticator)

    refused = _enrol(client, auth_headers(user.id), PASSWORD_ALONE, authenticator)

    _assert_not_added(refused)
    assert _passkey_count(app, user.id) == 0


def test_a_passkey_already_stored_is_not_stored_again(app, client, user, auth_headers, enrolled_authenticator):
    """A browser is told which passkeys to leave out; a client that ignores the list is refused here."""
    refused = _enrol(client, auth_headers(user.id), PASSWORD_ALONE, enrolled_authenticator)

    _assert_not_added(refused)
    assert _passkey_count(app, user.id) == 1


# --- sign-in -------------------------------------------------------------------

@pytest.mark.parametrize('break_a_rule', RULES_OF_A_SIGN_IN_ANSWER)
def test_a_sign_in_answer_that_breaks_a_rule_signs_nobody_in(app, user, enrolled_authenticator, break_a_rule):
    break_a_rule(enrolled_authenticator)

    visitor, refused = _sign_in(app, enrolled_authenticator)

    _assert_nobody_signed_in(visitor, refused)
    assert _recorded_use(app, user.id) == NEVER_USED


def test_a_sign_in_records_the_counter_and_the_time(app, user, enrolled_authenticator):
    _visitor, signed_in = _sign_in(app, enrolled_authenticator)

    assert signed_in.status_code == HTTPStatus.OK, signed_in.get_json()
    counter, last_used_at = _recorded_use(app, user.id)
    assert counter == enrolled_authenticator.sign_count
    assert last_used_at is not None


def test_a_copy_of_a_passkey_that_was_used_since_is_refused(app, user, enrolled_authenticator):
    """A counter that fails to advance is how a copied passkey shows."""
    copied_authenticator = copy.copy(enrolled_authenticator)
    _sign_in(app, enrolled_authenticator)
    use_by_the_owner = _recorded_use(app, user.id)

    visitor, refused = _sign_in(app, copied_authenticator)

    _assert_nobody_signed_in(visitor, refused)
    assert _recorded_use(app, user.id) == use_by_the_owner


def test_a_passkey_that_keeps_no_counter_signs_in_each_time(app, counterless_authenticator):
    """Zero for ever is what a synced passkey reports; it is not a copy."""
    _first_visitor, first = _sign_in(app, counterless_authenticator)
    _second_visitor, second = _sign_in(app, counterless_authenticator)

    assert first.status_code == HTTPStatus.OK, first.get_json()
    assert second.status_code == HTTPStatus.OK, second.get_json()


def test_an_answer_is_accepted_once_where_no_counter_guards_it(app, counterless_authenticator):
    visitor = app.test_client()
    answer = {CREDENTIAL_FIELD: counterless_authenticator.get(visitor.post(SIGN_IN_OPTIONS_URL).get_json())}
    accepted = visitor.post(SIGN_IN_URL, json=answer)
    eavesdropper = app.test_client()

    replayed = eavesdropper.post(SIGN_IN_URL, json=answer)

    assert accepted.status_code == HTTPStatus.OK, accepted.get_json()
    _assert_nobody_signed_in(eavesdropper, replayed)


# --- what the browser is told --------------------------------------------------

def test_enrolment_options_name_the_passkey_to_leave_out(client, user, auth_headers, enrolled_authenticator):
    """The list that makes a browser refuse to enrol a device a second time."""
    options = client.post(ENROLMENT_OPTIONS_URL, json=PASSWORD_ALONE, headers=auth_headers(user.id)).get_json()

    left_out = [descriptor[CREDENTIAL_ID_FIELD] for descriptor in options[LEFT_OUT_OPTION]]
    assert left_out == [bytes_to_base64url(enrolled_authenticator.credential_id)]


def test_the_relying_party_leaves_out_the_port(app, hosted):
    """A browser refuses a relying party that carries a port, and a self-hosted address often has one."""
    app.config[APP_URL_SETTING] = ADDRESS_WITH_A_PORT
    with app.app_context():
        options = passkey_service.authentication_options()

    assert options[RELYING_PARTY_OPTION] == HOSTED_RELYING_PARTY
