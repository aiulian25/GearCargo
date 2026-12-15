"""Tests for F20 — fuel-price force refresh + stale/baseline markers.

Before the fix, ?force_refresh=true hit a deleted `_cache` dict and raised
NameError → 500 for every press of the dashboard refresh button.
"""

from collections import OrderedDict
from datetime import timedelta

import pytest

import app.routes.external as external
import app.services.fuel_price_service as fps
from app.utils.timeutils import utc_today


SENTINEL = {
    'diesel': 1.11, 'petrol': 2.22, 'lpg': None, 'premium': None,
    'currency': '£', 'currency_code': 'GBP',
    'source': 'sentinel-source',
}


def sentinel_updated_today():
    return dict(SENTINEL, last_update=utc_today().isoformat())


@pytest.fixture()
def empty_route_cache(monkeypatch):
    """No stored prices and no forced refresh claimed today, whatever ran before or a shared Redis holds."""
    monkeypatch.setattr('app.redis_client', None)
    monkeypatch.setattr(external, '_fallback_cache', OrderedDict())


def test_force_refresh_returns_200_with_fresh_data(app, client, user, auth_headers, monkeypatch, empty_route_cache):
    monkeypatch.setattr(fps, 'get_prices', lambda *_a, **_k: sentinel_updated_today())

    resp = client.get('/api/external/fuel-prices?country=UK&force_refresh=true',
                      headers=auth_headers(user.id))
    assert resp.status_code == 200          # was 500 (NameError: _cache)
    body = resp.get_json()
    assert body['prices']['diesel'] == 1.11
    assert body['source'] == 'sentinel-source'
    # Machine-readable freshness markers are always present as booleans.
    assert body['stale'] is False
    assert body['baseline'] is False


def test_baseline_fallback_is_tagged(app, monkeypatch):
    """Redis empty + upstream down → baseline data, tagged baseline+stale."""
    monkeypatch.setattr(fps, '_redis_get', lambda *_a, **_k: None)
    monkeypatch.setattr(fps, '_fetch_uk_prices',
                        lambda *_a, **_k: (_ for _ in ()).throw(RuntimeError('down')))

    with app.app_context():
        result = fps.get_prices('UK', app)

    assert result['baseline'] is True
    # BASELINE_PRICES carries a hardcoded past last_update → stale.
    assert result['stale'] is True
    assert result.get('diesel') is not None


def test_fresh_fetch_is_not_stale(app, monkeypatch):
    fresh = sentinel_updated_today()
    monkeypatch.setattr(fps, '_redis_get', lambda *_a, **_k: None)
    monkeypatch.setattr(fps, '_redis_set', lambda *_a, **_k: None)
    monkeypatch.setattr(fps, '_fetch_uk_prices', lambda *_a, **_k: fresh)

    with app.app_context():
        result = fps.get_prices('UK', app)

    assert result['baseline'] is False
    assert result['stale'] is False


def test_old_last_update_is_stale(app, monkeypatch):
    old = dict(SENTINEL, last_update=(utc_today() - timedelta(days=30)).isoformat())
    monkeypatch.setattr(fps, '_redis_get', lambda *_a, **_k: None)
    monkeypatch.setattr(fps, '_redis_set', lambda *_a, **_k: None)
    monkeypatch.setattr(fps, '_fetch_uk_prices', lambda *_a, **_k: old)

    with app.app_context():
        result = fps.get_prices('UK', app)

    assert result['stale'] is True
    assert result['baseline'] is False


# The refresh button used to download from GOV.UK or the EU bulletin on every press, for prices
# that are published weekly. One forced download a day per country; other presses get the stored prices.

FUEL_PRICES_URL = '/api/external/fuel-prices?country={country}'
FORCED_REFRESH_URL = FUEL_PRICES_URL + '&force_refresh=true'


@pytest.fixture()
def price_requests(monkeypatch, empty_route_cache):
    """Each time the route asks the service for prices: the country, and whether to download from the source."""
    requests_made = []

    def record(country, app, force=False):
        requests_made.append((country, force))
        return sentinel_updated_today()

    monkeypatch.setattr(fps, 'get_prices', record)
    return requests_made


def press_refresh(client, headers, country):
    response = client.get(FORCED_REFRESH_URL.format(country=country), headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


def test_a_second_forced_refresh_the_same_day_gets_the_stored_prices(client, user, auth_headers, price_requests):
    headers = auth_headers(user.id)

    first = press_refresh(client, headers, 'UK')
    second = press_refresh(client, headers, 'UK')

    assert price_requests == [('UK', True)]     # was: a download from the source on every press
    assert second['prices'] == first['prices']


def test_each_country_has_its_own_daily_forced_refresh(client, user, auth_headers, price_requests):
    headers = auth_headers(user.id)

    press_refresh(client, headers, 'UK')
    press_refresh(client, headers, 'RO')

    assert price_requests == [('UK', True), ('RO', True)]


def test_a_forced_refresh_is_honoured_again_after_a_day(client, user, auth_headers, price_requests):
    headers = auth_headers(user.id)
    press_refresh(client, headers, 'UK')
    claim_key = external._FORCED_REFRESH_KEY.format(country='UK')
    claimed, claimed_at = external._fallback_cache[claim_key]
    external._fallback_cache[claim_key] = (claimed, claimed_at - external.FORCED_REFRESH_INTERVAL)

    press_refresh(client, headers, 'UK')

    assert price_requests == [('UK', True), ('UK', True)]


def test_an_ordinary_request_does_not_use_up_the_forced_refresh(client, user, auth_headers, price_requests):
    headers = auth_headers(user.id)
    ordinary = client.get(FUEL_PRICES_URL.format(country='UK'), headers=headers)
    assert ordinary.status_code == 200

    press_refresh(client, headers, 'UK')

    assert price_requests == [('UK', False), ('UK', True)]
