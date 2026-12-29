"""Period charging comparisons. All counters stay in the vehicle unit until display."""
from dataclasses import dataclass, field
from decimal import Decimal, ROUND_HALF_UP
from itertools import groupby
from operator import attrgetter

from app import db
from app.models import ChargingEntry, Entry, FuelEntry
from app.models.fuel import is_pending_electric
from app.services.currency import convert, rate_metadata
from app.services.fuel_efficiency import MEASURED, ODOMETER_MISSING, PARTIAL, measure_fills
from app.utils.units import KM_PER_MILE, distance_to_km, distance_unit


def _rate(amount, distance, places=2):
    if not distance or amount is None:
        return None
    value = (amount / distance).quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP)
    return format(value, 'zf')


@dataclass
class _Price:
    sessions: int = 0
    matched: int = 0
    cost: Decimal = Decimal(0)
    energy: Decimal = Decimal(0)

    def add(self, energy, cost):
        self.sessions += 1
        if cost is not None:
            self.matched += 1
            self.cost += cost
            self.energy += energy

    def result(self):
        return dict(sessions=self.sessions, matched=self.matched,
                    cost_per_kwh=_rate(self.cost, self.energy, 4))


@dataclass
class _Intervals:
    measured: Decimal = Decimal(0)
    distance: int = 0
    intervals: int = 0
    cost: Decimal | None = Decimal(0)

    def include(self, distance, energy, cost, count=1):
        self.distance += distance
        self.measured += energy
        self.intervals += count
        self.cost = None if self.cost is None or cost is None else self.cost + cost


@dataclass
class _Meter(_Intervals):
    total: Decimal = Decimal(0)
    home: _Price = field(default_factory=_Price)
    public: _Price = field(default_factory=_Price)

    def result(self, point, unit):
        km = distance_to_km(self.distance, unit)
        return dict(measurement_point=point, metered_kwh=format(self.total, '.3f'),
                    home=self.home.result(), public=self.public.result(), intervals=self.intervals,
                    measured_kwh=format(self.measured, '.3f') if km else None,
                    distance=self.distance or None,
                    kwh_per_100_km=_rate(100 * self.measured, km),
                    kwh_per_100_mi=_rate(100 * self.measured * KM_PER_MILE, km),
                    cost_per_km=_rate(self.cost, km, 4),
                    cost_per_mi=_rate(self.cost * KM_PER_MILE if self.cost is not None else None, km, 4))


class _Windows:
    """Match the first returning level, without counting overlapping travel twice."""

    def __init__(self, plugin):
        self.plugin = plugin
        self.reset()

    def reset(self):
        self.point = self.last_road = self.last_electric = None
        self.energy = self.cost = Decimal(0)
        self.unpriced = 0
        # At most 10,001 possible percentages. Store prefix totals, never the history.
        self.openings = {}

    def add(self, row, cost, intervals):
        road, electric = row.odometer, row.electric_odometer
        if (row.history_complete is not True or row.measurement_point != self.point
                or (road is not None and self.last_road is not None and road < self.last_road)):
            self.reset()
        if self.plugin and electric is not None:
            if road is None or electric < 0 or electric > road:
                self.reset()
                return
            if self.last_electric is not None:
                previous, previous_road = self.last_electric
                if not 0 <= electric - previous <= road - previous_road:
                    self.reset()

        self.energy += row.energy_kwh
        self.cost += cost or 0
        self.unpriced += cost is None
        level = row.end_charge_percent
        if level is not None and level in self.openings:
            start, energy, amount, missing = self.openings[level]
            end = electric if self.plugin else road
            if end is not None and end > start:
                price = self.cost - amount if self.unpriced == missing else None
                intervals.include(end - start, self.energy - energy, price)
            # A repeated boundary with missing or zero distance cannot be bridged.
            self.reset()

        self.point = row.measurement_point
        if road is not None:
            self.last_road = road
        if electric is not None:
            self.last_electric = electric, road
        counter = electric if self.plugin else road
        if level is not None and counter is not None:
            self.openings[level] = counter, self.energy, self.cost, self.unpriced


def _history(vehicle, start, end):
    """One ordered projection, independent of page size and attachment count."""
    e, c, f = Entry.__table__.c, ChargingEntry.__table__.c, FuelEntry.__table__.c
    return (db.session.query(e.date, e.type, e.odometer, e.amount, e.currency,
                             c.energy_basis, c.measurement_point, c.location_type, c.energy_kwh,
                             c.end_charge_percent, c.electric_odometer, c.session_order,
                             c.history_complete, f.fuel_type, f.liters, f.full_tank)
            .select_from(Entry.__table__).outerjoin(ChargingEntry.__table__, e.id == c.id)
            .outerjoin(FuelEntry.__table__, e.id == f.id)
            .filter(e.user_id == vehicle.user_id, e.vehicle_id == vehicle.id,
                    e.date.between(start, end), e.type.in_(('charging', 'fuel')))
            .order_by(e.date, c.session_order.asc().nullsfirst(), e.id).yield_per(256))


def _liquid(rows, unit):
    """Use the existing full-to-full rules, summing exact litres before division."""
    distance = 0
    liters = pending = Decimal(0)
    for row, measurement in measure_fills(rows, unit):
        if measurement.status in (PARTIAL, ODOMETER_MISSING):
            pending += row.liters
            continue
        if measurement.status == MEASURED:
            distance += measurement.distance
            liters += pending + row.liters
        pending = Decimal(0)
    return dict(distance=distance or None, liters_per_100_km=_rate(100 * liters, distance_to_km(distance, unit)))


@dataclass
class _Month:
    """Hybrid quantity series. No cross-month allocation of trip efficiency."""
    liters: Decimal | None = None
    energy: dict = field(default_factory=dict)

    def result(self, month):
        return dict(month=month, liters=format(self.liters, '.2f') if self.liters is not None else None,
                    metered_kwh={point: format(kwh, '.3f') for point, kwh in self.energy.items()})


def charging_comparison(vehicle, start, end, currency, rates):
    """Only complete windows inside the selected period contribute to each rate."""
    unit = distance_unit(vehicle.distance_unit)
    hybrid = vehicle.fuel_type in ('hybrid', 'plugin_hybrid')
    eligible = unit and vehicle.fuel_type in ('electric', 'plugin_hybrid')
    windows = _Windows(vehicle.fuel_type == 'plugin_hybrid')
    meters = {}
    months = {}
    missing = estimated = 0
    estimated_kwh = Decimal(0)
    converted, fx = True, False

    def liquid_rows():
        nonlocal missing, estimated, estimated_kwh, converted, fx
        for date, day in groupby(_history(vehicle, start, end), attrgetter('date')):
            if hybrid:
                month = months.setdefault(date.month, _Month())
            # Keep today's distances provisional. Even the last session could
            # reveal a duplicate order or pending review. No day-sized buffer.
            today = {}
            ambiguous = seen = False
            last_order = None
            for row in day:
                if row.type == 'fuel':
                    pending = is_pending_electric(row.fuel_type)
                    ambiguous |= pending
                    if hybrid:
                        if not pending and row.liters is not None and row.liters >= 0:
                            month.liters = (month.liters or 0) + row.liters
                        yield row
                    continue
                if seen and (last_order is None or last_order == row.session_order):
                    ambiguous = True
                seen, last_order = True, row.session_order
                if row.energy_basis != 'metered' or not row.energy_kwh:
                    if row.energy_basis == 'estimated':
                        estimated += 1
                        estimated_kwh += row.energy_kwh
                    else:
                        missing += 1
                    windows.reset()
                    continue
                point = row.measurement_point
                if hybrid:
                    month.energy[point] = month.energy.get(point, 0) + row.energy_kwh
                if point not in meters:
                    meters[point] = _Meter()
                meter = meters[point]
                meter.total += row.energy_kwh
                cost = None
                if row.amount is not None:
                    cost = convert(row.amount, row.currency, currency, rates)
                    converted &= cost is not None
                    fx |= bool(row.amount and row.currency != currency)
                if row.location_type in ('home', 'public'):
                    price = meter.home if row.location_type == 'home' else meter.public
                    price.add(row.energy_kwh, cost)
                if point not in ('supply', 'charger') or (not hybrid and row.electric_odometer is not None):
                    windows.reset()
                elif eligible and not ambiguous:
                    if point not in today:
                        today[point] = _Intervals()
                    windows.add(row, cost, today[point])
            if ambiguous:
                windows.reset()
            else:
                for point, totals in today.items():
                    meters[point].include(totals.distance, totals.measured, totals.cost, totals.intervals)

    liquid = _liquid(liquid_rows(), unit)
    return dict(distance_unit=unit, electric_only=vehicle.fuel_type == 'plugin_hybrid',
                liquid=liquid if hybrid else None, estimated_count=estimated, unknown_count=missing,
                monthly=[values.result(month) for month, values in months.items()],
                estimated_kwh=format(estimated_kwh, '.3f') if estimated else None,
                meters=[meters[key].result(key, unit) for key in ('charger', 'supply', 'unknown') if key in meters],
                fx_applied=fx, **rate_metadata(rates, converted=converted, fx_applied=fx))
