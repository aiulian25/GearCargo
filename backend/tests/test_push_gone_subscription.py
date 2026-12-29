"""A push subscription the push service reports gone (404 or 410) is removed; any other failure keeps it.

Before, both senders tested the push service's answer for truth before reading its status. A `requests.Response` is
falsy for every 4xx and 5xx, so with a real answer the check never ran: the gone subscription stayed stored and
active until five failed sends switched it off, and the log gave the status as N/A.
"""
from http import HTTPStatus
import logging

import pytest

from app import db
from app.models import PushSubscription
from tests.test_push_endpoint_policy import (EVERY_SENDER, PUBLIC_ADDRESS, PUBLIC_ENDPOINT, PUBLIC_HOST, TEST_PUSH_URL,
                                             base64url, browser_keys, network, resolve,  # noqa: F401
                                             stored_subscription)

SECOND_ENDPOINT = f'https://{PUBLIC_HOST}/send/second-device-token'
UNUSABLE_DEVICE_KEY = base64url(b'not a P-256 point')
FAILURE_LOG_MARK = '[Push] WebPushException'
EVERY_GONE_STATUS = pytest.mark.parametrize('status', [HTTPStatus.NOT_FOUND, HTTPStatus.GONE], ids=['404', '410'])
EVERY_OTHER_REFUSAL = pytest.mark.parametrize('status', [
    HTTPStatus.BAD_REQUEST, HTTPStatus.FORBIDDEN, HTTPStatus.REQUEST_ENTITY_TOO_LARGE, HTTPStatus.TOO_MANY_REQUESTS,
    HTTPStatus.INTERNAL_SERVER_ERROR, HTTPStatus.SERVICE_UNAVAILABLE,
], ids=['400', '403', '413', '429', '500', '503'])


@pytest.fixture
def push_service(network, monkeypatch):  # noqa: F811
    """The endpoint policy tests' network, reached through the real pywebpush and the real guarded request."""
    resolve(monkeypatch, {PUBLIC_HOST: [PUBLIC_ADDRESS]})
    return network


def subscription_with_an_unusable_key(user):
    """pywebpush refuses this one before it sends anything, so its failure carries no answer."""
    subscription = PushSubscription(user_id=user.id, endpoint=PUBLIC_ENDPOINT, p256dh_key=UNUSABLE_DEVICE_KEY,
                                    auth_key=browser_keys()['auth'], active=True)
    db.session.add(subscription)
    db.session.commit()
    return subscription


def is_stored(subscription_id):
    return PushSubscription.query.filter_by(id=subscription_id).count() == 1


def failed_sends(subscription_id):
    row = db.session.query(PushSubscription.active, PushSubscription.error_count).filter_by(id=subscription_id).one()
    return {'active': row.active, 'errors': row.error_count}


def logged_failures(caplog):
    return [record.getMessage() for record in caplog.records if FAILURE_LOG_MARK in record.getMessage()]


@EVERY_SENDER
@EVERY_GONE_STATUS
def test_a_subscription_the_push_service_reports_gone_is_removed(client, user, auth_headers, push_service, send,
                                                                 status):
    subscription_id = stored_subscription(user, PUBLIC_ENDPOINT).id
    push_service.answers.append((status, None))

    send(client, auth_headers(user.id), user)

    assert len(push_service.requests) == 1
    assert not is_stored(subscription_id)


@EVERY_SENDER
@EVERY_OTHER_REFUSAL
def test_a_subscription_refused_for_another_reason_is_kept(client, user, auth_headers, push_service, send, status):
    subscription_id = stored_subscription(user, PUBLIC_ENDPOINT).id
    push_service.answers.append((status, None))

    send(client, auth_headers(user.id), user)

    assert len(push_service.requests) == 1
    assert failed_sends(subscription_id) == {'active': True, 'errors': 1}


@EVERY_SENDER
def test_a_push_that_fails_before_the_push_service_answers_keeps_the_subscription(client, user, auth_headers,
                                                                                  push_service, send, caplog):
    subscription_id = subscription_with_an_unusable_key(user).id

    with caplog.at_level(logging.WARNING):
        send(client, auth_headers(user.id), user)

    assert push_service.requests == []
    assert failed_sends(subscription_id) == {'active': True, 'errors': 1}
    (line,) = logged_failures(caplog)
    assert line.endswith('(HTTP N/A)')


@EVERY_SENDER
def test_the_log_names_the_status_the_push_service_answered(client, user, auth_headers, push_service, send, caplog):
    stored_subscription(user, PUBLIC_ENDPOINT)
    push_service.answers.append((HTTPStatus.GONE, None))

    with caplog.at_level(logging.WARNING):
        send(client, auth_headers(user.id), user)

    (line,) = logged_failures(caplog)
    assert line.endswith(f'(HTTP {HTTPStatus.GONE.value})')


def test_a_gone_subscription_does_not_stop_the_push_to_another_device(client, user, auth_headers, push_service):
    stored_subscription(user, PUBLIC_ENDPOINT)
    stored_subscription(user, SECOND_ENDPOINT)
    push_service.answers.append((HTTPStatus.GONE, None))

    answer = client.post(TEST_PUSH_URL, headers=auth_headers(user.id))

    assert (answer.get_json()['sent'], answer.get_json()['failed']) == (1, 1)
    remaining = [(kept.error_count, kept.last_used_at is not None) for kept in PushSubscription.query.all()]
    assert remaining == [(0, True)]


# FIX-012: the test button's answer says whether any push service accepted the notification.
ACCEPTED, PARTIAL, NOT_ACCEPTED = 'accepted', 'partial', 'none'


def press_test(client, auth_headers, user):
    answer = client.post(TEST_PUSH_URL, headers=auth_headers(user.id))
    return answer.status_code, answer.get_json()


def test_a_test_no_push_service_accepted_is_not_reported_as_sent(client, user, auth_headers, push_service):
    stored_subscription(user, PUBLIC_ENDPOINT)
    push_service.answers.append((HTTPStatus.INTERNAL_SERVER_ERROR, None))

    status, answer = press_test(client, auth_headers, user)

    assert status == HTTPStatus.OK
    assert (answer['outcome'], answer['sent'], answer['failed']) == (NOT_ACCEPTED, 0, 1)
    assert 'sent' not in answer['message'].lower()


def test_a_test_every_push_service_accepted_is_reported_as_accepted(client, user, auth_headers, push_service):
    stored_subscription(user, PUBLIC_ENDPOINT)
    stored_subscription(user, SECOND_ENDPOINT)

    status, answer = press_test(client, auth_headers, user)

    assert status == HTTPStatus.OK
    assert (answer['outcome'], answer['sent'], answer['failed']) == (ACCEPTED, 2, 0)


def test_a_test_only_some_devices_got_is_reported_as_partial_and_the_gone_device_is_removed(client, user, auth_headers,
                                                                                         push_service):
    gone = stored_subscription(user, PUBLIC_ENDPOINT).id
    kept = stored_subscription(user, SECOND_ENDPOINT).id
    push_service.answers.append((HTTPStatus.GONE, None))

    status, answer = press_test(client, auth_headers, user)

    assert status == HTTPStatus.OK
    assert (answer['outcome'], answer['sent'], answer['failed']) == (PARTIAL, 1, 1)
    assert not is_stored(gone) and is_stored(kept)


def test_the_only_device_being_gone_is_none_accepted_and_the_next_test_is_refused(client, user, auth_headers, push_service):
    gone = stored_subscription(user, PUBLIC_ENDPOINT).id
    push_service.answers.append((HTTPStatus.GONE, None))

    status, answer = press_test(client, auth_headers, user)

    assert (status, answer['outcome'], answer['sent'], answer['failed']) == (HTTPStatus.OK, NOT_ACCEPTED, 0, 1)
    assert not is_stored(gone)
    status, answer = press_test(client, auth_headers, user)
    assert status == HTTPStatus.UNPROCESSABLE_ENTITY and 'outcome' not in answer


def test_a_test_without_a_subscription_or_without_push_keys_is_still_refused(app, client, user, auth_headers, push_service):
    status, answer = press_test(client, auth_headers, user)
    assert status == HTTPStatus.UNPROCESSABLE_ENTITY and 'error' in answer

    stored_subscription(user, PUBLIC_ENDPOINT)
    app.config['VAPID_PRIVATE_KEY'] = None
    status, answer = press_test(client, auth_headers, user)
    assert status == HTTPStatus.SERVICE_UNAVAILABLE and 'error' in answer
    assert push_service.requests == []
