"""One last-good EUR snapshot, refreshed outside request threads.

The old two caches could contain undated fallback values. Only successful
provider responses belong in this versioned cache. Age is measured from the
original fetch even after a Redis read or a failed refresh.
"""

import json
import logging
import threading
import time
from dataclasses import dataclass
from uuid import uuid4

import redis

# Bound both legs of the EUR pivot so even a malformed feed cannot
# overflow cent rounding for an otherwise valid recorded amount.
MIN_RATE, MAX_RATE = 1e-6, 1e6
FRESH_SECONDS = 24 * 3600
MAX_AGE = 7 * FRESH_SECONDS
RETRY_SECONDS = 60
CACHE_KEY = 'extcache:currency_rates_eur:v2'
LEASE_KEY = CACHE_KEY + ':refresh'
log = logging.getLogger(__name__)


@dataclass(frozen=True)
class RateSnapshot:
    rates: dict
    status: str
    fetched_at: float | None = None

    def get(self, currency, default=None):
        return self.rates.get(currency, default)


def _validated(rates):
    """Reject bad feeds rather than replacing a usable snapshot with one."""
    if not isinstance(rates, dict) or not rates:
        raise ValueError('Empty exchange rates')
    for code, value in rates.items():
        if (not isinstance(code, str) or len(code) != 3 or not code.isascii()
                or not code.isalpha() or not code.isupper()
                or type(value) not in (int, float) or not MIN_RATE <= value <= MAX_RATE
                or (code == 'EUR' and value != 1)):
            raise ValueError('Invalid exchange rate')
    if rates.keys() == {'EUR'}:
        raise ValueError('Missing exchange rates')
    return rates


class RateCache:
    def __init__(self, provider, store=None, clock=time.time):
        self.provider = provider
        self.store = store
        self.clock = clock
        self._last = None
        self._lock = threading.Lock()
        self._worker = None
        self._retry_at = 0

    def _shared(self):
        if self.store is None:
            return None
        try:
            raw = self.store.get(CACHE_KEY)
            if raw:
                data = json.loads(raw)
                stamp = data['fetched_at']
                if type(stamp) in (int, float) and 0 <= self.clock() - stamp < MAX_AGE:
                    return RateSnapshot(_validated(data['rates']), 'fresh', stamp)
        except (redis.RedisError, KeyError, TypeError, ValueError, OverflowError):
            log.debug('Exchange rate cache unavailable or invalid')
        return None

    def read(self):
        from app.services.fuel_price_service import _EUR_RATES_FALLBACK

        now = self.clock()
        last = self._last
        if last and 0 <= now - last.fetched_at < FRESH_SECONDS:
            return last
        shared = self._shared()
        with self._lock:
            last = self._last
            now = self.clock()
            if shared and (not last or last.fetched_at > now or shared.fetched_at > last.fetched_at):
                last = self._last = shared
            if last and 0 <= now - last.fetched_at < FRESH_SECONDS:
                return last
            if self.provider is not None and self._worker is None and now >= self._retry_at:
                self._worker = threading.Thread(target=self._refresh, daemon=True, name='exchange-rates')
                try:
                    self._worker.start()
                except RuntimeError:
                    self._worker = None
                    self._retry_at = now + RETRY_SECONDS
                    log.warning('Could not start exchange rate refresh')
            if last and 0 <= now - last.fetched_at < MAX_AGE:
                return RateSnapshot(last.rates, 'stale', last.fetched_at)
            return RateSnapshot(_EUR_RATES_FALLBACK, 'fallback')

    def wait_for_refresh(self, timeout):
        """For scheduled jobs only. Page reads never wait for the worker."""
        worker = self._worker
        if worker is not None:
            worker.join(timeout)

    def _refresh(self):
        # No request, Flask context or database session is passed to the worker.
        store = self.store
        owner = uuid4().hex
        try:
            if store is not None:
                try:
                    # Leave the short lease to expire, including on failure. Other
                    # workers can still see a successful refresh immediately.
                    if not store.set(LEASE_KEY, owner, nx=True, ex=RETRY_SECONDS):
                        return
                    shared = self._shared()
                    if shared and self.clock() - shared.fetched_at < FRESH_SECONDS:
                        with self._lock:
                            self._last = shared
                        return
                except redis.RedisError:
                    store = None  # Redis outage: still coalesce within this worker.
            rates = _validated(self.provider())
            stamp = self.clock()
            if store is not None:
                try:
                    # A suspended worker must not replace a newer owner's rates.
                    if not store.eval(
                        "if redis.call('get', KEYS[1]) == ARGV[1] then "
                        "return redis.call('setex', KEYS[2], ARGV[2], ARGV[3]) end",
                        2, LEASE_KEY, CACHE_KEY, owner, MAX_AGE,
                        json.dumps({'fetched_at': stamp, 'rates': rates}),
                    ):
                        return
                except redis.RedisError:
                    log.debug('Could not share exchange rates')
            with self._lock:
                self._last = RateSnapshot(rates, 'fresh', stamp)
        except Exception as exc:
            log.warning('Exchange rate refresh failed (%s)', type(exc).__name__)
        finally:
            with self._lock:
                self._retry_at = self.clock() + RETRY_SECONDS
                self._worker = None


def rate_cache(app):
    from app.services.fuel_price_service import fetch_eur_rates

    if 'exchange_rates' not in app.extensions:
        url = app.config.get('REDIS_URL')
        store = None
        if url and url != 'memory://':
            try:
                store = redis.from_url(url, socket_timeout=0.1, socket_connect_timeout=0.1)
            except (redis.RedisError, ValueError):
                log.warning('Exchange rate cache unavailable')
        app.extensions.setdefault('exchange_rates', RateCache(fetch_eur_rates, store))
    return app.extensions['exchange_rates']
