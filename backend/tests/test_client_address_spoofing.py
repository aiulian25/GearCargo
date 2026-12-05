"""A client cannot choose the address the sign-in protections count (audit M-1).

Under the former default TRUSTED_PROXY_COUNT=auto, X-Forwarded-For was believed from any private address: a
LAN device on an install without a proxy, or anybody arriving through Docker's gateway, Docker Desktop or
rootless Docker. A new value per attempt kept the three-failure address block from ever firing, and naming
somebody else's address got that address blocked instead.
"""
import pytest

from app.config import TestingConfig
from app.models import BlockedIP
from app.routes import auth

LAN_CLIENT = '192.168.1.50'
DOCKER_GATEWAY = '172.17.0.1'
PROXY = '172.18.0.2'
PROXY_NETWORK = '172.18.0.0/16'
VICTIM = '9.9.9.9'
ROTATED_ADDRESSES = ('5.5.5.1', '5.5.5.2', '5.5.5.3')
FIRST_VISITOR = '1.0.0.1'
SECOND_VISITOR = '8.8.4.4'
WRONG_PASSWORD = 'WrongPass123!'
WRONG_CREDENTIALS = 401
REFUSED = 403
ADDRESS_BLOCK = 'ip'


@pytest.fixture(autouse=True)
def database_lockout_counter(monkeypatch):
    monkeypatch.setattr(auth, 'redis_client', None)


@pytest.fixture()
def app_behind_listed_proxy(monkeypatch, request):
    monkeypatch.setattr(TestingConfig, 'TRUSTED_PROXIES', PROXY_NETWORK, raising=False)
    return request.getfixturevalue('app')


def failed_sign_in(app, peer, forwarded_for, email):
    """One failure per made-up account, so the account lockout never answers; only the address block can."""
    headers = {'X-Forwarded-For': forwarded_for} if forwarded_for else {}
    return app.test_client().post('/api/auth/login', json={'email': email, 'password': WRONG_PASSWORD},
                                  headers=headers, environ_base={'REMOTE_ADDR': peer})


def blocked_addresses(app):
    with app.app_context():
        return sorted(row.ip_address for row in BlockedIP.query.filter_by(is_active=True))


@pytest.mark.parametrize('peer', [LAN_CLIENT, DOCKER_GATEWAY])
def test_a_private_client_cannot_rotate_past_the_address_block(app, peer):
    responses = [failed_sign_in(app, peer, claimed, f'rotate{index}@example.invalid')
                 for index, claimed in enumerate(ROTATED_ADDRESSES)]

    assert [response.status_code for response in responses] == [WRONG_CREDENTIALS, WRONG_CREDENTIALS, REFUSED]
    assert responses[-1].get_json()['block_type'] == ADDRESS_BLOCK
    assert blocked_addresses(app) == [peer]


def test_a_client_cannot_get_another_address_blocked(app):
    for index in range(len(ROTATED_ADDRESSES)):
        failed_sign_in(app, LAN_CLIENT, VICTIM, f'frame{index}@example.invalid')

    assert blocked_addresses(app) == [LAN_CLIENT]


def test_behind_a_listed_proxy_each_visitor_keeps_its_own_address(app_behind_listed_proxy):
    app = app_behind_listed_proxy
    statuses = [failed_sign_in(app, PROXY, f'{VICTIM}, {FIRST_VISITOR}', f'visitor{index}@example.invalid').status_code
                for index in range(len(ROTATED_ADDRESSES))]

    assert statuses == [WRONG_CREDENTIALS, WRONG_CREDENTIALS, REFUSED]
    second_visitor = failed_sign_in(app, PROXY, f'{VICTIM}, {SECOND_VISITOR}', 'another@example.invalid')
    assert second_visitor.status_code == WRONG_CREDENTIALS
    assert blocked_addresses(app) == [FIRST_VISITOR]
