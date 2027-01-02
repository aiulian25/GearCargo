"""FIX-147: a device can ask whether the server holds its own subscription."""
import pytest

from app import db
from app.models import PushSubscription, User

ENDPOINT = 'https://push.example.invalid/send/this-device'
OTHER_ENDPOINT = 'https://push.example.invalid/send/another-device'
CHECK = '/api/push/registration'


def _subscription(user, endpoint=ENDPOINT, active=True):
    db.session.add(PushSubscription(user_id=user.id, endpoint=endpoint, p256dh_key='device-key', auth_key='auth-key', active=active))
    db.session.commit()


@pytest.fixture
def stranger():
    other = User(username='push-other', email='push-other@example.invalid')
    other.set_password('Test123456!')
    db.session.add(other)
    db.session.commit()
    return other


def _registered(client, auth_headers, user, endpoint=ENDPOINT):
    answer = client.post(CHECK, headers=auth_headers(user.id), json={'endpoint': endpoint})
    assert answer.status_code == 200, answer.get_json()
    return answer.get_json()['registered']


def test_a_stored_subscription_is_registered_and_an_unknown_one_is_not(client, user, auth_headers):
    assert _registered(client, auth_headers, user) is False

    _subscription(user)

    assert _registered(client, auth_headers, user) is True
    assert _registered(client, auth_headers, user, OTHER_ENDPOINT) is False


def test_another_device_of_the_account_does_not_confirm_this_one(client, user, auth_headers):
    _subscription(user, OTHER_ENDPOINT)

    assert _registered(client, auth_headers, user) is False


def test_another_accounts_subscription_does_not_count(client, user, stranger, auth_headers):
    _subscription(stranger)

    assert _registered(client, auth_headers, user) is False
    assert _registered(client, auth_headers, stranger) is True


def test_a_subscription_the_server_stopped_using_is_not_registered(client, user, auth_headers):
    _subscription(user, active=False)

    assert _registered(client, auth_headers, user) is False


@pytest.mark.parametrize('body', [{}, {'endpoint': ''}, {'endpoint': 7}])
def test_the_endpoint_is_required(client, user, auth_headers, body):
    assert client.post(CHECK, headers=auth_headers(user.id), json=body).status_code == 400


def test_the_check_needs_a_session(client):
    assert client.post(CHECK, json={'endpoint': ENDPOINT}).status_code == 401
