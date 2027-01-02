"""
GearCargo - External API Routes (Fuel Prices)

Exchange rates have a separate last-good snapshot in services.exchange_rates.
This generic synchronous cache cannot distinguish estimates from provider data.
"""

import json
import threading
from collections import OrderedDict
from datetime import datetime, timedelta, timezone

import requests
from flask import Blueprint, request, jsonify, current_app

from app.routes.auth import token_required
from app.services import request_spacing
from app.utils.timeutils import utc_today

external_bp = Blueprint('external', __name__)

CACHE_DURATION = timedelta(minutes=30)

# Label when no place name is known and EU_COUNTRY_NAMES has none (UK/GB).
_DEFAULT_LOCATION_NAME = 'United Kingdom'

# S10: external-API response cache.
#
# Previously this was a plain module-level dict keyed by rounded lat/lon, which
# (a) grew without bound as users queried distinct coordinates (a slow memory
# leak) and (b) was per-worker (cross-worker inconsistency). It is now backed by
# Redis (shared across workers, evicted by TTL) with a BOUNDED in-process
# LRU+TTL fallback used only when Redis is unavailable.
#
# Entries are retained for up to _STALE_TTL_SECONDS so a cached value can still
# be served stale if the upstream API later fails (preserving the original
# stale-on-error resilience), while freshness is judged against the caller's
# cache_duration via an embedded timestamp.
_REDIS_PREFIX = 'extcache:'
_STALE_TTL_SECONDS = 24 * 3600          # keep up to 24h for stale-on-error
_FALLBACK_MAX_ENTRIES = 256             # hard cap on the in-process fallback
_fallback_cache = OrderedDict()         # key -> (data, timestamp)
_fallback_lock = threading.Lock()


def _get_redis():
    """Return the shared app Redis client, or None. Imported lazily because the
    module-level `redis_client` is only populated once create_app() has run."""
    try:
        from app import redis_client
        return redis_client
    except Exception:
        return None


def _store_get(key):
    """Return (data, timestamp) for *key*, or None. Redis preferred, else the
    bounded in-process fallback."""
    rc = _get_redis()
    if rc is not None:
        try:
            raw = rc.get(_REDIS_PREFIX + key)
            if raw:
                env = json.loads(raw)
                return env['data'], datetime.fromisoformat(env['ts'])
        except Exception as e:
            current_app.logger.debug(f"extcache redis get failed for {key}: {e}")
        return None
    with _fallback_lock:
        item = _fallback_cache.get(key)
        if item is not None:
            _fallback_cache.move_to_end(key)  # LRU touch
        return item


def _store_set(key, data, timestamp):
    """Persist (data, timestamp). Redis (TTL-evicted) preferred; otherwise the
    in-process fallback, which is capped at _FALLBACK_MAX_ENTRIES (LRU eviction)
    so distinct coordinates can never grow memory without bound."""
    rc = _get_redis()
    if rc is not None:
        try:
            rc.setex(
                _REDIS_PREFIX + key,
                _STALE_TTL_SECONDS,
                json.dumps({'data': data, 'ts': timestamp.isoformat()}),
            )
        except Exception as e:
            current_app.logger.debug(f"extcache redis set failed for {key}: {e}")
        return
    with _fallback_lock:
        _fallback_cache[key] = (data, timestamp)
        _fallback_cache.move_to_end(key)
        while len(_fallback_cache) > _FALLBACK_MAX_ENTRIES:
            _fallback_cache.popitem(last=False)  # evict least-recently-used


def get_cached(key, fetch_func, cache_duration=CACHE_DURATION):
    """Return cached data for *key*, fetching via *fetch_func* on miss/expiry.

    Bounded + cross-worker (Redis) cache. On upstream fetch failure, returns the
    last cached value (even if stale) when one is still retained, else None.
    """
    now = datetime.now(timezone.utc)

    cached = _store_get(key)
    if cached is not None:
        data, timestamp = cached
        if now - timestamp < cache_duration:
            return data  # still fresh

    try:
        data = fetch_func()
        _store_set(key, data, now)
        return data
    except Exception as e:
        current_app.logger.error(f"Cache fetch error for {key}: {e}")
        # Return stale data if we still have any retained.
        return cached[0] if cached is not None else None


# A forced refresh downloads again from GOV.UK or the EU bulletin. Both publish weekly, so one
# forced download a day per country is enough; the other requests get the stored prices.
FORCED_REFRESH_INTERVAL = timedelta(days=1)
_FORCED_REFRESH_KEY = 'fuel_prices_forced_{country}'


def _claim_forced_refresh(country):
    """True for the first forced refresh of *country* in FORCED_REFRESH_INTERVAL, which it then claims."""
    key = _FORCED_REFRESH_KEY.format(country=country)
    now = datetime.now(timezone.utc)
    last_claim = _store_get(key)
    if last_claim is not None and now - last_claim[1] < FORCED_REFRESH_INTERVAL:
        return False
    _store_set(key, True, now)
    return True


NOT_FOUND = 404
LATITUDE_LIMIT = 90
LONGITUDE_LIMIT = 180


def is_coordinate_pair(lat, lon):
    import math
    if lat is None or lon is None or not (math.isfinite(lat) and math.isfinite(lon)):
        return False
    return abs(lat) <= LATITUDE_LIMIT and abs(lon) <= LONGITUDE_LIMIT

@external_bp.route('/fuel-prices', methods=['GET'])
@token_required
def get_fuel_prices(current_user):
    """Get fuel prices from live government data sources.

    Data sources:
    - UK: https://www.gov.uk/government/statistics/weekly-road-fuel-prices
    - EU: https://energy.ec.europa.eu/data-and-analysis/weekly-oil-bulletin_en

    Prices are national averages updated weekly (typically Monday).
    force_refresh=true bypasses the cache and fetches live data, once a day per
    country; further forced requests that day get the stored prices.

    With lat/lon, one Nominatim reverse lookup supplies both the country and
    the place name (the browser never calls a geocoder); country_detected says
    whether it did. The query-string country and location are the fallbacks,
    and the country's name labels a request that has neither.
    """
    from app.services.fuel_price_service import ESTIMATED_KEY, EU_COUNTRY_NAMES, GRADES, get_prices, supports_country

    country = request.args.get('country', 'UK').upper()
    location = request.args.get('location')
    lat = request.args.get('lat', type=float)
    lon = request.args.get('lon', type=float)
    refresh_requested = request.args.get('force_refresh', 'false').lower() == 'true'

    # A complete pair in range is looked up; zero is a real axis (FIX-072).
    place = reverse_geocode(lat, lon, current_user.language) if is_coordinate_pair(lat, lon) else {}
    country = place.get('country') or country
    location = place.get('location') or location or EU_COUNTRY_NAMES.get(country, _DEFAULT_LOCATION_NAME)

    if not supports_country(country):
        return jsonify({'error': 'No fuel prices are published for this country', 'status': 'unsupported',
                        'country': country}), NOT_FOUND

    # The version names the answer's shape: entries cached before estimates were named are not reused.
    cache_key = f"fuel_prices_v2_{country}"
    force_refresh = refresh_requested and _claim_forced_refresh(country)

    # On force refresh, invalidate the route-level cache (Redis entry and the
    # in-process fallback) so get_cached must call the service again (F20 —
    # this previously referenced a deleted `_cache` dict and 500'd).
    if force_refresh:
        rc = _get_redis()
        if rc is not None:
            try:
                rc.delete(_REDIS_PREFIX + cache_key)
            except Exception as e:
                current_app.logger.debug(f"extcache redis delete failed for {cache_key}: {e}")
        with _fallback_lock:
            _fallback_cache.pop(cache_key, None)

    def fetch_fuel_prices():
        return get_prices(country, current_app._get_current_object(), force=force_refresh)

    # In-memory cache (30 min) backed by Redis (7 days) + live API in the service
    prices = get_cached(cache_key, fetch_fuel_prices, CACHE_DURATION)

    if not prices:
        return jsonify({'error': 'Fuel price service unavailable'}), 503

    return jsonify({
        'location': location,
        'country': country,
        'country_detected': bool(place.get('country')),
        'currency': prices.get('currency', '£'),
        'currency_code': prices.get('currency_code', 'GBP'),
        'prices': {
            'diesel': prices.get('diesel'),
            'petrol': prices.get('petrol'),
            'lpg': prices.get('lpg'),
            'premium': prices.get('premium'),
        },
        'source': prices.get('source', 'EU Weekly Oil Bulletin'),
        'last_update': prices.get('last_update'),
        # Grades shown from the fixed baseline rather than a publication; all of them for baseline data.
        'estimated': list(GRADES) if prices.get('baseline') else prices.get(ESTIMATED_KEY, []),
        # F20 — machine-readable freshness markers set by the service.
        'stale': bool(prices.get('stale')),
        'baseline': bool(prices.get('baseline')),
        'fetched_at': datetime.now(timezone.utc).isoformat()
    })


@external_bp.route('/fuel-prices/history', methods=['GET'])
@token_required
def get_fuel_price_history(current_user):
    """Stored weekly national price points for one country (F25).

    Accrues automatically from the Monday refresh job — zero external calls
    here. ?country= (default UK), ?weeks= (default 12, clamped 1..52).
    """
    from app.models import FuelPriceHistory

    country = (request.args.get('country') or 'UK').strip().upper()[:2]
    weeks = request.args.get('weeks', 12, type=int) or 12
    weeks = max(1, min(52, weeks))
    cutoff = utc_today() - timedelta(weeks=weeks)

    rows = (
        FuelPriceHistory.query
        .filter(FuelPriceHistory.country == country,
                FuelPriceHistory.price_date >= cutoff)
        .order_by(FuelPriceHistory.price_date.asc())
        .all()
    )
    return jsonify({
        'country': country,
        'weeks': weeks,
        'points': [r.to_dict() for r in rows],
    })


# Nominatim Usage Policy: max 1 request/second, descriptive User-Agent required.
# See: https://operations.osmfoundation.org/policies/nominatim/
_NOMINATIM_REVERSE_URL = 'https://nominatim.openstreetmap.org/reverse'
_NOMINATIM_USER_AGENT = 'GearCargo/1.0 (https://github.com/gearcargo; gearcargo-app@proton.me)'
_NOMINATIM_THROTTLE_KEY = 'nominatim_throttle'
_NOMINATIM_MIN_INTERVAL_MS = 1100  # 1.1 s — slightly above the 1 req/s policy limit
_NOMINATIM_TIMEOUT_SECONDS = 5
# Nominatim address fields, most to least specific; the first present one names the place.
_PLACE_NAME_FIELDS = ('suburb', 'hamlet', 'village', 'town', 'city', 'municipality', 'district', 'county', 'state')


def _place_name(address):
    """'Westminster, United Kingdom' from a Nominatim address, or None."""
    locality = next((address[field] for field in _PLACE_NAME_FIELDS if address.get(field)), None)
    return ', '.join(part for part in (locality, address.get('country')) if part) or None


def _claim_nominatim_request():
    """True for the one request that may go to Nominatim in each interval, across workers."""
    redis_client = _get_redis()
    if redis_client is None:
        # Audit N-08: with no Redis client nothing spaced the requests. The shared state folder does then.
        return request_spacing.claim(_NOMINATIM_THROTTLE_KEY, _NOMINATIM_MIN_INTERVAL_MS)
    # SET NX with automatic expiry — acts as a cross-worker throttle
    return bool(redis_client.set(_NOMINATIM_THROTTLE_KEY, 1, px=_NOMINATIM_MIN_INTERVAL_MS, nx=True))


def reverse_geocode(lat, lon, language):
    """Return {'country': 'GB', 'location': 'Westminster, United Kingdom'} from one lookup.

    Place names come back in *language*, the account's UI language.

    Complies with the Nominatim Usage Policy (max 1 req/s) by claiming a
    short-lived slot before each request: a Redis lock, or the shared state
    folder when there is no Redis client.  If the slot is already held by
    another worker, cannot be claimed, or the lookup fails, {} is returned so
    the caller keeps the client's country and location.
    """
    try:
        if not _claim_nominatim_request():
            current_app.logger.debug('Nominatim throttle active — skipping reverse-geocode request')
            return {}

        # S07: pass query params via `params=` rather than f-string interpolation.
        # lat/lon are already coerced to float by the caller, but letting requests
        # build and url-encode the query string is correct-by-construction and
        # prevents any future caller from injecting into the URL.
        response = requests.get(
            _NOMINATIM_REVERSE_URL,
            params={'lat': lat, 'lon': lon, 'format': 'json', 'accept-language': language},
            headers={'User-Agent': _NOMINATIM_USER_AGENT},
            timeout=_NOMINATIM_TIMEOUT_SECONDS,
        )
        if response.status_code != requests.codes.ok:
            return {}
        address = response.json().get('address', {})
        return {'country': address.get('country_code', '').upper() or None, 'location': _place_name(address)}
    except Exception as error:
        # Class name only: requests' messages repeat the URL, coordinates included.
        current_app.logger.warning(f'Reverse geocoding failed: {type(error).__name__}')
        return {}
