"""Audit N-10: no cache may keep an answer to a widget key, or hand one key's answer to another caller.

The widget key travels in `X-API-Key`, a header caches do not treat as a credential, and the widget answered
with no cache policy. A cache in front of the app that keeps answers by default then served one account's
vehicles to another account's key, and to a request with no key at all. Every answer to a widget data endpoint
now says `Cache-Control: private, no-store` and lists `X-API-Key` in `Vary`.
"""
import pytest

import app.services.fuel_price_service as fuel_price_service
from app import create_app, db
from app.models import Vehicle
from tests.test_2fa_disable import PASSWORD

API_KEY_URL = '/api/widget/api-key'
HOMEPAGE_URL = '/api/widget/v1/homepage'
VEHICLES_URL = '/api/widget/v1/vehicles'
WIDGET_DATA_URLS = (HOMEPAGE_URL, VEHICLES_URL)
WIDGET_DATA_PREFIX = '/api/widget/v1/'
KEY_HEADER = 'X-API-Key'
PRIVATE_AND_NEVER_STORED = 'private, no-store'
VEHICLE_NAME = 'Cache Policy Golf'
KEY_OF_NO_ACCOUNT = 'f' * 64
WIDGET_REQUESTS_A_MINUTE = 120
# Enough to pass the limit even when the limiter's minute turns over part-way through.
REQUESTS_TO_PASS_THE_LIMIT = 2 * WIDGET_REQUESTS_A_MINUTE + 1


def cache_policy(answer):
    return answer.headers.get('Cache-Control')


def varied_by(answer):
    listed = ','.join(answer.headers.getlist('Vary'))
    return {name.strip() for name in listed.split(',')}


def assert_kept_out_of_caches(answer):
    assert cache_policy(answer) == PRIVATE_AND_NEVER_STORED
    assert KEY_HEADER in varied_by(answer)


def without_a_key(client, user, auth_headers):
    return {}


def with_a_key_of_no_account(client, user, auth_headers):
    return {KEY_HEADER: KEY_OF_NO_ACCOUNT}


def with_a_revoked_key(client, user, auth_headers):
    issued = client.post(API_KEY_URL, headers=auth_headers(user.id), json={'password': PASSWORD})
    client.delete(API_KEY_URL, headers=auth_headers(user.id))
    return {KEY_HEADER: issued.get_json()['raw_key']}


@pytest.fixture(autouse=True)
def offline_fuel_prices(monkeypatch):
    monkeypatch.setattr(fuel_price_service, 'get_prices', lambda country, app, force=False: None)


@pytest.fixture()
def widget_key(client, user, auth_headers):
    db.session.add(Vehicle(user_id=user.id, name=VEHICLE_NAME, make='VW', model='Golf'))
    db.session.commit()
    issued = client.post(API_KEY_URL, headers=auth_headers(user.id), json={'password': PASSWORD})
    return {KEY_HEADER: issued.get_json()['raw_key']}


@pytest.fixture()
def rate_limited_client(app):
    # With the limiter enabled, as production runs it.
    config = type('RateLimitedConfig', (), {**app.config, 'RATELIMIT_ENABLED': True,
                                            'RATELIMIT_STORAGE_URL': 'memory://'})
    rate_limited_app = create_app(config)
    yield rate_limited_app.test_client()
    with rate_limited_app.app_context():
        db.session.remove()
        db.engine.dispose()


@pytest.mark.parametrize('url', WIDGET_DATA_URLS, ids=['homepage', 'vehicles'])
def test_a_widget_answer_is_kept_out_of_caches(client, widget_key, url):
    answer = client.get(url, headers=widget_key)

    assert answer.status_code == 200
    assert VEHICLE_NAME in answer.get_data(as_text=True)
    assert_kept_out_of_caches(answer)


@pytest.mark.parametrize('url', WIDGET_DATA_URLS, ids=['homepage', 'vehicles'])
@pytest.mark.parametrize('key_headers', [without_a_key, with_a_key_of_no_account, with_a_revoked_key],
                         ids=['no key', 'key of no account', 'revoked key'])
def test_a_refusal_is_kept_out_of_caches(client, user, auth_headers, key_headers, url):
    refused = client.get(url, headers=key_headers(client, user, auth_headers))

    assert refused.status_code == 401
    assert_kept_out_of_caches(refused)


def test_a_rate_limited_answer_is_kept_out_of_caches(rate_limited_client):
    answers = (rate_limited_client.get(HOMEPAGE_URL) for _ in range(REQUESTS_TO_PASS_THE_LIMIT))

    limited = next(answer for answer in answers if answer.status_code == 429)

    assert_kept_out_of_caches(limited)


def test_every_widget_data_route_is_kept_out_of_caches(app, client):
    routes = {rule.rule for rule in app.url_map.iter_rules() if rule.rule.startswith(WIDGET_DATA_PREFIX)}

    assert routes >= set(WIDGET_DATA_URLS)
    for route in routes:
        assert_kept_out_of_caches(client.get(route))


def test_the_policy_is_for_widget_data_alone(client, user, auth_headers):
    key_status = client.get(API_KEY_URL, headers=auth_headers(user.id))

    assert key_status.status_code == 200
    assert cache_policy(key_status) is None
    assert KEY_HEADER not in varied_by(key_status)
