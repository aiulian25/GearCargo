"""P08-A. Delayed, entirely local provider and independently clocked rate cache."""

import json
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from time import perf_counter

import pytest
import redis

from app import db
from app.models import FuelEntry, Vehicle
from app.services import currency, fuel_price_service
from app.services.exchange_rates import (
    CACHE_KEY, FRESH_SECONDS, LEASE_KEY, MAX_AGE, RETRY_SECONDS, RateCache,
)
from app.utils.timeutils import utc_today


class DelayedProvider:
    def __init__(self):
        self.started = threading.Event()
        self.release = threading.Event()
        self.attempts = 0
        self.fail = False

    def __call__(self):
        self.attempts += 1
        self.started.set()
        if not self.release.wait(5) or self.fail:
            raise TimeoutError()
        return {'GBP': .80, 'USD': 2}


class Store:
    """Small shared store for deterministic lease and last-good tests."""

    def __init__(self, stamp=None):
        self.lock = threading.Lock()
        self.data = {}
        self.reads = 0
        if stamp is not None:
            self.data[CACHE_KEY] = json.dumps({'fetched_at': stamp, 'rates': {'GBP': .83}})

    def get(self, key):
        self.reads += 1
        return self.data.get(key)

    def set(self, key, owner, *, nx, ex):
        assert key == LEASE_KEY and nx and ex == RETRY_SECONDS
        with self.lock:
            if key in self.data:
                return False
            self.data[key] = owner
            return True

    def eval(self, script, count, lease, key, owner, ttl, payload):
        assert count == 2 and key == CACHE_KEY and ttl == MAX_AGE
        with self.lock:
            if self.data.get(lease) == owner:
                self.data[key] = payload
                return True


NOW = 1_800_000_000


@pytest.mark.parametrize('age,status,total', [
    (None, 'fallback', 86), (FRESH_SECONDS, 'stale', 83), (MAX_AGE, 'fallback', 86),
])
def test_page_returns_while_provider_is_blocked_then_recovers(
        app, client, user, auth_headers, age, status, total):
    provider = DelayedProvider()
    now = [NOW]
    store = Store(NOW - age if age else None)
    cache = RateCache(provider, store, lambda: now[0])
    app.extensions['exchange_rates'] = cache
    user.currency = 'GBP'
    car = Vehicle(user_id=user.id, name='Rates')
    db.session.add(car)
    db.session.flush()
    row = FuelEntry(vehicle_id=car.id, user_id=user.id, date=utc_today(), currency='GBP',
                    total_price=100, amount=100)
    db.session.add(row)
    db.session.commit()
    headers = auth_headers(user.id)

    def page():
        start = perf_counter()
        response = client.get('/api/vehicles/summary', headers=headers)
        elapsed = perf_counter() - start
        assert response.status_code == 200
        print(f'{response.json["rate_status"]} page {elapsed * 1000:.1f} ms')
        return response.json

    assert page()['rate_status'] == 'not_needed'
    assert store.reads == provider.attempts == 0
    row.currency = 'EUR'
    db.session.commit()
    try:
        result = page()
        assert provider.started.wait(1)
        assert cache._worker.is_alive() and not provider.release.is_set()
        assert (result['total_cost'], result['rate_status']) == (total, status)
        if status == 'stale':
            assert datetime.fromisoformat(result['rates_as_of']).timestamp() == NOW - age
        else:
            assert result['rates_as_of'] is None
        assert page()['rate_status'] == status
        assert provider.attempts == 1
    finally:
        provider.release.set()
        cache.wait_for_refresh(2)
    recovered = page()
    assert (recovered['total_cost'], recovered['rate_status']) == (80, 'fresh')
    assert datetime.fromisoformat(recovered['rates_as_of']).timestamp() == NOW
    assert provider.attempts == 1


def test_failure_keeps_original_age_then_expires_and_retries():
    now = [NOW]
    provider = DelayedProvider()
    provider.fail = True
    store = Store(NOW - MAX_AGE + 1)
    cache = RateCache(provider, store, lambda: now[0])
    original = store.get(CACHE_KEY)
    try:
        assert cache.read().status == 'stale'
        assert provider.started.wait(1)
        assert cache.read().get('GBP') == .83
    finally:
        provider.release.set()
        cache.wait_for_refresh(2)
    assert store.get(CACHE_KEY) == original
    now[0] += RETRY_SECONDS - 1
    assert cache.read().status == 'fallback'
    assert provider.attempts == 1 and cache._worker is None
    provider.fail = False
    now[0] += 1
    store.data.pop(LEASE_KEY)  # simulate Redis expiry
    assert cache.read().status == 'fallback'
    cache.wait_for_refresh(2)
    assert cache.read().get('GBP') == .8 and provider.attempts == 2


@pytest.mark.parametrize('shared', [False, True])
def test_concurrent_readers_share_one_refresh(shared):
    provider = DelayedProvider()
    store = Store() if shared else None
    caches = [RateCache(provider, store) for _ in range(6 if shared else 1)]
    barrier = threading.Barrier(12, timeout=3)

    def read(i):
        barrier.wait()
        return caches[i % len(caches)].read().status

    try:
        with ThreadPoolExecutor(12) as pool:
            assert list(pool.map(read, range(12))) == ['fallback'] * 12
        assert provider.started.wait(1)
    finally:
        provider.release.set()
        for cache in caches:
            cache.wait_for_refresh(2)
    assert all(cache.read().status == 'fresh' for cache in caches)
    assert provider.attempts == 1


def test_request_keeps_snapshot_even_if_refresh_finishes(app):
    provider = DelayedProvider()
    cache = RateCache(provider)
    app.extensions['exchange_rates'] = cache
    with app.test_request_context():
        rates = currency.get_rates_cached(app)
        try:
            assert rates.get('GBP') == .86
        finally:
            provider.release.set()
            cache.wait_for_refresh(2)
        assert currency.get_rates_cached(app).get('USD') == 1.08
        assert currency.rate_metadata(rates, fx_applied=True)['rate_status'] == 'fallback'
    with app.test_request_context():
        assert currency.get_rates_cached(app).get('USD') == 2


def test_failed_redis_still_refreshes_locally():
    class Offline:
        def get(self, key):
            raise redis.ConnectionError()

        def set(self, *args, **kwargs):
            raise redis.TimeoutError()

    cache = RateCache(lambda: {'GBP': .79}, Offline())
    assert cache.read().status == 'fallback'
    cache.wait_for_refresh(2)
    assert cache.read().get('GBP') == .79


def test_lease_expiry_blocks_late_result():
    store = Store()
    def superseded():
        store.data[LEASE_KEY] = 'different worker'
        store.data[CACHE_KEY] = json.dumps({'fetched_at': NOW, 'rates': {'GBP': .81}})
        return {'GBP': .70}

    cache = RateCache(superseded, store, lambda: NOW)
    cache.read()
    cache.wait_for_refresh(2)
    assert cache.read().get('GBP') == .81


@pytest.mark.parametrize('bad', [None, {}, {'GBP': False}, {'EUR': 1}, {'GBP': -5},
                                 {'GBP': 0}, {'GBP': float('nan')}, {'GBP': 1e100}, {'wrong': 1}])
def test_invalid_provider_never_replaces_stale_snapshot(bad):
    store = Store(NOW - FRESH_SECONDS)
    cache = RateCache(lambda: bad, store, lambda: NOW)
    assert cache.read().status == 'stale'
    cache.wait_for_refresh(2)
    assert cache.read().status == 'stale' and cache.read().get('GBP') == .83


def test_corrupt_shared_cache_and_wrong_provider_base_are_not_fresh(monkeypatch):
    class Response:
        def raise_for_status(self):
            pass

        def json(self):
            return {'base': 'USD', 'rates': {'GBP': .77}}

    monkeypatch.setattr(fuel_price_service.requests, 'get', lambda *args, **kwargs: Response())
    store = Store()
    store.data[CACHE_KEY] = 'invalid'
    cache = RateCache(fuel_price_service.fetch_eur_rates, store)
    assert cache.read().status == 'fallback'
    cache.wait_for_refresh(2)
    assert cache.read().status == 'fallback' and store.get(CACHE_KEY) == 'invalid'
