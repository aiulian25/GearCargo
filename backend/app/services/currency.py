"""Display conversions use one lazy EUR-based snapshot per request or report."""

from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

from flask import has_request_context, request

from app.services.exchange_rates import MAX_RATE, MIN_RATE, rate_cache

BASE_CURRENCY = 'EUR'


class _LazyRates:
    """Do not even read Redis for a same-currency, empty or zero total."""

    def __init__(self, app):
        self.app = app
        self.snapshot = None

    def get(self, currency, default=None):
        if self.snapshot is None:
            self.snapshot = rate_cache(self.app).read()
        return self.snapshot.get(currency, default)


def get_rates_cached(app):
    if has_request_context():
        # Multiple sections of one response must agree even if a refresh finishes.
        return request.environ.setdefault('gearcargo.rates', _LazyRates(app))
    return _LazyRates(app)


def rate_metadata(rates, *, converted=True, fx_applied=False):
    """Reading the label must never trigger the lookup. Missing takes precedence."""
    snapshot = getattr(rates, 'snapshot', rates)
    if not converted:
        status = 'missing'
    elif not fx_applied:
        status = 'not_needed'
    else:
        # Explicit rate dictionaries (e.g. the fixed benchmark) have no fetch time.
        status = getattr(snapshot, 'status', 'fresh' if snapshot is not None else 'missing')
    stamp = getattr(snapshot, 'fetched_at', None) if fx_applied else None
    return {
        'rate_status': status,
        'rates_as_of': datetime.fromtimestamp(stamp, timezone.utc).isoformat() if stamp is not None else None,
    }


def _rate(rates, currency):
    if currency == BASE_CURRENCY:
        return Decimal(1)
    try:
        rate = Decimal(str(rates.get(currency))) if rates is not None else None
    except (InvalidOperation, ValueError):
        return None
    return rate if rate is not None and rate.is_finite() and MIN_RATE <= rate <= MAX_RATE else None


def _exchange(amount, source, target, rates):
    source = (source or '').upper()
    target = (target or '').upper()
    if not amount:
        return amount
    if not source or not target:
        return None
    if source == target:
        return amount
    src, dst = _rate(rates, source), _rate(rates, target)
    return amount / src * dst if src and dst else None


def money(value):
    return Decimal(str(value or 0)).quantize(Decimal('.01'), rounding=ROUND_HALF_UP)


def convert(amount, source, target, rates):
    """Round each recorded cost to cents before aggregation, as in the ledger."""
    value = _exchange(money(amount), source, target, rates)
    return money(value) if value is not None else None


def to_display(amount, from_ccy, to_ccy, rates):
    """Unrounded unit prices. Only use the returned value when ok is True."""
    value = _exchange(Decimal(str(amount or 0)), from_ccy, to_ccy, rates)
    if value is None:
        return float(amount or 0), False
    return float(value), True


def sum_to_display(pairs, to_ccy, rates, *, unconverted=None):
    """Sum only convertible amounts and flag any excluded nonzero amount."""
    to_ccy = (to_ccy or BASE_CURRENCY).upper()
    total = Decimal(0)
    converted = True
    fx_applied = False
    for ccy, amount in pairs:
        value = convert(amount, ccy, to_ccy, rates)
        if ccy and ccy.upper() != to_ccy and amount:
            fx_applied = True
        if value is None:
            converted = False
            if unconverted is not None:
                key = (ccy or 'UNKNOWN').upper()
                unconverted[key] = float(money(unconverted.get(key)) + money(amount))
        else:
            total += value
    return float(total), converted, fx_applied
