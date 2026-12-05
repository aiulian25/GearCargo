"""M-7: a push goes to a public HTTPS push service only — never to an internal address, never after a redirect."""
import base64
from http import HTTPStatus
import os
import socket
from urllib.parse import urlparse

import pytest
import requests
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app import db
from app.models import PushSubscription
from app.routes.push import send_push_to_user

SUBSCRIBE_URL = '/api/push/subscribe'
TEST_PUSH_URL = '/api/push/test'
PUBLIC_HOST = 'push.example.com'
PUBLIC_ENDPOINT = f'https://{PUBLIC_HOST}/send/device-token'
PUBLIC_ADDRESS = '93.184.216.34'
METADATA_URL = 'https://169.254.169.254/latest/meta-data/'
VAPID_SCHEME = 'vapid '
VAPID_KEY_BYTES = 32
AUTH_SECRET_BYTES = 16


def base64url(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode()


def new_key():
    return ec.generate_private_key(ec.SECP256R1())


def browser_keys():
    """What a browser hands out with its endpoint: the device's public key and an auth secret."""
    point = new_key().public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
    return {'p256dh': base64url(point), 'auth': base64url(os.urandom(AUTH_SECRET_BYTES))}


class Network:
    """Stands in for every connection requests opens: records each request, answers from `answers`, then 201."""

    def __init__(self):
        self.requests = []
        self.answers = []

    def send(self, request):
        self.requests.append(request)
        status, location = self.answers.pop(0) if self.answers else (HTTPStatus.CREATED, None)
        response = requests.Response()
        response.status_code, response.url, response.request = status, request.url, request
        response._content, response._content_consumed = b'', True
        if location:
            response.headers['Location'] = location
        return response


@pytest.fixture
def network(app, monkeypatch):
    fake = Network()
    monkeypatch.setattr(requests.adapters.HTTPAdapter, 'send', lambda adapter, request, **kwargs: fake.send(request))
    app.config['VAPID_PRIVATE_KEY'] = base64url(new_key().private_numbers().private_value.to_bytes(VAPID_KEY_BYTES, 'big'))
    return fake


def resolve(monkeypatch, addresses):
    def getaddrinfo(host, port, *args, **kwargs):
        if host not in addresses:
            raise socket.gaierror(f'unknown host {host}')
        return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', (address, port))
                for address in addresses[host]]
    monkeypatch.setattr(socket, 'getaddrinfo', getaddrinfo)


def stored_subscription(user, endpoint):
    """A subscription as rows written before endpoints were checked can still hold it."""
    keys = browser_keys()
    subscription = PushSubscription(user_id=user.id, endpoint=endpoint, p256dh_key=keys['p256dh'],
                                    auth_key=keys['auth'], active=True)
    db.session.add(subscription)
    db.session.commit()
    return subscription


def push_from_the_test_button(client, headers, user):
    client.post(TEST_PUSH_URL, headers=headers)


def push_from_a_reminder(client, headers, user):
    send_push_to_user(user.id, 'Reminder', 'Service due', data={'type': 'reminder'})


EVERY_SENDER = pytest.mark.parametrize('send', [push_from_the_test_button, push_from_a_reminder],
                                       ids=['test-button', 'reminder'])


@pytest.mark.parametrize('endpoint', [
    f'http://{PUBLIC_HOST}/send/device-token',
    'https://127.0.0.1/send/device-token',
    'https://10.0.0.5:8443/send/device-token',
    METADATA_URL,
    'https://[::1]/send/device-token',
    'file:///etc/passwd',
    'https://100.64.0.1/send/device-token',
], ids=['plain-http', 'loopback', 'lan', 'metadata', 'ipv6-loopback', 'file', 'shared-address-space'])
def test_subscribe_refuses_an_endpoint_that_is_not_a_public_https_address(client, user, auth_headers, endpoint):
    response = client.post(SUBSCRIBE_URL, headers=auth_headers(user.id),
                           json={'subscription': {'endpoint': endpoint, 'keys': browser_keys()}})

    assert response.status_code == HTTPStatus.BAD_REQUEST, response.json
    assert PushSubscription.query.count() == 0


def test_subscribe_keeps_a_public_https_endpoint(client, user, auth_headers):
    response = client.post(SUBSCRIBE_URL, headers=auth_headers(user.id),
                           json={'subscription': {'endpoint': PUBLIC_ENDPOINT, 'keys': browser_keys()}})

    assert response.status_code == HTTPStatus.CREATED, response.json
    assert PushSubscription.query.one().endpoint == PUBLIC_ENDPOINT


@EVERY_SENDER
@pytest.mark.parametrize('endpoint, addresses', [
    ('https://127.0.0.1:9/send/device-token', {}),
    ('https://push.internal.example/send/device-token', {'push.internal.example': ['10.0.0.7']}),
    ('https://push.rebind.example/send/device-token', {'push.rebind.example': [PUBLIC_ADDRESS, '192.168.1.10']}),
    (f'http://{PUBLIC_HOST}/send/device-token', {PUBLIC_HOST: [PUBLIC_ADDRESS]}),
], ids=['loopback-literal', 'name-inside', 'public-and-private', 'plain-http'])
def test_a_push_never_goes_to_an_internal_or_plain_http_address(client, user, auth_headers, network, monkeypatch,
                                                               send, endpoint, addresses):
    resolve(monkeypatch, addresses)
    subscription = stored_subscription(user, endpoint)

    send(client, auth_headers(user.id), user)

    assert network.requests == []
    db.session.expire_all()
    assert subscription.error_count == 1 and subscription.last_used_at is None


@EVERY_SENDER
def test_a_push_does_not_follow_a_redirect(client, user, auth_headers, network, monkeypatch, send):
    resolve(monkeypatch, {PUBLIC_HOST: [PUBLIC_ADDRESS]})
    network.answers.append((HTTPStatus.FOUND, METADATA_URL))
    subscription = stored_subscription(user, PUBLIC_ENDPOINT)

    send(client, auth_headers(user.id), user)

    assert [urlparse(request.url).hostname for request in network.requests] == [PUBLIC_ADDRESS]
    db.session.expire_all()
    assert subscription.error_count == 1


@EVERY_SENDER
def test_a_push_to_a_public_push_service_is_delivered(client, user, auth_headers, network, monkeypatch, send):
    resolve(monkeypatch, {PUBLIC_HOST: [PUBLIC_ADDRESS]})
    subscription = stored_subscription(user, PUBLIC_ENDPOINT)

    send(client, auth_headers(user.id), user)

    (request,) = network.requests
    assert request.method == 'POST' and request.body
    assert request.headers.get('Host', urlparse(request.url).hostname) == PUBLIC_HOST
    assert request.headers['Authorization'].startswith(VAPID_SCHEME)
    db.session.expire_all()
    assert subscription.last_used_at is not None and subscription.error_count == 0
