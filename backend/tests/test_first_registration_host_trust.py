"""With ADMIN_DOMAIN set, only a trusted proxy can put the first registration on the admin domain.

Before, the host came from X-Forwarded-Host whoever sent it, or from the Host header of a client that reached
the app port directly. Either way a client could claim the admin domain and create the first administrator
(SECURITY_VALIDATION_REVIEW.md, 2026-12-05).
"""
import pytest

from app.config import TestingConfig
from app.models import User
from app.routes import auth

ADMIN_HOST = 'admin.example.test'
USER_HOST = 'car.example.test'
UPSTREAM_HOST = 'gearcargo:5000'
PROXY = '10.0.0.5'
DIRECT_PEER = '8.8.8.8'
OWNER = 'owner@example.invalid'
PASSWORD = 'Unbreached-Passphrase-4821'
CREATED = 201
REFUSED = 403


@pytest.fixture()
def admin_domain_behind_listed_proxy(monkeypatch, request):
    monkeypatch.setattr(TestingConfig, 'TRUSTED_PROXIES', PROXY, raising=False)
    monkeypatch.setattr(TestingConfig, 'ADMIN_DOMAIN', ADMIN_HOST, raising=False)
    monkeypatch.setattr(auth, 'check_password_breach', lambda password: 0)  # keeps the tests offline
    return request.getfixturevalue('app')


def register(app, peer, headers):
    return app.test_client().post('/api/auth/register', json={'email': OWNER, 'username': 'owner', 'password': PASSWORD},
                                  headers=headers, environ_base={'REMOTE_ADDR': peer})


def accounts(app):
    with app.app_context():
        return [(user.email, user.is_admin) for user in User.query.order_by(User.id)]


@pytest.mark.parametrize('headers', [{'Host': ADMIN_HOST}, {'Host': USER_HOST, 'X-Forwarded-Host': ADMIN_HOST}],
                         ids=['forged Host', 'forged X-Forwarded-Host'])
def test_a_client_on_the_app_port_cannot_claim_the_admin_domain(admin_domain_behind_listed_proxy, headers):
    app = admin_domain_behind_listed_proxy

    response = register(app, DIRECT_PEER, headers)

    assert response.status_code == REFUSED
    assert accounts(app) == []


@pytest.mark.parametrize('headers', [{'Host': ADMIN_HOST}, {'Host': UPSTREAM_HOST, 'X-Forwarded-Host': ADMIN_HOST}],
                         ids=['proxy keeps Host', 'proxy sets X-Forwarded-Host'])
def test_the_trusted_proxy_registers_the_first_administrator(admin_domain_behind_listed_proxy, headers):
    app = admin_domain_behind_listed_proxy

    response = register(app, PROXY, headers)

    assert response.status_code == CREATED, response.get_json()
    assert accounts(app) == [(OWNER, True)]


def test_the_trusted_proxy_on_another_domain_is_refused(admin_domain_behind_listed_proxy):
    app = admin_domain_behind_listed_proxy

    response = register(app, PROXY, {'Host': USER_HOST})

    assert response.status_code == REFUSED
    assert accounts(app) == []


def test_the_request_host_is_not_taken_from_a_raw_forwarded_header(app):
    # Only ProxyFix, for a trusted proxy, may turn X-Forwarded-Host into the host; this request never passed it.
    with app.test_request_context('/', headers={'Host': USER_HOST, 'X-Forwarded-Host': ADMIN_HOST}):
        assert auth._request_host() == USER_HOST
