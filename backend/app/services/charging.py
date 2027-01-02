"""Charging quantities, evidence and cost are independent of the liquid fuel chain."""
from datetime import date
from decimal import Decimal

from app.models import ChargingEntry
from app.services.domain_validation import validate_field
from app.utils.entryparse import InvalidFieldError, parse_currency_code
from app.utils.units import distance_unit


EDITABLE = {
    'date', 'notes', 'odometer', 'electric_odometer', 'currency', 'energy_kwh', 'energy_basis',
    'tariff_per_kwh', 'fixed_fee', 'billed_total', 'location_type', 'site_name',
    'measurement_point', 'charger_type', 'end_charge_percent', 'session_order', 'history_complete',
}


def _invalid(field, message):
    raise InvalidFieldError('validation.invalidValue', message, field)


def session_cost(*, energy_kwh, tariff_per_kwh, fixed_fee, billed_total):
    """Inputs already have their storage precision. Only the final product plus fee rounds."""
    if billed_total is not None:
        return 'billed', billed_total
    if energy_kwh is None or tariff_per_kwh is None:
        return 'unknown', None
    total = energy_kwh * tariff_per_kwh + fixed_fee
    return 'calculated', validate_field(ChargingEntry, 'amount', total)


def _validated_cost(data):
    if data['energy_kwh'] is None:
        if data['billed_total'] is None:
            _invalid('energy_kwh', 'Enter delivered energy or a final bill.')
        if data['energy_basis'] != 'unknown':
            _invalid('energy_basis', 'A session without energy must use an unknown basis.')
    elif data['energy_basis'] not in ('metered', 'estimated'):
        _invalid('energy_basis', 'Choose metered or estimated energy.')
    if data['energy_basis'] != 'metered' and data['measurement_point'] != 'unknown':
        _invalid('measurement_point', 'Only metered energy can have a known measurement point.')
    return session_cost(energy_kwh=data['energy_kwh'], tariff_per_kwh=data['tariff_per_kwh'],
                        fixed_fee=data['fixed_fee'], billed_total=data['billed_total'])


def _validate_odometers(data):
    electric = data['electric_odometer']
    if electric is not None and (data['odometer'] is None or electric > data['odometer']):
        _invalid('electric_odometer', 'Enter a total odometer reading at least as high as the electric reading.')


def validate_session(data, *, historical=False):
    """Check stored values without silently correcting a portable backup."""
    if data.get('location_type') == 'unknown' and not historical:
        _invalid('location_type', 'Only a historical session can have an unknown location.')
    if not data.get('currency') and not historical:
        _invalid('currency', 'A charging session needs its original currency.')
    _validate_odometers(data)
    basis, amount = _validated_cost(data)
    if data['cost_basis'] != basis:
        _invalid('cost_basis', 'The cost basis does not match the session.')
    if data['amount'] != amount:
        _invalid('amount', 'The stored amount does not match the session.')


def _successors(others, day, order):
    """Find the next charge without treating a database ID as an ordering signal."""
    dates = others.with_entities(ChargingEntry.date)
    positions = others.with_entities(ChargingEntry.id, ChargingEntry.session_order)
    peers = positions.filter(ChargingEntry.date == day).all()
    # If the outgoing charge has no order, it could precede any other
    # session that day or be the last one before the following day.
    possible = {key for key, n in peers if order is None or n is None or n == order}
    if order is not None:
        later = [(key, n) for key, n in peers if n is not None and n > order]
        if later:
            first = min(n for _, n in later)
            return possible | {key for key, n in later if n == first}
    following = (dates.filter(ChargingEntry.date > day).order_by(ChargingEntry.date)
                 .limit(1).correlate(None).scalar_subquery())
    next_day = positions.filter(ChargingEntry.date == following).all()
    first = min((n for _, n in next_day if n is not None), default=None)
    return possible | {key for key, n in next_day if n is None or n == first}


def invalidate_coverage(entry, replacement=None):
    """A confirmation covers the interval from the previous charge, under the vehicle lock."""
    if replacement and (entry.date, entry.session_order) == (replacement['date'], replacement['session_order']):
        return False
    others = ChargingEntry.query.filter_by(user_id=entry.user_id, vehicle_id=entry.vehicle_id).filter(
        ChargingEntry.id != entry.id)
    if replacement and entry.date == replacement['date']:
        order = replacement['session_order']
        # Supplying missing order or resolving ties establishes order for the
        # first time. It does not remove a previously known session.
        if entry.session_order is None:
            return False
        # Clearing a known place does remove the session from between its neighbours (FIX-192):
        # cleared and then placed elsewhere, it kept every confirmation made for the old order.
        is_cleared = order is None
        if not is_cleared and others.filter_by(date=entry.date, session_order=entry.session_order).first():
            return False
    affected = _successors(others, entry.date, entry.session_order)
    if replacement:
        new = _successors(others, replacement['date'], replacement['session_order'])
        if affected == new:
            return False
    if affected:
        confirmed = others.filter(ChargingEntry.id.in_(affected), ChargingEntry.history_complete.is_(True))
        for successor in confirmed.populate_existing().with_for_update():
            successor.history_complete = None
    return True


def apply_session(entry, data, default_currency, vehicle):
    """Apply a sparse, domain-validated payload only after the final state is valid."""
    if not isinstance(data, dict) or not data:
        _invalid(None, 'Provide a charging session.')
    if data.get('vehicle_id', entry.vehicle_id) != entry.vehicle_id:
        _invalid('vehicle_id', 'The vehicle must match the charging session URL.')
    unknown = data.keys() - EDITABLE - {'vehicle_id'}
    if unknown:
        _invalid(min(unknown), 'Unexpected charging field.')
    if data.get('odometer') is not None and distance_unit(vehicle.distance_unit) is None:
        _invalid('odometer', 'Choose a vehicle distance unit before entering an odometer reading.')
    # Preserve existing evidence after a powertrain correction. Owners can
    # still clear a reading, but only a plug-in hybrid can record a new one.
    if data.get('electric_odometer') is not None and data['electric_odometer'] != entry.electric_odometer:
        if vehicle.fuel_type != 'plugin_hybrid':
            _invalid('electric_odometer', 'Only a plug-in hybrid can record an electric odometer.')
        if distance_unit(vehicle.distance_unit) is None:
            _invalid('electric_odometer', 'Choose a vehicle distance unit before entering an electric reading.')
    values = {key: getattr(entry, key) for key in EDITABLE}
    if entry.id is None:
        values.update(currency=default_currency, energy_basis='unknown', fixed_fee=Decimal('0.00'),
                      measurement_point='unknown', charger_type='unknown')
    values.update({key: value for key, value in data.items() if key in EDITABLE})
    if 'date' in data:
        try:
            day = date.fromisoformat(data['date'])
        except (TypeError, ValueError):
            _invalid('date', 'Enter a calendar date in YYYY-MM-DD format.')
        if day.isoformat() != data['date']:
            _invalid('date', 'Enter a calendar date in YYYY-MM-DD format.')
        values['date'] = day
    if not values['date'] or not values['location_type']:
        _invalid('date' if not values['date'] else 'location_type', 'Date and location type are required.')
    if entry.id is None or 'currency' in data:
        values['currency'] = parse_currency_code(values['currency'])
    _validate_odometers(values)
    values['cost_basis'], values['amount'] = _validated_cost(values)
    if entry.id is not None and invalidate_coverage(entry, values):
        if 'history_complete' not in data and values['history_complete'] is True:
            values['history_complete'] = None
    for key, value in values.items():
        setattr(entry, key, value)
