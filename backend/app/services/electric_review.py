"""Resolve the source unit of a legacy electric-labelled purchase, one entry at a time."""
from datetime import date, datetime
from decimal import Decimal

from sqlalchemy import delete, insert, update
from sqlalchemy.orm.exc import StaleDataError

from app import db
from app.models import ChargingEntry, ElectricReview, Entry, FuelEntry
from app.models.fuel import is_pending_electric
from app.services import calendar_outbox
from app.services.domain_validation import validate_field
from app.services.fuel_efficiency import recalculate_efficiencies
from app.utils.entryparse import InvalidFieldError, parse_amount
from app.utils.timeutils import isoformat_utc, utc_naive_now
from app.utils.units import LITERS_PER_GALLON, volume_to_liters


FUEL_FIELDS = ('liters', 'price_per_liter', 'total_price', 'fuel_type', 'station',
               'station_address', 'full_tank', 'receipt_image')
ORIGINAL_FIELDS = ('date', 'currency', 'amount', 'odometer', *FUEL_FIELDS)
LIQUID_TYPES = {'petrol', 'gasoline', 'regular', 'premium', 'diesel', 'e85', 'lpg', 'cng', 'other'}
DECIMALS = ('amount', 'total_price', 'liters', 'price_per_liter')
DECISIONS = {
    'charging': {'action', 'energy_kwh', 'energy_basis', 'location_type'},
    'fuel': {'action', 'volume', 'volume_unit', 'full_tank', 'fuel_type'},
    'undo': {'action'},
}


def snapshot(entry):
    result = {field: getattr(entry, field) for field in ORIGINAL_FIELDS}
    result['date'] = result['date'].isoformat()
    for field in DECIMALS:
        if result[field] is not None:
            result[field] = format(result[field], 'f')
    return result


def _require(condition, field):
    if not condition:
        raise InvalidFieldError('validation.invalidValue', 'Confirm the source values before saving.', field)


def _decision(data):
    """No inference from preferences, vehicle, stored unit price or full-tank flags."""
    action = data.get('action')
    _require(isinstance(action, str) and action in DECISIONS and set(data) == DECISIONS[action], 'action')
    if action == 'undo':
        return dict(data)
    if action == 'charging':
        _require(data['energy_basis'] in ('metered', 'estimated'), 'energy_basis')
        _require(data['location_type'] in ('home', 'public', 'unknown'), 'location_type')
        kwh = validate_field(ChargingEntry, 'energy_kwh', data['energy_kwh'], exact=True)
        _require(kwh is not None, 'energy_kwh')
        return dict(data, energy_kwh=format(kwh, 'f'))
    _require(isinstance(data['fuel_type'], str) and data['fuel_type'] in LIQUID_TYPES, 'fuel_type')
    _require(isinstance(data['volume_unit'], str) and data['volume_unit'] in LITERS_PER_GALLON, 'volume_unit')
    _require(isinstance(data['full_tank'], bool), 'full_tank')
    volume = parse_amount(data['volume'])
    _require(volume > 0 and volume.as_tuple().exponent >= -12, 'volume')
    _liters(volume, data['volume_unit'])
    return dict(data, volume=format(volume, 'f'))


def _liters(volume, unit):
    liters = validate_field(FuelEntry, 'liters', volume_to_liters(volume, unit))
    _require(liters > 0, 'volume')
    return liters


def validate_history(original, events):
    """Validate portable evidence before it may participate in a later undo."""
    _require(isinstance(original, dict) and set(original) == set(ORIGINAL_FIELDS), 'original')
    _require(isinstance(original['date'], str) and date.fromisoformat(original['date']).isoformat() == original['date'], 'date')
    label = original['fuel_type']
    _require(isinstance(label, str) and is_pending_electric(label) and len(label) <= 20, 'fuel_type')
    for field in ORIGINAL_FIELDS:
        if field not in ('date', 'fuel_type'):
            value = original[field]
            if field in DECIMALS and value is not None:
                _require(isinstance(value, str) and len(value) <= 32, field)
            validate_field(FuelEntry, field, value, exact=True)
    _require(isinstance(events, list) and events, 'events')
    pending = True
    for event in events:
        _require(isinstance(event, dict) and isinstance(event.get('at'), str), 'at')
        at = datetime.fromisoformat(event['at'])
        _require(at.tzinfo is not None, 'at')
        decision = _decision({k: v for k, v in event.items() if k != 'at'})
        _require((decision['action'] != 'undo') == pending, 'action')
        pending = not pending


def effective_amount(original):
    amount = original['total_price'] if original['total_price'] is not None else original['amount']
    return Decimal(amount) if amount is not None else None


def charging_values(original, decision):
    amount = effective_amount(original)
    return dict(energy_kwh=Decimal(decision['energy_kwh']), energy_basis=decision['energy_basis'],
                location_type=decision['location_type'], cost_basis='billed' if amount is not None else 'unknown',
                billed_total=amount, fixed_fee=0, measurement_point='unknown', charger_type='unknown',
                tariff_per_kwh=None, site_name=None, end_charge_percent=None, electric_odometer=None,
                session_order=None, history_complete=None)


def fuel_values(original, decision):
    values = {k: original[k] for k in FUEL_FIELDS}
    for key in ('liters', 'price_per_liter', 'total_price'):
        if values[key] is not None:
            values[key] = Decimal(values[key])
    if decision['action'] == 'fuel':
        liters = _liters(decision['volume'], decision['volume_unit'])
        # The old unit price has no verified meaning for a corrected quantity.
        values.update(fuel_type=decision['fuel_type'], full_tank=decision['full_tank'],
                      liters=liters, price_per_liter=None, total_price=effective_amount(original))
    return values


def apply_review(user, entry, review, data):
    """Caller locks the vehicle and entry, checks revision, and owns the commit."""
    decision = _decision(data)
    action = decision['action']
    now = utc_naive_now()
    if review is None:
        review = ElectricReview(entry_id=entry.id, original=snapshot(entry), events=[])
        db.session.add(review)
    original = review.original
    amount = effective_amount(original)
    if action == 'undo':
        amount = Decimal(original['amount']) if original['amount'] is not None else None
    target = 'charging' if action == 'charging' else 'fuel'
    entry_id, vehicle_id, day = entry.id, entry.vehicle_id, entry.date
    old_type, revision = entry.type, entry.revision
    if target == 'charging':
        calendar_outbox.enqueue(user, 'fuel', entry, action='delete')
    # Changing a mapped object's discriminator in place leaves its old Python
    # class in the identity map. Replace only the detail, keeping the base ID,
    # creation stamp, receipt links, statement evidence and source identities.
    db.session.expunge(entry)
    base = Entry.__table__
    result = db.session.execute(update(base).where(
        base.c.id == entry_id, base.c.vehicle_id == vehicle_id, base.c.user_id == user.id,
        base.c.type == old_type, base.c.revision == revision,
    ).values(type=target, revision=revision + 1, updated_at=now, amount=amount))
    if result.rowcount != 1:
        raise StaleDataError('The displayed entry changed.')
    fuel, charging = FuelEntry.__table__, ChargingEntry.__table__
    if target == 'charging':
        db.session.execute(delete(fuel).where(fuel.c.id == entry_id))
        db.session.execute(insert(charging).values(id=entry_id, **charging_values(original, decision)))
    else:
        fields = fuel_values(original, decision)
        if old_type == 'charging':
            db.session.execute(delete(charging).where(charging.c.id == entry_id))
            db.session.execute(insert(fuel).values(id=entry_id, **fields))
        else:
            db.session.execute(update(fuel).where(fuel.c.id == entry_id).values(**fields))
    review.events = [*review.events, dict(decision, at=isoformat_utc(now))]
    recalculate_efficiencies(vehicle_id, user.id, positions=[(day, entry_id)])
    db.session.flush()
    current = db.session.get(Entry, entry_id)
    if target == 'fuel':
        calendar_outbox.enqueue(user, 'fuel', current)
    review.revision = None if action == 'undo' else current.revision
    db.session.flush()
    return current, review
