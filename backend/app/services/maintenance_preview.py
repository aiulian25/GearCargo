"""Read-only inputs for editing a maintenance proposal on one vehicle."""
from heapq import nsmallest
import re
from unicodedata import normalize

from app import db
from app.models import Reminder, ServiceEntry
from app.services.maintenance import MAINTENANCE_INTERVALS, SERVICE_TYPE_TO_COMPONENTS, confirmed_intervals
from app.utils.units import distance_unit


MAX_WORK = 100

# Include localised component names and the legacy service labels. Match
# complete words, so e.g. "entirely" cannot turn into a tyre replacement.
_LABELS = {
    'oil_change': ('oil change', 'change oil', 'oil and filter', 'schimb ulei',
                   'cambio de aceite', 'cambio aceite'),
    'air_filter': ('air filter', 'filtru aer', 'filtru de aer', 'filtro de aire', 'filtro aire'),
    'cabin_filter': ('cabin filter', 'filtru habitaclu', 'filtru de habitaclu', 'filtro de habitaculo',
                     'filtro de cabina'),
    'brake_pads': ('brake pads', 'brake pad', 'placute frana', 'placute de frana', 'pastillas de freno'),
    'brake_fluid': ('brake fluid', 'lichid frana', 'liquido de frenos'),
    'transmission_fluid': ('transmission fluid', 'gearbox oil', 'ulei cutie viteze', 'aceite de transmision'),
    'coolant': ('coolant', 'antifreeze', 'antigel', 'anticongelante', 'refrigerante', 'lichid de racire'),
    'spark_plugs': ('spark plugs', 'spark plug', 'bujii', 'bujias'),
    'timing_belt': ('timing belt', 'curea distributie', 'correa de distribucion'),
    'tires': ('tire rotation', 'tyre rotation', 'tires', 'tyres', 'anvelope', 'neumaticos'),
    'battery': ('battery', 'baterie', 'bateria', 'acumulator'),
}


def _title_parts(title, *, history=False):
    folded = normalize('NFKD', title.casefold().replace('&', ' and ')).encode('ascii', 'ignore').decode()
    text = ' '.join(re.findall('[a-z0-9]+', folded)).replace('cabin air filter', 'cabin filter')
    if history:
        # A workshop check or quote can flag a possible match but cannot
        # establish the date or mileage of a completed replacement.
        name = re.sub(r' (?:replacement|replaced)$', '', text)
        return {key for key, names in _LABELS.items() if name in names}
    return {key for key, names in _LABELS.items() if any(f' {name} ' in f' {text} ' for name in names)}


def _service_parts(row):
    """Separate evidence of past work from possible matches for future work."""
    types = row.service_types if isinstance(row.service_types, list) else []
    types = {kind for kind in types if isinstance(kind, str)} or {row.service_type}
    specific = set()
    possible = set()
    for kind in types:
        if kind in MAINTENANCE_INTERVALS:
            specific.add(kind)
        mapped = SERVICE_TYPE_TO_COMPONENTS.get(kind, ())
        if len(mapped) == 1:
            specific.update(mapped)
        else:
            possible.update(mapped)
    # General servicing alone cannot confirm which parts were serviced.
    # For legacy rows and Mark Done use the named part, never free-form notes.
    if row.title and (not specific or 'other' in types or 'brake_service' in types):
        if 'inspection' not in types:
            specific.update(_title_parts(row.title, history=True))
        possible.update(_title_parts(row.title))
    if 'brake_service' in types and specific.intersection(('brake_pads', 'brake_fluid')):
        possible.difference_update(('brake_pads', 'brake_fluid'))
    return specific, specific | possible


def _record_types(row, plural, single):
    types = getattr(row, plural)
    types = {kind for kind in types if isinstance(kind, str)} if isinstance(types, list) else set()
    return types or {getattr(row, single)}


def _completed_service_parts(row):
    """What a completed service counts as done: the parts it names, else every part its type lists."""
    named = _service_parts(row)[0]
    if named:
        return named
    return {part for kind in _record_types(row, 'service_types', 'service_type')
            for part in SERVICE_TYPE_TO_COMPONENTS.get(kind, ())}


def _completed_repair_parts(row, repair_components):
    """The same for a repair: a part named in its title, else every part its type lists."""
    named = _title_parts(row.title, history=True) if row.title else set()
    if named:
        return named
    return {part for kind in _record_types(row, 'repair_types', 'repair_type') for part in repair_components.get(kind, ())}


def latest_component_work(services, repairs, repair_components):
    """{component: the most recent completed service or repair that counts for it}.

    FIX-166. The Health page matched by broad type and by any word in titles and notes, so
    marking the brake pads done also cleared the brake fluid, and an inspection noting "no oil
    change performed" cleared the oil. A record that names a part now counts for that part only;
    one that names none still counts for every part its type lists, as a full service always did.
    Work on the same day is ordered by its reading, then service before repair, then by the later
    record, so the answer does not depend on the order rows happen to come back in.
    """
    def recency(candidate):
        row, is_service = candidate
        reading = row.odometer if row.odometer is not None else -1
        return (row.date, reading, is_service, row.id)

    # Only the best record so far is kept for each part, so the whole history can be streamed.
    latest = {}

    def consider(row, is_service, parts):
        candidate = (row, is_service)
        for part in parts:
            if part not in latest or recency(candidate) > recency(latest[part]):
                latest[part] = candidate

    for row in services:
        consider(row, True, _completed_service_parts(row))
    for row in repairs:
        consider(row, False, _completed_repair_parts(row, repair_components))
    return {part: row for part, (row, _) in latest.items()}


def _reading(value, unit):
    return value if unit and type(value) is int and 0 <= value <= 2147483647 else None


def _work(kind, record_id, source, title, parts, day, mileage, unit):
    return {
        'kind': kind, 'id': record_id, 'source_service_id': source, 'title': title or '',
        'components': [key for key in MAINTENANCE_INTERVALS if key in parts],
        'due_date': day.isoformat() if day else None, 'due_mileage': _reading(mileage, unit),
    }


def service_work(vehicle, today, unit, history):
    # Stream narrow projections, including services without a pointer. Such
    # an entry can supersede an older booking even when its odometer is blank.
    query = db.select(
        ServiceEntry.id, ServiceEntry.revision, ServiceEntry.title, ServiceEntry.date, ServiceEntry.odometer,
        ServiceEntry.service_type, ServiceEntry.service_types, ServiceEntry.next_due_date,
        ServiceEntry.next_due_mileage, Reminder.id.label('linked_id'),
        Reminder.title.label('linked_title'), Reminder.due_date, Reminder.due_mileage,
        Reminder.completed, Reminder.dismissed, Reminder.maintenance_component,
    ).select_from(ServiceEntry).outerjoin(Reminder, db.and_(
        Reminder.source_service_id == ServiceEntry.id, Reminder.vehicle_id == vehicle.id,
        Reminder.user_id == vehicle.user_id,
    )).where(
        ServiceEntry.vehicle_id == vehicle.id, ServiceEntry.user_id == vehicle.user_id,
    ).order_by(ServiceEntry.date.desc(), ServiceEntry.id.desc(),
               Reminder.completed, Reminder.dismissed, Reminder.maintenance_component, Reminder.id)

    latest_by_type = {}
    last_id = None
    for row in db.session.execute(query.execution_options(yield_per=128)):
        # Legacy imports can contain duplicate links. Prefer an active one
        # and present the booking and its next occurrence only once.
        if row.id == last_id:
            continue
        last_id = row.id
        specific, possible = _service_parts(row)
        if row.date <= today:
            for part in specific:
                if part not in history:
                    history[part] = {'id': row.id, 'revision': row.revision,
                                     'title': row.title or '', 'date': row.date.isoformat(),
                                     'odometer': _reading(row.odometer, unit)}
        else:
            yield _work('service', row.id, row.id, row.title, possible, row.date, None, unit)

        # Match process_due_services exactly. An entry can establish the
        # latest reading for a secondary part without retiring a scheduled
        # obligation. Only a later date for the same primary type retires it.
        newer = latest_by_type.setdefault(row.service_type, row.date) > row.date
        # A selected reminder is shown by its own component, including when
        # manually edited. Its link still consumes the service follow-up.
        if newer or row.maintenance_component:
            continue
        if row.linked_id is not None:
            # A closed reminder still consumes its source pointer.
            if not row.completed and not row.dismissed:
                possible.update(_title_parts(row.linked_title))
                yield _work('reminder', row.linked_id, row.id, row.linked_title, possible,
                            row.due_date, row.due_mileage, unit)
        elif row.next_due_date or row.next_due_mileage is not None:
            yield _work('next_due', row.id, row.id, row.title, possible,
                        row.next_due_date, row.next_due_mileage, unit)


def standalone_work(vehicle, unit, limit=None):
    query = db.select(
        Reminder.id, Reminder.title, Reminder.reminder_type, Reminder.due_date, Reminder.due_mileage,
    ).where(
        Reminder.user_id == vehicle.user_id, Reminder.vehicle_id == vehicle.id,
        Reminder.source_service_id.is_(None), Reminder.maintenance_component.is_(None),
        Reminder.completed.is_(False), Reminder.dismissed.is_(False),
    ).order_by(Reminder.due_date, Reminder.id).limit(limit)
    for row in db.session.execute(query.execution_options(yield_per=128)):
        parts = _title_parts(row.title)
        parts.update(SERVICE_TYPE_TO_COMPONENTS.get(row.reminder_type, ()))
        if row.reminder_type in MAINTENANCE_INTERVALS:
            parts.add(row.reminder_type)
        yield _work('reminder', row.id, None, row.title, parts, row.due_date, row.due_mileage, unit)


def _selected(vehicle, history, unit):
    # Narrow projection, retaining just the latest settings and active row
    # for each part. Never depend on the 100-row display limit for editing.
    query = db.select(
        Reminder.id, Reminder.revision, Reminder.title, Reminder.maintenance_component,
        Reminder.maintenance_service_id, Reminder.maintenance_basis, Reminder.source_service_id,
        Reminder.notify_email, Reminder.notify_push, Reminder.notify_days_before,
        Reminder.due_date, Reminder.due_mileage, Reminder.completed, Reminder.dismissed,
    ).where(
        Reminder.vehicle_id == vehicle.id, Reminder.user_id == vehicle.user_id,
        Reminder.maintenance_component.isnot(None),
    ).order_by(Reminder.id.desc())
    preferences, active, closed = {}, {}, set()
    work = []
    for row in db.session.execute(query.execution_options(yield_per=128)):
        key = row.maintenance_component
        basis = row.maintenance_basis
        channels = dict(notify_email=row.notify_email, notify_push=row.notify_push,
                        notify_days_before=row.notify_days_before)
        preferences.setdefault(key, dict(channels, months=basis['months'], distance=basis['distance']))
        if row.completed or row.dismissed:
            if row.maintenance_service_id == history.get(key, {}).get('id'):
                closed.add(key)
            continue
        item = _work('reminder', row.id, row.source_service_id, row.title, {key},
                     row.due_date, row.due_mileage, unit)
        work.append(item)
        active[key] = dict(channels, id=row.id, revision=row.revision, title=row.title,
                           service_id=row.maintenance_service_id, manual=basis['manual'], basis=basis,
                           due_date=item['due_date'], due_mileage=item['due_mileage'])
    return preferences, active, closed, work


def preview_inputs(vehicle, today):
    unit = distance_unit(vehicle.distance_unit)
    intervals = confirmed_intervals(vehicle)
    history = {}
    # Always consume the full service stream for history, even on busy cars.
    upcoming = nsmallest(MAX_WORK + 1, service_work(vehicle, today, unit, history),
                         key=lambda item: (item['due_date'] or '', item['id']))
    preferences, active, closed, work = _selected(vehicle, history, unit)
    work.extend(upcoming)
    remaining = MAX_WORK + 1 - len(work)
    if remaining > 0:
        work.extend(standalone_work(vehicle, unit, remaining))
    return {
        'maintenance_version': 1,
        'vehicle_id': vehicle.id, 'revision': vehicle.revision, 'today': today.isoformat(),
        'distance_unit': unit, 'current_mileage': _reading(vehicle.current_mileage, unit),
        'components': [{'key': key, 'interval': value, 'last_service': history.get(key),
                        'scheduled': active.get(key), 'closed': key in closed and key not in active,
                        'preferences': preferences.get(key)} for key, value in intervals.items()],
        'work': work[:MAX_WORK], 'work_truncated': len(work) > MAX_WORK,
    }
