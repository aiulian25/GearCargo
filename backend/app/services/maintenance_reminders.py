"""One explicitly selected, revision-checked maintenance occurrence per part."""
from datetime import date

from dateutil.relativedelta import relativedelta

from app import db
from app.models import Reminder, ServiceEntry, Vehicle
from app.services.maintenance import MAX_INTERVAL
from app.utils.entryparse import EARLIEST_DATE, LATEST_YEARS_AHEAD, InvalidFieldError


def _invalid(field):
    raise InvalidFieldError('validation.invalidValue', 'Check the maintenance reminder inputs.', field)


def _integer(value, field, lower=1, upper=2147483647):
    if type(value) is not int or not lower <= value <= upper:
        _invalid(field)
    return value


def calculate(basis, today, unit):
    """Validate the starting point and compute both triggers without trusting client totals."""
    if not isinstance(basis, dict) or set(basis) != {'date', 'odometer', 'months', 'distance', 'manual'}:
        _invalid('maintenance_basis')
    if type(basis['manual']) is not bool:
        _invalid('manual')
    start, reading = basis['date'], basis['odometer']
    months, interval = basis['months'], basis['distance']
    if months is None and interval is None:
        _invalid('months')
    due_date = due_mileage = None
    if start is not None:
        try:
            day = date.fromisoformat(start)
        except (TypeError, ValueError):
            _invalid('date')
        if day.isoformat() != start or not EARLIEST_DATE <= day <= today:
            _invalid('date')
    if months is not None:
        if start is None:
            _invalid('date')
        due_date = day + relativedelta(months=_integer(months, 'months', upper=12 * LATEST_YEARS_AHEAD))
        if due_date > today + relativedelta(years=LATEST_YEARS_AHEAD):
            _invalid('months')
    if reading is not None or interval is not None:
        if unit not in ('km', 'miles'):
            _invalid('distance_unit')
        _integer(reading, 'odometer', lower=0)
    if interval is not None:
        due_mileage = _integer(reading + _integer(interval, 'distance', upper=MAX_INTERVAL), 'due_mileage')
    return due_date, due_mileage


class ScheduleConflict(Exception):
    def __init__(self, code, message, status=409):
        super().__init__(message)
        self.code = code
        self.status = status


def _stale():
    raise ScheduleConflict('REVISION_CONFLICT', 'The vehicle, service or reminder changed. Reopen the preview.')


def _match():
    raise ScheduleConflict('MAINTENANCE_MATCH', 'Review the existing service or reminder for this item.')


def begin_schedule_write():
    # SQLite ignores FOR UPDATE. Reserve its writer before reading, unless a
    # mutation receipt or another write has already opened the transaction.
    if db.engine.dialect.name == 'sqlite':
        connection = db.session.connection()
        if not connection.connection.driver_connection.in_transaction:
            connection.exec_driver_sql('BEGIN IMMEDIATE')


def lock_vehicle(user_id, vehicle_id):
    begin_schedule_write()
    return (Vehicle.query.filter_by(id=vehicle_id, user_id=user_id)
            .populate_existing().with_for_update(key_share=True).first())


def _same_occurrence(row, service_id, basis):
    if row.maintenance_service_id != service_id:
        return False
    if service_id is not None:
        return True
    return all(row.maintenance_basis[name] == basis[name] for name in ('date', 'odometer'))


def _existing(vehicle, key, service_id, basis):
    # Include closed occurrences: a new operation ID must not revive one.
    rows = Reminder.query.filter_by(user_id=vehicle.user_id, vehicle_id=vehicle.id,
                                    maintenance_component=key).order_by(Reminder.id.desc())
    active = None
    for row in rows.populate_existing().with_for_update().yield_per(128):
        if row.completed or row.dismissed:
            if _same_occurrence(row, service_id, basis):
                raise ScheduleConflict('MAINTENANCE_CLOSED', 'This occurrence has already been closed.')
        elif active:
            _match()
        else:
            active = row
    return active


def _check_work(vehicle, today, unit, data, due):
    from app.services.maintenance_preview import service_work, standalone_work

    key, service_id = data['component'], data['service_id']
    history = {}
    linked = None
    conflict = False
    for row in service_work(vehicle, today, unit, history):
        if key not in row['components']:
            continue
        # Adopt only the exact follow-up for this service. Never silently
        # change a service entry, a booking, or a separately edited reminder.
        if (row['kind'] == 'next_due' and row['id'] == service_id and
                (row['due_date'], row['due_mileage']) == due):
            linked = service_id
        else:
            conflict = True
    last = history.get(key, {})
    if (service_id, data['service_revision']) != (last.get('id'), last.get('revision')):
        _stale()
    # Check the full set here. Date or mileage coincidence on an unrelated
    # part is informational only, even if both triggers match.
    if conflict or any(key in item['components'] for item in standalone_work(vehicle, unit)):
        _match()
    if service_id is not None and Reminder.query.filter_by(
            user_id=vehicle.user_id, vehicle_id=vehicle.id, source_service_id=service_id,
            maintenance_component=None).first():
        _match()
    return linked


def reset_delivery(reminder):
    reminder.notification_state = {}
    reminder.last_notified_at = None
    reminder.mileage_notified = False


def save_selection(user_id, data, today):
    from app.services.maintenance import confirmed_intervals
    from app.utils.units import distance_unit

    if not isinstance(data, dict):
        _invalid('component')
    basis = {name: data.get(name) for name in ('date', 'odometer', 'months', 'distance')}
    basis['manual'] = False
    for prefix in ('vehicle', 'service', 'reminder'):
        ident, revision = prefix + '_id', prefix + '_revision'
        if prefix != 'vehicle' and data.get(ident, False) is None and data.get(revision, False) is None:
            continue
        _integer(data.get(ident), ident)
        _integer(data.get(revision), revision, upper=2**53 - 1)
    for name in ('notify_email', 'notify_push'):
        if type(data.get(name)) is not bool:
            _invalid(name)
    _integer(data.get('notify_days_before'), 'notify_days_before', 0, 365)
    if not isinstance(data.get('title'), str) or not data['title'].strip():
        _invalid('title')
    key = data.get('component')
    vehicle = lock_vehicle(user_id, data['vehicle_id'])
    if vehicle is None:
        raise ScheduleConflict('NOT_FOUND', 'Vehicle not found.', 404)
    if vehicle.archived:
        raise ScheduleConflict('VEHICLE_ARCHIVED', 'Restore this vehicle before scheduling maintenance.')
    if vehicle.revision != data['vehicle_revision']:
        _stale()
    if not isinstance(key, str) or key not in confirmed_intervals(vehicle):
        _invalid('component')
    unit = distance_unit(vehicle.distance_unit)
    day, mileage = calculate(basis, today, unit)
    service_id = data['service_id']
    row = _existing(vehicle, key, service_id, basis)
    if row and row.maintenance_basis['manual']:
        raise ScheduleConflict('MAINTENANCE_MANUAL', 'Manage this edited item in Reminders.')
    requested = (data['reminder_id'], data['reminder_revision'])
    fields = dict(maintenance_basis=basis, due_date=day, due_mileage=mileage,
                  notify_push=data['notify_push'], notify_email=data['notify_email'],
                  notify_days_before=data['notify_days_before'])
    if row:
        if row.maintenance_service_id != service_id:
            _stale()
        if requested not in ((None, None), (row.id, row.revision)):
            _stale()
    elif requested != (None, None):
        _stale()

    linked = _check_work(vehicle, today, unit, data, (day.isoformat() if day else None, mileage))
    if row:
        if all(getattr(row, field) == value for field, value in fields.items()) and not linked:
            return row, 'unchanged'
        if requested == (None, None):
            _stale()
        if (row.due_date, row.due_mileage) != (day, mileage):
            reset_delivery(row)
        if linked:
            row.source_service_id = linked
        for name, value in fields.items():
            setattr(row, name, value)
        return row, 'updated'
    row = Reminder(user_id=user_id, vehicle_id=vehicle.id, title=data['title'].strip(),
                   reminder_type='maintenance', maintenance_component=key,
                   maintenance_service_id=service_id, source_service_id=linked, **fields)
    db.session.add(row)
    return row, 'created'


def reconcile_vehicle(vehicle, today):
    """Close only selected, unedited work after a later actual service.

    Run inside the vehicle writer's transaction, including the scheduled
    catch-up for imports and future bookings that have become past work.
    """
    from app.services.maintenance_preview import service_work
    from app.utils.units import distance_unit

    if not vehicle or vehicle.archived:
        return
    live = db.and_(Reminder.completed.is_(False), Reminder.dismissed.is_(False))
    # Even completed selections consume a follow-up added to their service
    # later. Only fetch closed rows with an unclaimed pointer to consider.
    added_pointer = db.and_(
        Reminder.source_service_id.is_(None),
        Reminder.maintenance_service_id.in_(db.select(ServiceEntry.id).where(
            ServiceEntry.vehicle_id == vehicle.id, ServiceEntry.user_id == vehicle.user_id,
            db.or_(ServiceEntry.next_due_date.isnot(None), ServiceEntry.next_due_mileage.isnot(None)))))
    rows = Reminder.query.filter(
        Reminder.vehicle_id == vehicle.id, Reminder.user_id == vehicle.user_id,
        Reminder.maintenance_component.isnot(None), db.or_(live, added_pointer),
    ).order_by(Reminder.completed, Reminder.dismissed, Reminder.id).with_for_update().all()
    if not rows:
        return
    history = {}
    pointers = {}
    for item in service_work(vehicle, today, distance_unit(vehicle.distance_unit), history):
        if item['kind'] == 'next_due':
            pointers[item['id']] = item['components']
    for row in rows:
        last = history.get(row.maintenance_component)
        basis = row.maintenance_basis
        source = row.maintenance_service_id
        if row.maintenance_component in pointers.get(source, ()):
            row.source_service_id = source
            del pointers[source]
        if not last or last['id'] == source or basis['manual'] or row.completed or row.dismissed:
            continue
        if source is not None:
            original = db.session.get(ServiceEntry, source)
            newer = original and (last['date'], last['id']) > (original.date.isoformat(), source)
        elif basis['date'] is not None:
            newer = last['date'] >= basis['date']
        else:
            newer = (last['odometer'] >= basis['odometer'] if last['odometer'] is not None
                     else last['date'] == today.isoformat())
        if newer:
            row.mark_complete()


def unclaimed_followup():
    """Services whose follow-up no reminder owns. A linked reminder owns it even when snoozed or closed.

    FIX-210: that used to hold only for a reminder chosen for a maintenance item. The reminder the
    daily job makes from a service has the same link and was ignored, so the follow-up was listed
    twice, and listed again through its service after the reminder had been completed or dismissed.
    The exception is a reminder the job itself retired because later work of that kind existed: it
    was not closed by its owner (it has no dismissal time), and if that later work is removed the
    follow-up shows through the service again, as before.
    """
    retired_by_the_job = db.and_(Reminder.dismissed.is_(True), Reminder.dismissed_at.is_(None),
                                 Reminder.completed.isnot(True))
    return ~db.select(Reminder.id).where(
        Reminder.user_id == ServiceEntry.user_id,
        Reminder.vehicle_id == ServiceEntry.vehicle_id,
        Reminder.source_service_id == ServiceEntry.id,
        db.or_(Reminder.maintenance_component.isnot(None), ~retired_by_the_job),
    ).correlate_except(Reminder).exists()
