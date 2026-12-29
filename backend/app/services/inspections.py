"""Per-vehicle inspection occurrences. Account checklist ticks are independent."""
import re
from datetime import date

from sqlalchemy.orm.attributes import flag_modified

from app import db
from app.models import InspectionResult, Todo, Vehicle
from app.models.appointment import WORKSHOP_VERSION
from app.models.inspection import VALID_STATUSES
from app.models.todo import TASK_OPTIONS_VERSION, task_options
from app.services.task_options import apply_task_options
from app.utils.timeutils import isoformat_utc, utc_naive_now

HISTORY_LIMIT = 20
INSPECTION_VERSION = 1
TASK_VERSION = 1

# Predefined checklist templates
SEASONAL_CHECKLISTS = {
    'winter': {
        'id': 'winter',
        'season_months': [10, 11, 12, 1, 2],  # Oct-Feb
        'items': [
            'winter_tires',
            'antifreeze',
            'battery_check',
            'heater_defroster',
            'wiper_blades',
            'washer_fluid',
            'emergency_kit',
            'lights_check',
        ]
    },
    'summer': {
        'id': 'summer',
        'season_months': [5, 6, 7, 8, 9],  # May-Sep
        'items': [
            'ac_check',
            'coolant_level',
            'tire_pressure',
            'oil_level',
            'brake_inspection',
            'spare_tire',
            'first_aid_kit',
            'roadside_kit',
        ]
    },
    'pre_purchase': {
        'id': 'pre_purchase',
        'season_months': None,  # Always available
        'items': [
            'exterior_inspection',
            'interior_inspection',
            'engine_check',
            'test_drive',
            'history_report',
            'mechanic_inspection',
            'documentation_check',
            'price_negotiation',
        ]
    },
    'state_inspection': {
        'id': 'state_inspection',
        'season_months': None,  # User-configurable
        'items': [
            'lights_signals',
            'brakes_test',
            'tires_condition',
            'steering_suspension',
            'exhaust_emissions',
            'windshield_wipers',
            'horn_mirrors',
            'seatbelts_safety',
        ]
    }
}


def valid_month_list(raw):
    """Coerce arbitrary input into a sorted, de-duped list of month ints 1-12.

    Returns [] for anything unusable — callers treat [] as "no restriction"
    (year-round), so bad input can never hide a checklist entirely. Raises
    ValueError only when an explicit out-of-range month is supplied so the
    settings route can 400 on it.
    """
    if not raw:
        return []
    if not isinstance(raw, list):
        raise ValueError('months must be a list')
    out = set()
    for m in raw:
        try:
            mi = int(m)
        except (TypeError, ValueError, OverflowError):
            raise ValueError('months must be integers')
        if mi < 1 or mi > 12:
            raise ValueError('month out of range 1-12')
        out.add(mi)
    return sorted(out)


def season_months(checklist_id, preferences):
    if checklist_id == 'state_inspection':
        settings = preferences.get('checklist_settings', {})
        try:
            return valid_month_list(settings.get('state_inspection_months')) or None
        except ValueError:
            # Unusable settings from a legacy account mean year-round.
            return None
    return SEASONAL_CHECKLISTS[checklist_id]['season_months']


def season_year(checklist_id, preferences, today):
    """Use the start year of the annual cycle, even outside the display months.

    Find the start of a run crossing December/January before considering
    other configured months. Unrestricted checklists use the calendar year.
    """
    months = season_months(checklist_id, preferences) or []
    if not months or len(months) == 12:
        return today.year
    if 1 in months and 12 in months:
        start = 12
        while start - 1 in months:
            start -= 1
    else:
        start = min(months)
    return today.year if today.month >= start else today.year - 1


class InspectionError(Exception):
    def __init__(self, code, message, status=409):
        super().__init__(message)
        self.code = code
        self.status = status


def _invalid():
    raise InspectionError('INVALID_INSPECTION', 'Check the inspection item, result and note.', 400)


def _changed():
    raise InspectionError('INSPECTION_CHANGED', 'The inspection has changed. Reload the checklist.')


def _stale():
    raise InspectionError('REVISION_CONFLICT', 'The vehicle or result has changed. Reload the checklist.')


def _positive(value, limit=2**53 - 1):
    return type(value) is int and 0 < value <= limit


def valid_text(value):
    return isinstance(value, str) and bool(value.strip()) and not re.search(r'[\x00\ud800-\udfff]', value)


def _catalogue(checklist_id, preferences):
    labels = dict.fromkeys(SEASONAL_CHECKLISTS[checklist_id]['items'])
    custom = preferences.get('seasonal_checklists', {}).get(checklist_id, {}).get('custom_items', [])
    for item in custom:
        key, label = item.get('id'), item.get('label')
        if (isinstance(key, str) and re.fullmatch(r'custom_[0-9a-f]{12}', key)
                and valid_text(label) and len(label) <= 80):
            labels[key] = label
    return labels


def _context(user, vehicle_id, checklist_id, today, *, write=False):
    if checklist_id not in SEASONAL_CHECKLISTS or not _positive(vehicle_id, 2147483647):
        _invalid()
    query = db.select(Vehicle.revision, Vehicle.archived).where(
        Vehicle.id == vehicle_id, Vehicle.user_id == user.id)
    if write:
        # Same order as restore and archive. The import lock also reserves
        # SQLite's writer before the first read of the current occurrence.
        from app.services.import_identity import lock_imports
        lock_imports(user.id)
        query = query.with_for_update(key_share=True)
    vehicle = db.session.execute(query).one_or_none()
    if vehicle is None:
        raise InspectionError('NOT_FOUND', 'Vehicle not found.', 404)
    if vehicle.archived:
        raise InspectionError('VEHICLE_ARCHIVED', 'Restore this vehicle before inspecting it.')
    if write:
        # A custom item may have been removed while waiting for the lock.
        db.session.refresh(user, attribute_names=['preferences'], with_for_update={'key_share': True})
    prefs = user.preferences or {}
    labels = _catalogue(checklist_id, prefs)
    year = season_year(checklist_id, prefs, today)
    records = InspectionResult.query.filter_by(
        user_id=user.id, vehicle_id=vehicle_id, checklist_id=checklist_id)
    # A reset closes all stored results together. The next occurrence has
    # no rows until an item is inspected, even on repeated GETs or retries.
    # Changing the state-inspection months must not reopen last year's
    # results once this vehicle has recorded a newer season.
    last = records.filter(InspectionResult.season_year.between(year, today.year)).with_entities(
        InspectionResult.season_year, InspectionResult.occurrence, InspectionResult.reset_at
    ).order_by(InspectionResult.season_year.desc(), InspectionResult.occurrence.desc()).first()
    if last:
        year = last.season_year
    number = (last.occurrence + int(last.reset_at is not None)) if last else 1
    scope = dict(inspection_version=INSPECTION_VERSION, vehicle_id=vehicle_id,
                 vehicle_revision=vehicle.revision, checklist_id=checklist_id,
                 season_year=year, occurrence=number)
    current = records.filter_by(season_year=year, occurrence=number, reset_at=None)
    # A removed custom item can be the only saved result. It belongs in
    # history, but the owner may still want to start a new inspection.
    return scope, labels, records, current, last is not None and last.reset_at is None


def _with_task(results):
    """Only project fields needed by the checklist. Keep the two bounded reads."""
    return results.outerjoin(Todo, db.and_(
        Todo.id == InspectionResult.todo_id, Todo.user_id == InspectionResult.user_id,
        Todo.vehicle_id == InspectionResult.vehicle_id,
    )).add_columns(Todo.id.label('task_id'), Todo.title, Todo.priority, Todo.completed, Todo.due_date,
                   Todo.estimate_amount, Todo.estimate_currency, Todo.reminder_enabled)


def _item(key, label, record):
    if record is None:
        return dict(item_id=key, custom_label=label, id=None, revision=None,
                    status='unchecked', note=None, updated_at=None, task=None)
    row = record.InspectionResult
    task = None
    if row.task_linked_at is not None:
        state = 'completed' if record.completed else 'open'
        task = dict(state=state if record.task_id else 'deleted', id=record.task_id,
                    title=record.title, priority=record.priority,
                    due_date=record.due_date.isoformat() if record.due_date else None)
        if record.task_id:
            task.update(task_options(record))
    return dict(item_id=key, custom_label=row.custom_label, id=row.id, revision=row.revision,
                status=row.status, note=row.note, updated_at=isoformat_utc(row.updated_at), task=task)


def snapshot(user, vehicle_id, checklist_id, today, before):
    """Return current results and one page of earlier or removed items."""
    scope, labels, records, current, can_reset = _context(user, vehicle_id, checklist_id, today)
    visible = {r.InspectionResult.item_id: r for r in
               _with_task(current).filter(InspectionResult.item_id.in_(labels))}
    history = records.filter(db.or_(
        InspectionResult.season_year != scope['season_year'],
        InspectionResult.occurrence != scope['occurrence'],
        InspectionResult.reset_at.isnot(None), InspectionResult.item_id.not_in(labels)))
    if before is not None:
        if not re.fullmatch(r'[1-9][0-9]{0,9}', before) or int(before) > 2147483647:
            _invalid()
        history = history.filter(InspectionResult.id < int(before))
    page = _with_task(history).order_by(InspectionResult.id.desc()).limit(HISTORY_LIMIT + 1).all()
    earlier = []
    for record in page[:HISTORY_LIMIT]:
        row = record.InspectionResult
        earlier.append(dict(**_item(row.item_id, row.custom_label, record),
                            season_year=row.season_year, occurrence=row.occurrence,
                            reset_at=isoformat_utc(row.reset_at)))
    return dict(
        **scope, can_reset=can_reset, task_version=TASK_VERSION, task_options_version=TASK_OPTIONS_VERSION,
        workshop_version=WORKSHOP_VERSION,
        items=[_item(key, label, visible.get(key)) for key, label in labels.items()],
        history=earlier, history_next=earlier[-1]['id'] if len(page) > HISTORY_LIMIT else None,
    )


def _record(user, scope, labels, current, data):
    key, status, note = data.get('item_id'), data.get('status'), data.get('note')
    if not isinstance(key, str) or not isinstance(status, str) or status not in VALID_STATUSES:
        _invalid()
    if key not in labels:
        _changed()
    if note is not None:
        if not isinstance(note, str) or len(note) > 500 or re.search(r'[\x00\ud800-\udfff]', note):
            _invalid()
        note = note.strip() or None
        if note and status != 'failed':
            _invalid()
    revision = data.get('result_revision')
    if 'result_revision' not in data or (revision is not None and not _positive(revision)):
        _invalid()
    row = current.filter_by(item_id=key).one_or_none()
    if revision != (row.revision if row else None):
        _stale()
    if row is None:
        if status == 'unchecked':
            _invalid()
        row = InspectionResult(user_id=user.id, vehicle_id=scope['vehicle_id'],
                               checklist_id=scope['checklist_id'], season_year=scope['season_year'],
                               occurrence=scope['occurrence'], item_id=key, custom_label=labels[key])
        db.session.add(row)
    elif row.custom_label != labels[key]:
        _changed()
    row.status, row.note = status, note
    return row


def _reset(labels, current, data):
    # Compare the entire visible set, not just a count. A stale tab must
    # never reset a result changed or added by someone else.
    expected = data.get('results')
    if not isinstance(expected, list) or len(expected) > len(labels):
        _invalid()
    if any(not isinstance(ref, dict) or not _positive(ref.get('id'))
           or not _positive(ref.get('revision')) for ref in expected):
        _invalid()
    seen = {(ref['id'], ref['revision']) for ref in expected}
    actual = set(current.with_entities(InspectionResult.id, InspectionResult.revision).filter(
        InspectionResult.item_id.in_(labels)))
    if len(seen) != len(expected) or seen != actual:
        _stale()
    # Include any removed custom items, preserving the original edit time.
    current.update({InspectionResult.reset_at: utc_naive_now(),
                    InspectionResult.updated_at: InspectionResult.updated_at,
                    InspectionResult.revision: InspectionResult.revision + 1},
                   synchronize_session='fetch')


def _write_context(user, vehicle_id, checklist_id, today, data):
    if not isinstance(data, dict) or not all(_positive(data.get(k)) for k in (
            'season_year', 'occurrence', 'vehicle_revision')):
        _invalid()
    scope, labels, _, current, can_reset = _context(user, vehicle_id, checklist_id, today, write=True)
    if scope['vehicle_revision'] != data['vehicle_revision']:
        _stale()
    if scope['season_year'] != data['season_year'] or scope['occurrence'] != data['occurrence']:
        _changed()
    return scope, labels, current, can_reset


def submit(user, vehicle_id, checklist_id, today, data, *, reset=False):
    scope, labels, current, can_reset = _write_context(user, vehicle_id, checklist_id, today, data)
    row = None
    if reset:
        if not can_reset:
            _invalid()
        _reset(labels, current, data)
    else:
        row = _record(user, scope, labels, current, data)
    db.session.flush()
    # Keep notes and unrelated history out of durable operation receipts.
    return dict(**scope, action='reset' if reset else 'save', result_id=row.id if row else None)


def link_task(user, vehicle_id, checklist_id, today, data):
    """Save the reviewed fields and claim the finding in one transaction.

    The same owner lock protects saves, resets and imports. A second tab can
    discover the winning task, but cannot overwrite it or revive a deletion.
    """
    scope, labels, current, _ = _write_context(user, vehicle_id, checklist_id, today, data)
    if (data.keys() - {'vehicle_revision', 'season_year', 'occurrence', 'item_id',
                       'result_id', 'result_revision', 'title', 'description', 'priority', 'due_date',
                       'estimate_amount', 'estimate_currency', 'reminder_enabled'}
            or not _positive(data.get('result_id'), 2147483647)
            or not _positive(data.get('result_revision')) or not isinstance(data.get('item_id'), str)):
        _invalid()
    key = data['item_id']
    if key not in labels:
        _changed()
    result = current.filter_by(id=data['result_id'], item_id=key).with_for_update().one_or_none()
    if not result or result.custom_label != labels[key] or result.status != 'failed':
        _changed()
    receipt = dict(**scope, action='task', result_id=result.id)
    if result.task_linked_at is not None:
        if not result.todo_id or not Todo.query.filter_by(
                user_id=user.id, vehicle_id=vehicle_id, id=result.todo_id).with_entities(Todo.id).first():
            _changed()
        return dict(**receipt, todo_id=result.todo_id, created=False)
    if data['result_revision'] != result.revision:
        _stale()

    # The mutation wrapper validates the Todo column types, date bounds and
    # lengths. This workflow requires a specific day and a one-off task.
    title, description = data.get('title'), data.get('description')
    priority, due = data.get('priority'), data.get('due_date')
    if (not valid_text(title) or priority not in ('low', 'medium', 'high')
            or not isinstance(due, str) or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', due)
            or (description is not None and (len(description) > 2000 or re.search(r'[\x00\ud800-\udfff]', description)))):
        raise InspectionError('INVALID_TASK', 'Check the task title, description, priority and due date.', 400)
    todo = Todo(user_id=user.id, vehicle_id=vehicle_id, title=title.strip(),
                description=(description or '').strip() or None, priority=priority,
                due_date=date.fromisoformat(due), recurring=False, completed=False)
    apply_task_options(todo, data, user)
    db.session.add(todo)
    db.session.flush()
    result.task_linked_at = utc_naive_now()
    result.todo_id = todo.id
    # Link changes advance the revision but keep the inspection timestamp.
    flag_modified(result, 'updated_at')
    return dict(**receipt, todo_id=todo.id, created=True)
