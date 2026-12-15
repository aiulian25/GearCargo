"""Audit N-11: removing a push subscription keeps its delivery history and clears the history's link to it.

Before, a log that named the subscription made the removal fail where foreign keys are enforced (PostgreSQL), so the
subscription stayed active. On SQLite the removal went through and the log kept naming an id that a later
subscription can take.
"""
from http import HTTPStatus

import pytest
import requests
from pywebpush import WebPushException

from app import db
from app.models import NotificationLog, PushSubscription, User
from app.routes import push
from app.routes.push import send_push_to_user

UNSUBSCRIBE_URL = '/api/push/unsubscribe'
SUBSCRIPTIONS_URL = '/api/push/subscriptions'
TEST_PUSH_URL = '/api/push/test'
HISTORY_URL = '/api/push/history'
ENDPOINT = 'https://push.example.com/send/device-token'
SECOND_ENDPOINT = 'https://push.example.com/send/second-device-token'
STRANGER_ENDPOINT = 'https://push.example.com/send/stranger-device-token'
DEVICE_KEY = 'device-public-key'
DEVICE_SECRET = 'device-auth-secret'
DELIVERED_TITLE = 'Service due'
REMINDER = {'type': 'reminder'}
VAPID_KEY_FOR_A_PUSH_THAT_IS_NEVER_SENT = 'fixture-only'
STRANGER_NAME = 'stranger'
STRANGER_EMAIL = 'stranger@example.com'
STRANGER_PASSWORD = 'StrongPass123!'


def subscribe(user_id, endpoint=ENDPOINT):
    subscription = PushSubscription(user_id=user_id, endpoint=endpoint, p256dh_key=DEVICE_KEY,
                                    auth_key=DEVICE_SECRET, active=True)
    db.session.add(subscription)
    db.session.commit()
    return subscription.id


def log_a_delivery(user_id, subscription_id):
    log = NotificationLog(user_id=user_id, subscription_id=subscription_id, notification_type='reminder',
                          title=DELIVERED_TITLE, channel='push', status='sent')
    db.session.add(log)
    db.session.commit()
    return log.id


def another_account():
    stranger = User(username=STRANGER_NAME, email=STRANGER_EMAIL, is_active=True)
    stranger.set_password(STRANGER_PASSWORD)
    db.session.add(stranger)
    db.session.commit()
    return stranger.id


def is_subscribed(subscription_id):
    return PushSubscription.query.filter_by(id=subscription_id).count() == 1


def subscription_named_by(log_id):
    return db.session.query(NotificationLog.subscription_id).filter_by(id=log_id).one().subscription_id


def titles_in_history(client, headers):
    return [item['title'] for item in client.get(HISTORY_URL, headers=headers).get_json()['items']]


def by_unsubscribing(client, headers, subscription_id):
    return client.post(UNSUBSCRIBE_URL, headers=headers, json={'endpoint': ENDPOINT})


def by_deleting_the_device(client, headers, subscription_id):
    return client.delete(f'{SUBSCRIPTIONS_URL}/{subscription_id}', headers=headers)


def from_the_test_button(client, headers, user_id):
    client.post(TEST_PUSH_URL, headers=headers)


def from_a_reminder(client, headers, user_id):
    send_push_to_user(user_id, 'Reminder', DELIVERED_TITLE, data=REMINDER)


EVERY_WAY_A_USER_REMOVES = pytest.mark.parametrize('remove', [by_unsubscribing, by_deleting_the_device],
                                                   ids=['unsubscribe', 'delete-device'])
EVERY_SENDER = pytest.mark.parametrize('send', [from_the_test_button, from_a_reminder],
                                       ids=['test-button', 'reminder'])
EVERY_GONE_STATUS = pytest.mark.parametrize('status', [HTTPStatus.NOT_FOUND, HTTPStatus.GONE], ids=['404', '410'])


@pytest.fixture
def push_service(app, monkeypatch):
    """Stands in for the push service: an endpoint listed here is refused with its status, any other is delivered to."""
    refused = {}

    def deliver(subscription_info, **_envelope):
        status = refused.get(subscription_info['endpoint'])
        if not status:
            return
        answer = requests.Response()
        answer.status_code = status
        raise WebPushException('Push failed', response=answer)

    monkeypatch.setattr(push, 'webpush', deliver)
    app.config['VAPID_PRIVATE_KEY'] = VAPID_KEY_FOR_A_PUSH_THAT_IS_NEVER_SENT
    return refused


@EVERY_WAY_A_USER_REMOVES
def test_removal_keeps_the_history_and_clears_its_link(client, user, auth_headers, remove):
    subscription_id = subscribe(user.id)
    log_id = log_a_delivery(user.id, subscription_id)
    headers = auth_headers(user.id)

    answer = remove(client, headers, subscription_id)

    assert answer.status_code == HTTPStatus.OK
    assert not is_subscribed(subscription_id)
    assert subscription_named_by(log_id) is None
    assert titles_in_history(client, headers) == [DELIVERED_TITLE]


@EVERY_WAY_A_USER_REMOVES
def test_removal_without_history_still_succeeds(client, user, auth_headers, remove):
    subscription_id = subscribe(user.id)

    answer = remove(client, auth_headers(user.id), subscription_id)

    assert answer.status_code == HTTPStatus.OK
    assert not is_subscribed(subscription_id)


@EVERY_WAY_A_USER_REMOVES
def test_removal_leaves_the_history_of_other_subscriptions_linked(client, user, auth_headers, remove):
    removed_id = subscribe(user.id)
    log_a_delivery(user.id, removed_id)
    second_id = subscribe(user.id, SECOND_ENDPOINT)
    second_log_id = log_a_delivery(user.id, second_id)
    stranger_id = another_account()
    stranger_subscription_id = subscribe(stranger_id, STRANGER_ENDPOINT)
    stranger_log_id = log_a_delivery(stranger_id, stranger_subscription_id)

    remove(client, auth_headers(user.id), removed_id)

    assert is_subscribed(second_id)
    assert is_subscribed(stranger_subscription_id)
    assert subscription_named_by(second_log_id) == second_id
    assert subscription_named_by(stranger_log_id) == stranger_subscription_id


@EVERY_SENDER
@EVERY_GONE_STATUS
def test_a_subscription_reported_gone_is_removed_and_its_history_kept(client, user, auth_headers, push_service,
                                                                      send, status):
    gone_id = subscribe(user.id)
    log_id = log_a_delivery(user.id, gone_id)
    push_service[ENDPOINT] = status

    send(client, auth_headers(user.id), user.id)

    assert not is_subscribed(gone_id)
    assert subscription_named_by(log_id) is None


def test_a_gone_subscription_does_not_lose_the_delivery_to_another_device(user, push_service):
    gone_id = subscribe(user.id)
    gone_log_id = log_a_delivery(user.id, gone_id)
    live_id = subscribe(user.id, SECOND_ENDPOINT)
    push_service[ENDPOINT] = HTTPStatus.GONE

    delivered = send_push_to_user(user.id, 'Reminder', DELIVERED_TITLE, data=REMINDER)

    assert delivered == 1
    assert NotificationLog.query.filter_by(subscription_id=live_id).count() == 1
    assert not is_subscribed(gone_id)
    assert subscription_named_by(gone_log_id) is None
