"""Shared dated operating costs. Insurance rows are scheduled estimates, not payments.

Inclusive dates, capped at UTC today. Purchase cost is separate from operating
cost. Conversion uses the current rate snapshot, never historical exchange rates.
Unknown currencies/rates are excluded from numeric subtotals and disclosed.
"""
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal, ROUND_HALF_UP
from dateutil.relativedelta import relativedelta
from sqlalchemy import case, func, or_, select, type_coerce
from sqlalchemy.orm import selectin_polymorphic

from app import db
from app.models import (Entry, FuelEntry, ServiceEntry, RepairEntry, TaxEntry,
                        ParkingEntry, ConsumableEntry, InsurancePolicy)
from app.utils.entryparse import EARLIEST_DATE
from app.utils.timeutils import utc_today

CATEGORIES = ('fuel', 'service', 'repair', 'tax', 'parking', 'consumable', 'insurance')
BASIS = 'recorded_expenses_plus_scheduled_insurance'
BASIS_LABEL = ('Recorded expenses plus scheduled insurance estimates through the as-of date; '
               'purchase price excluded. Insurance payments are not verified.')


@dataclass(frozen=True)
class Expense:
    date: date
    category: str
    amount: Decimal
    currency: str | None
    source: object


def as_date(value):
    return value.date() if isinstance(value, datetime) else value


def money(value):
    return Decimal(str(value or 0)).quantize(Decimal('.01'), rounding=ROUND_HALF_UP)


def convert(amount, source, target, rates):
    """Return rounded display amount or None; never sum unlike currencies."""
    amount = money(amount)
    source = (source or '').upper()
    target = target.upper()
    if not amount or source == target:
        return amount
    def rate(ccy):
        try:
            result = Decimal(str(1 if ccy == 'EUR' else rates.get(ccy)))
            return result if result.is_finite() and result > 0 else None
        except Exception:
            return None
    src, dst = rate(source), rate(target)
    return money(amount / src * dst) if src and dst else None


def scheduled_dates(policy, start, end):
    """Anniversaries anchored to the original day (Jan 31 -> Feb 28 -> Mar 31).

    Stored coverage end is inclusive, including a cancellation's stored end date.
    Status is never evidence of payment; no implicit renewal is projected.
    Legacy blank/unknown frequencies follow the existing annual fallback.
    No instalment before EARLIEST_DATE is counted (audit L-3): a policy stored with
    an implausible start would otherwise walk every month since year 1.
    """
    if not policy.start_date or not policy.end_date:
        return
    start = max(start, EARLIEST_DATE)
    first, last = policy.start_date, min(policy.end_date, end)
    if first > last:
        return
    if policy.payment_frequency == 'one_time':
        if start <= first <= last:
            yield first
        return
    step = {'monthly': 1, 'quarterly': 3, 'semi-annual': 6, 'semi_annual': 6}.get(policy.payment_frequency, 12)
    offset = max(0, ((start.year - first.year) * 12 + start.month - first.month) // step)
    while True:
        try:
            occurrence = first + relativedelta(months=offset * step)
        except (ValueError, OverflowError):
            break
        if occurrence > last:
            break
        if occurrence >= start:
            yield occurrence
        offset += 1


def load_expenses(vehicle_ids, start=None, end=None):
    start = as_date(start) or date.min
    end = min(as_date(end) or utc_today(), utc_today())
    if not vehicle_ids or start > end:
        return []
    entries = Entry.query.options(selectin_polymorphic(Entry, [FuelEntry, ServiceEntry,
        RepairEntry, TaxEntry, ParkingEntry, ConsumableEntry])).filter(
        Entry.vehicle_id.in_(vehicle_ids), Entry.date >= start, Entry.date <= end,
        Entry.type.in_(CATEGORIES[:-1])).order_by(Entry.date, Entry.id).all()
    rows = [Expense(e.date, e.type, money(e.total_price if isinstance(e, FuelEntry)
        and e.total_price is not None else e.amount), e.currency, e) for e in entries]
    rows.extend(_insurance_rows(vehicle_ids, start, end))
    return sorted(rows, key=lambda row: (row.date, row.category, row.source.id))


def _insurance_rows(vehicle_ids, start, end):
    policies = InsurancePolicy.query.filter(InsurancePolicy.vehicle_id.in_(vehicle_ids),
        InsurancePolicy.start_date <= end, InsurancePolicy.end_date >= start).all()
    return [Expense(d, 'insurance', money(policy.premium), policy.currency, policy)
            for policy in policies for d in scheduled_dates(policy, start, end)]


class _Sums:
    """The totals aggregate() reports, fed one expense row, or one group of same-currency rows, at a time."""

    def __init__(self, currency):
        self.currency = currency
        self.totals = {key: Decimal(0) for key in CATEGORIES}
        self.counts = {key: 0 for key in CATEGORIES}
        self.missing = {}
        self.monthly = {}
        self.fx_applied = False

    def add(self, month, category, amount, source_currency, value, rows=1, nonzero_rows=None):
        """`value` is `amount` in the display currency, or None when it cannot be converted."""
        nonzero = bool(amount) if nonzero_rows is None else nonzero_rows > 0
        self.counts[category] += rows
        bucket = self.monthly.setdefault(month, {key: Decimal(0) for key in CATEGORIES})
        self.fx_applied |= nonzero and source_currency != self.currency
        if value is None:
            ccy = source_currency or 'UNKNOWN'
            self.missing[ccy] = self.missing.get(ccy, Decimal(0)) + amount
            return
        self.totals[category] += value
        bucket[category] += value

    def result(self, start, end):
        totals, counts, currency = dict(self.totals), dict(self.counts), self.currency
        recorded = sum(v for k, v in totals.items() if k != 'insurance')
        totals['grand_total'] = sum(totals.values())
        counts['total'] = sum(counts.values())
        return {
            'basis': BASIS, 'basis_label': BASIS_LABEL,
            'start_date': start.isoformat() if start != date.min else None,
            'end_date': end.isoformat(), 'as_of': utc_today().isoformat(),
            'display_currency': currency, 'currency': currency,
            'converted': not self.missing, 'fx_applied': self.fx_applied,
            'unconverted': {k: float(v) for k, v in self.missing.items()},
            'totals': {k: float(v) for k, v in totals.items()}, 'entry_counts': counts,
            'recorded_total': float(recorded), 'insurance_estimate': float(totals['insurance']),
            'monthly': [{'month': key, 'total': float(sum(values.values())),
                         'breakdown': {k: float(v) for k, v in values.items()}}
                        for key, values in sorted(self.monthly.items())],
        }


def aggregate(rows, currency, rates, start=None, end=None):
    start = as_date(start) or date.min
    end = min(as_date(end) or utc_today(), utc_today())
    sums = _Sums(currency)
    for row in rows:
        if start <= row.date <= end:
            sums.add(row.date.strftime('%Y-%m'), row.category, row.amount, row.currency,
                     convert(row.amount, row.currency, currency, rates))
    return sums.result(start, end)


def summarize_expenses(vehicle_ids, currency, rates, start=None, end=None):
    """What aggregate(load_expenses(vehicle_ids, start, end), currency, rates, start, end) returns, without
    loading every entry (audit M-10).

    Entries already in the display currency are summed in SQL by category and month: they are stored to the
    cent, so the sum equals the sum of the rounded rows. Entries in another currency, or in none, keep the
    per-row conversion and rounding of aggregate(), and so do the scheduled insurance premiums.
    """
    start = as_date(start) or date.min
    end = min(as_date(end) or utc_today(), utc_today())
    sums = _Sums(currency)
    if not vehicle_ids or start > end:
        return sums.result(start, end)
    entries, fuel = Entry.__table__, FuelEntry.__table__
    amount = type_coerce(case((entries.c.type == 'fuel', func.coalesce(fuel.c.total_price, entries.c.amount)),
                              else_=entries.c.amount), entries.c.amount.type)
    joined = entries.outerjoin(fuel, fuel.c.id == entries.c.id)
    in_period = (entries.c.vehicle_id.in_(vehicle_ids), entries.c.date >= start, entries.c.date <= end,
                 entries.c.type.in_(CATEGORIES[:-1]))
    in_display_currency = func.upper(entries.c.currency) == currency.upper()
    year, month = func.extract('year', entries.c.date), func.extract('month', entries.c.date)
    groups = db.session.execute(
        select(entries.c.type, year, month, entries.c.currency, func.sum(amount), func.count(),
               func.sum(case((amount != 0, 1), else_=0)))
        .select_from(joined).where(*in_period, in_display_currency)
        .group_by(entries.c.type, year, month, entries.c.currency))
    for category, entry_year, entry_month, entry_currency, total, rows, nonzero_rows in groups:
        total = money(total)
        sums.add(f'{int(entry_year):04d}-{int(entry_month):02d}', category, total, entry_currency, total,
                 rows, nonzero_rows)
    others = db.session.execute(
        select(entries.c.type, entries.c.date, amount, entries.c.currency)
        .select_from(joined).where(*in_period, or_(entries.c.currency.is_(None), ~in_display_currency)))
    for category, day, value, entry_currency in others:
        value = money(value)
        sums.add(day.strftime('%Y-%m'), category, value, entry_currency,
                 convert(value, entry_currency, currency, rates))
    for row in _insurance_rows(vehicle_ids, start, end):
        sums.add(row.date.strftime('%Y-%m'), row.category, row.amount, row.currency,
                 convert(row.amount, row.currency, currency, rates))
    return sums.result(start, end)


def lifetime_cost_per_distance(vehicle_id, currency, rates, today):
    """Every expense through today over the odometer span: the one lifetime figure Charts and Health both show.

    The span is the highest minus the lowest positive reading through today, in the vehicle's own unit, so a reading
    that goes backwards adds no distance. Returns (ledger, span, cost per distance); the cost per distance is None
    without a span or while an amount is left unconverted.
    """
    ledger = summarize_expenses([vehicle_id], currency, rates, end=today)
    lowest, highest = db.session.query(func.min(Entry.odometer), func.max(Entry.odometer)).filter(
        Entry.vehicle_id == vehicle_id, Entry.odometer > 0, Entry.date <= today).one()
    span = highest - lowest if highest is not None else 0
    if span <= 0 or not ledger['converted']:
        return ledger, span, None
    return ledger, span, round(ledger['totals']['grand_total'] / span, 4)


def annualized_total(policies, currency, rates, today=None):
    today = today or utc_today()
    rows = [Expense(today, 'insurance', money(p.annualized_premium), p.currency, p)
            for p in policies if p.status == 'active' and p.start_date <= today <= p.end_date]
    return aggregate(rows, currency, rates)
