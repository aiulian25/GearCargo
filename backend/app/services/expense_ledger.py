"""Shared dated operating costs. Insurance rows are scheduled estimates, not payments.

Inclusive dates, capped at UTC today. Purchase cost is separate from operating
cost. Conversion uses the current rate snapshot, never historical exchange rates.
Unknown fuel or charging prices and missing conversions are excluded and disclosed separately.
"""
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from dateutil.relativedelta import relativedelta
from sqlalchemy import and_, case, func, or_, select, type_coerce
from sqlalchemy.orm import load_only, selectin_polymorphic

from app import db
from app.models import (Entry, Vehicle, FuelEntry, ServiceEntry, RepairEntry, TaxEntry,
                        ParkingEntry, ConsumableEntry, ChargingEntry, InsurancePolicy)
from app.services.currency import convert, money, rate_metadata
from app.utils.entryparse import EARLIEST_DATE
from app.utils.timeutils import utc_today

ENTRY_MODELS = (FuelEntry, ServiceEntry, RepairEntry, TaxEntry, ParkingEntry, ConsumableEntry, ChargingEntry)
CATEGORIES = tuple(model.__mapper__.polymorphic_identity for model in ENTRY_MODELS) + ('insurance',)
# The caller selects permitted vehicles. Ignore any legacy rows whose own
# account differs from that of the selected vehicle, just as detail pages do.
ENTRY_OWNER = and_(Vehicle.id == Entry.vehicle_id, Vehicle.user_id == Entry.user_id)
BASIS = 'recorded_expenses_plus_scheduled_insurance'
BASIS_LABEL = ('Recorded expenses plus scheduled insurance estimates through the as-of date; '
               'purchase price excluded. Insurance payments are not verified.')


@dataclass(frozen=True)
class Expense:
    date: date
    category: str
    amount: Decimal | None
    currency: str | None
    source: object


def as_date(value):
    return value.date() if isinstance(value, datetime) else value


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


def load_entry_subtypes():
    """Load subclass fields in one batch per type present in the entry result."""
    return selectin_polymorphic(Entry, ENTRY_MODELS)


def recorded_amount(entry):
    """Charging writes and restores resolve the bill or tariff plus fee once.

    Read the stored amount on both ledger paths. A null fuel or charging price is
    unknown, while the older expense types keep their existing zero fallback.
    """
    if isinstance(entry, FuelEntry) and entry.total_price is not None:
        return money(entry.total_price)
    if isinstance(entry, (ChargingEntry, FuelEntry)) and entry.amount is None:
        return None
    return money(entry.amount)


def load_expenses(vehicle_ids, start=None, end=None):
    start = as_date(start) or date.min
    end = min(as_date(end) or utc_today(), utc_today())
    if not vehicle_ids or start > end:
        return []
    entries = Entry.query.join(Vehicle, ENTRY_OWNER).options(load_entry_subtypes()).filter(
        Entry.vehicle_id.in_(vehicle_ids), Entry.date >= start, Entry.date <= end,
        Entry.type.in_(CATEGORIES[:-1])).order_by(Entry.date, Entry.id).all()
    rows = [Expense(e.date, e.type, recorded_amount(e), e.currency, e) for e in entries]
    rows.extend(_insurance_rows(vehicle_ids, start, end))
    return sorted(rows, key=lambda row: (row.date, row.category, row.source.id))


def _insurance_rows(vehicle_ids, start, end):
    policies = InsurancePolicy.query.filter(InsurancePolicy.vehicle_id.in_(vehicle_ids),
        InsurancePolicy.start_date <= end, InsurancePolicy.end_date >= start).all()
    return _scheduled_expenses(policies, start, end)


def _scheduled_expenses(policies, start, end):
    for policy in policies:
        for day in scheduled_dates(policy, start, end):
            yield Expense(day, 'insurance', money(policy.premium), policy.currency, policy)


class _Sums:
    """The totals aggregate() reports, fed one expense row, or one group of same-currency rows, at a time."""

    def __init__(self, currency):
        self.currency = currency
        self.totals = {key: Decimal(0) for key in CATEGORIES}
        self.counts = {key: 0 for key in CATEGORIES}
        self.missing = {}
        self.unpriced = 0
        self.unpriced_fuel = 0
        self.monthly_unpriced_fuel = {}
        self.monthly_unpriced = {}
        self.monthly_charges = {}
        self.unconverted_charging = set()
        self.incomplete_months = set()
        self.monthly = {}
        self.fx_applied = False

    def add(self, month, category, amount, source_currency, value, rows=1):
        """`value` is `amount` in the display currency, or None when it cannot be converted."""
        self.counts[category] += rows
        if month is not None and month not in self.monthly:
            self.monthly[month] = {key: Decimal(0) for key in CATEGORIES}
        if category == 'charging':
            if month is not None:
                self.monthly_charges[month] = self.monthly_charges.get(month, 0) + rows
            if amount is not None and value is None:
                self.unconverted_charging.add(month)
        if month is not None and value is None:
            self.incomplete_months.add(month)
        if amount is None:
            self.unpriced += rows
            if category == 'fuel':
                self.unpriced_fuel += rows
                if month is not None:
                    self.monthly_unpriced_fuel[month] = self.monthly_unpriced_fuel.get(month, 0) + rows
            if month is not None:
                self.monthly_unpriced[month] = self.monthly_unpriced.get(month, 0) + rows
            return
        self.fx_applied |= bool(amount) and bool(source_currency) and source_currency.upper() != self.currency.upper()
        if value is None:
            ccy = source_currency or 'UNKNOWN'
            self.missing[ccy] = self.missing.get(ccy, Decimal(0)) + amount
            return
        self.totals[category] += value
        if month is not None:
            self.monthly[month][category] += value

    def result(self, start, end, rates, *, as_of=None):
        totals, counts, currency = dict(self.totals), dict(self.counts), self.currency
        recorded = sum(v for k, v in totals.items() if k != 'insurance')
        totals['grand_total'] = sum(totals.values())
        counts['total'] = sum(counts.values())
        # Coverage is part of every answer. It appeared only when a charge or an unpriced fill existed,
        # so adding a free charge changed how a missing rate was treated (FIX-193).
        return {
            'basis': BASIS, 'basis_label': BASIS_LABEL,
            'start_date': start.isoformat() if start != date.min else None,
            'end_date': end.isoformat(), 'as_of': (as_of or utc_today()).isoformat(),
            'display_currency': currency, 'currency': currency,
            'converted': not self.missing, 'fx_applied': self.fx_applied,
            'unpriced_count': self.unpriced, 'unpriced_fuel_count': self.unpriced_fuel,
            'charging_converted': not self.unconverted_charging,
            'cost_complete': not self.unpriced and not self.missing,
            **rate_metadata(rates, converted=not self.missing, fx_applied=self.fx_applied),
            'unconverted': {k: float(v) for k, v in self.missing.items()},
            'totals': {k: float(v) for k, v in totals.items()}, 'entry_counts': counts,
            'recorded_total': float(recorded), 'insurance_estimate': float(totals['insurance']),
            'monthly': [{'month': key, 'total': float(sum(values.values())),
                         'unpriced_count': self.monthly_unpriced.get(key, 0),
                         'unpriced_fuel_count': self.monthly_unpriced_fuel.get(key, 0),
                         'charging_count': self.monthly_charges.get(key, 0),
                         'charging_converted': key not in self.unconverted_charging,
                         'cost_complete': key not in self.incomplete_months,
                         'breakdown': {k: float(v) for k, v in values.items()}}
                        for key, values in sorted(self.monthly.items())],
        }


def aggregate(rows, currency, rates, start=None, end=None):
    start = as_date(start) or date.min
    end = min(as_date(end) or utc_today(), utc_today())
    sums = _Sums(currency)
    for row in rows:
        if start <= row.date <= end:
            value = None if row.amount is None else convert(row.amount, row.currency, currency, rates)
            sums.add(row.date.strftime('%Y-%m'), row.category, row.amount, row.currency, value)
    return sums.result(start, end, rates)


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
        return sums.result(start, end, rates)
    for day, category, amount, source, value, rows in _recorded_costs(vehicle_ids, currency, rates, start, end):
        sums.add(f'{day.year:04d}-{day.month:02d}', category, amount, source, value, rows)
    for row in _insurance_rows(vehicle_ids, start, end):
        sums.add(row.date.strftime('%Y-%m'), row.category, row.amount, row.currency,
                 convert(row.amount, row.currency, currency, rates))
    return sums.result(start, end, rates)


def _recorded_costs(vehicle_ids, currency, rates, start, end):
    """Yield same-currency monthly groups and individually rounded foreign costs.

    The date on a group is its month start. The query applies the exact date
    bounds before grouping. Only the display currency may be grouped, since
    missing rates and rounding must be handled for each foreign entry.
    """
    entries, fuel = Entry.__table__, FuelEntry.__table__
    amount = type_coerce(case((entries.c.type == 'fuel', func.coalesce(fuel.c.total_price, entries.c.amount)),
                              else_=entries.c.amount), entries.c.amount.type)
    joined = entries.join(Vehicle.__table__, ENTRY_OWNER).outerjoin(fuel, fuel.c.id == entries.c.id)
    in_period = (entries.c.vehicle_id.in_(vehicle_ids), entries.c.date >= start, entries.c.date <= end,
                 entries.c.type.in_(CATEGORIES[:-1]))
    in_display_currency = func.upper(entries.c.currency) == currency.upper()
    year, month = func.extract('year', entries.c.date), func.extract('month', entries.c.date)
    groups = db.session.execute(
        select(entries.c.type, year, month, entries.c.currency, func.sum(amount),
               func.count(), func.count(amount))
        .select_from(joined).where(*in_period, in_display_currency)
        .group_by(entries.c.type, year, month, entries.c.currency))
    for category, entry_year, entry_month, entry_currency, total, rows, priced in groups:
        day = date(int(entry_year), int(entry_month), 1)
        # SQL SUM ignores nulls. Count missing prices independently even in
        # groups containing both unpriced and explicitly free sessions.
        if category in ('fuel', 'charging') and priced < rows:
            yield day, category, None, entry_currency, None, rows - priced
            rows = priced
        if rows:
            total = money(total)
            yield day, category, total, entry_currency, total, rows
    others = db.session.execute(
        select(entries.c.type, entries.c.date, amount, entries.c.currency)
        .select_from(joined).where(*in_period, or_(entries.c.currency.is_(None), ~in_display_currency)))
    for category, day, value, entry_currency in others:
        if category in ('fuel', 'charging') and value is None:
            yield day, category, None, entry_currency, None, 1
            continue
        value = money(value)
        yield day, category, value, entry_currency, convert(value, entry_currency, currency, rates), 1


def summarize_vehicle_statistics(vehicle_id, currency, rates, today):
    """One pass for all three overlapping windows and one read of all policies.

    The statistics response needs period totals, counts and rate flags, but
    no chart series. Passing no month avoids building three unused histories.
    """
    year_start = today.replace(month=1, day=1)
    month_start = today.replace(day=1)
    lifetime, year, month = _Sums(currency), _Sums(currency), _Sums(currency)

    def add(day, category, amount, source, value, rows=1):
        lifetime.add(None, category, amount, source, value, rows)
        if day >= year_start:
            year.add(None, category, amount, source, value, rows)
        if day >= month_start:
            month.add(None, category, amount, source, value, rows)

    for cost in _recorded_costs([vehicle_id], currency, rates, date.min, today):
        add(*cost)

    # Count every policy, including future and cancelled ones. Only coverage
    # dates limit historical instalments. Annualisation also checks status.
    policies = InsurancePolicy.query.filter_by(vehicle_id=vehicle_id).options(load_only(
        InsurancePolicy.start_date, InsurancePolicy.end_date, InsurancePolicy.premium,
        InsurancePolicy.currency, InsurancePolicy.payment_frequency, InsurancePolicy.status,
    )).all()
    for row in _scheduled_expenses(policies, date.min, today):
        add(row.date, row.category, row.amount, row.currency,
            convert(row.amount, row.currency, currency, rates))

    return (lifetime.result(date.min, today, rates, as_of=today),
            year.result(year_start, today, rates, as_of=today),
            month.result(month_start, today, rates, as_of=today),
            annualized_total(policies, currency, rates, today), len(policies))


def lifetime_cost_per_distance(vehicle_id, currency, rates, today):
    """Every expense through today over the odometer span: the one lifetime figure Charts and Health both show.

    The span is the highest minus the lowest positive reading through today, in the vehicle's own unit, so a reading
    that goes backwards adds no distance. Returns (ledger, span, cost per distance); the cost per distance is None
    without a span or while an amount is unpriced or left unconverted.
    """
    ledger = summarize_expenses([vehicle_id], currency, rates, end=today)
    lowest, highest = db.session.query(func.min(Entry.odometer), func.max(Entry.odometer)).join(Vehicle, ENTRY_OWNER).filter(
        Entry.vehicle_id == vehicle_id, Entry.odometer > 0, Entry.date <= today).one()
    span = highest - lowest if highest is not None else 0
    if span <= 0 or not ledger.get('cost_complete', ledger['converted']):
        return ledger, span, None
    return ledger, span, round(ledger['totals']['grand_total'] / span, 4)


def annualized_total(policies, currency, rates, today=None):
    today = today or utc_today()
    rows = [Expense(today, 'insurance', money(p.annualized_premium), p.currency, p)
            for p in policies if p.status == 'active' and p.start_date <= today <= p.end_date]
    return aggregate(rows, currency, rates)
