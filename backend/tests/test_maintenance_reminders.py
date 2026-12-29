"""F03-D. Selected occurrences, service completion and real reminder scheduling."""
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from threading import Barrier

import pytest

from app import db
from app.models import Reminder, ServiceEntry, User, Vehicle
from app.services import check_due_reminders, process_due_services
from app.services.due import build_due_items
from app.utils.timeutils import utc_today

URL = '/api/reminders/maintenance'


@pytest.fixture
def car(user):
    car = Vehicle(user_id=user.id, name='Garage', distance_unit='miles', current_mileage=12000,
                  maintenance_intervals={'oil_change': 6500, 'spark_plugs': 'disabled'})
    db.session.add(car)
    db.session.commit()
    return car


def oil(car, **kwargs):
    fields = dict(user_id=car.user_id, vehicle_id=car.id, title='Oil', service_type='oil_change',
                  date=date(2024, 2, 29), odometer=10000)
    row = ServiceEntry(**(fields | kwargs))
    db.session.add(row)
    db.session.commit()
    return row


def proposal(car, service=None, **changes):
    return dict(vehicle_id=car.id, vehicle_revision=car.revision, title='Oil change', component='oil_change',
                service_id=service.id if service else None, service_revision=service.revision if service else None,
                date=service.date.isoformat() if service else '2024-02-29', months=12,
                odometer=service.odometer if service else 0, distance=6500,
                notify_push=True, notify_email=False, notify_days_before=2,
                reminder_id=None, reminder_revision=None) | changes


def preview(client, headers, car, key='oil_change'):
    data = client.get(f'/api/vehicles/{car.id}/maintenance-preview', headers=headers).json
    assert data['maintenance_version'] == 1
    return next(item for item in data['components'] if item['key'] == key), data['work']


def test_receipt_pointer_replay_and_delivery_are_one_occurrence(app, car, client, auth_headers, monkeypatch):
    entry = oil(car, next_due_date=date(2025, 2, 28), next_due_mileage=16500)
    body = proposal(car, entry)
    headers = auth_headers(car.user_id)
    keyed = dict(headers, **{'Idempotency-Key': 'test-maintenance-oil-1', 'X-GearCargo-Mutation-Version': '1'})
    first = client.post(URL, headers=keyed, json=body)
    assert first.status_code == 201
    row = first.json['reminder']
    assert row['due_date'] == '2025-02-28' and row['due_mileage'] == 16500
    assert row['maintenance_service_id'] == row['source_service_id'] == entry.id
    assert row['maintenance_component'] == 'oil_change'
    assert not row['notify_email'] and row['notify_push'] and row['notify_days_before'] == 2
    replay = client.post(URL, headers=keyed, json=body)
    assert replay.json == first.json and replay.headers['Idempotent-Replay'] == 'true'
    assert client.post(URL, headers=keyed, json=body | {'months': 10}).status_code == 409
    second = client.post(URL, headers=headers, json=body)
    assert second.status_code == 200 and second.json['outcome'] == 'unchanged'
    assert second.json['reminder'] == row
    item, work = preview(client, headers, car)
    assert item['scheduled']['id'] == row['id']
    assert [(r['kind'], r['id']) for r in work] == [('reminder', row['id'])]
    calls = []
    monkeypatch.setattr('app.routes.push.send_push_to_user', lambda *a, **kw: calls.append(kw) or 1)
    from app.services.email_service import get_service_alerts, get_reminder_alerts
    for _ in range(2):
        process_due_services(app)
        check_due_reminders(app)
    assert len(calls) == 1
    assert get_service_alerts(car.user_id) == get_reminder_alerts(car.user_id) == []
    db.session.expire_all()
    assert Reminder.query.count() == 1
    assert [r['kind'] for r in build_due_items(car.user_id) if r['kind'] in ('service', 'reminder')] == ['reminder']
    assert client.post(URL, headers=headers, json=body).json['outcome'] == 'unchanged'
    check_due_reminders(app)
    assert len(calls) == 1
    assert client.post(f"/api/reminders/{row['id']}/complete", headers=headers).status_code == 200
    assert client.post(URL, headers=headers, json=body | {'months': 24}).json['code'] == 'MAINTENANCE_CLOSED'
    process_due_services(app)
    assert not [r for r in build_due_items(car.user_id) if r['kind'] in ('service', 'reminder')]
    assert Reminder.query.one().completed


def test_new_service_then_explicit_new_interval_keeps_only_next(app, car, client, auth_headers):
    start = oil(car)
    body = proposal(car, start)
    headers = auth_headers(car.user_id)
    first = client.post(URL, headers=headers, json=body).json['reminder']
    for day in ('2023-01-01', (utc_today() + timedelta(days=10)).isoformat()):
        # Other parts and older records cannot consume this occurrence.
        oil(car, date=date.fromisoformat(day), service_type='coolant' if day != '2023-01-01' else 'oil_change')
    process_due_services(app)
    assert not Reminder.query.one().completed
    response = client.post('/api/services', headers=headers, json={
        'vehicle_id': car.id, 'service_types': ['air_filter', 'oil_change'], 'date': utc_today().isoformat(),
        'amount': 25, 'odometer': 19000})
    assert response.status_code == 201
    db.session.expire_all()
    latest = db.session.get(ServiceEntry, response.json['entry']['id'])
    assert Reminder.query.one().completed
    for _ in range(2):
        assert client.put(f'/api/vehicles/{car.id}', headers=headers,
                          json={'maintenance_intervals': {'oil_change': 9000}}).status_code == 200
    db.session.expire_all()
    assert client.post(URL, headers=headers, json=body).status_code == 409
    item, _ = preview(client, headers, car)
    assert not item['closed'] and item['scheduled'] is None
    assert item['last_service']['revision'] == latest.revision
    assert item['preferences'] == dict(notify_email=False, notify_push=True,
                                       notify_days_before=2, months=12, distance=6500)
    new = proposal(car, latest, distance=9000)
    second = client.post(URL, headers=headers, json=new)
    assert second.status_code == 201
    row = second.json['reminder']
    assert row['id'] != first['id'] and row['due_mileage'] == 28000
    changed = new | dict(reminder_id=row['id'], reminder_revision=row['revision'], distance=8800)
    edited = client.post(URL, headers=headers, json=changed)
    assert edited.json['outcome'] == 'updated' and edited.json['reminder']['due_mileage'] == 27800
    assert client.post(URL, headers=headers, json=changed | dict(distance=200)).status_code == 409
    for _ in range(2):
        process_due_services(app)
    db.session.expire_all()
    assert Reminder.query.count() == 2
    assert Reminder.query.filter_by(completed=False, dismissed=False).one().id == row['id']
    assert client.post(f'/api/vehicles/{car.id}/health/actions/complete', headers=headers,
                       json={'component': 'oil_change', 'mileage': 20000}).status_code == 201
    assert not Reminder.query.filter_by(completed=False).count()


def test_mileage_only_snooze_archive_edit_and_manual_protection(app, car, client, auth_headers, monkeypatch):
    headers = auth_headers(car.user_id)
    body = proposal(car, date=None, months=None, distance=15000)
    row = client.post(URL, headers=headers, json=body).json['reminder']
    assert row['due_date'] is None and row['due_mileage'] == 15000 and not row['is_overdue']
    url = f"/api/reminders/{row['id']}"
    assert client.put(url, headers=headers, json={'due_mileage': None}).status_code == 400
    assert client.put(url, headers=headers, json={'repeat_interval': '1_month'}).status_code == 400
    calls = []
    monkeypatch.setattr('app.routes.push.send_push_to_user', lambda *a, **kw: calls.append(kw) or 1)
    check_due_reminders(app)
    assert not calls
    car.archived = True
    car.current_mileage = 16000
    db.session.commit()
    assert client.post(URL, headers=headers, json=body).json['code'] == 'VEHICLE_ARCHIVED'
    check_due_reminders(app)
    assert not calls
    car.archived = False
    db.session.commit()
    check_due_reminders(app)
    check_due_reminders(app)
    assert len(calls) == 1
    db.session.expire_all()
    snoozed = client.post(url + '/snooze', headers=headers, json={'days': 10}).json['reminder']
    manual = client.put(url, headers=headers, json={'title': 'My special job', 'notify_push': False,
                                                   'due_mileage': 30000}).json['reminder']
    assert manual['maintenance_basis']['manual'] is True
    assert manual['snoozed_until'] == snoozed['snoozed_until']
    assert client.post(URL, headers=headers, json=proposal(car, reminder_id=row['id'],
                       reminder_revision=manual['revision'])).json['code'] == 'MAINTENANCE_MANUAL'
    oil(car, date=utc_today(), odometer=16000)
    process_due_services(app)
    db.session.expire_all()
    assert Reminder.query.one().to_dict() == manual


def test_selection_validates_scope_revisions_and_triggers(car, client, auth_headers):
    headers = auth_headers(car.user_id)
    other = User(username='another', email='another@example.com', is_active=True)
    other.set_password('Test-only-password-123')
    db.session.add(other)
    db.session.commit()
    entry = oil(car)
    body = proposal(car, entry)
    assert client.post(URL, json=body, headers=auth_headers(other.id)).status_code == 404
    for change in (dict(service_id=entry.id + 1), dict(service_revision=entry.revision + 1),
                   dict(vehicle_revision=car.revision + 1), dict(reminder_id=1, reminder_revision=1)):
        assert client.post(URL, json=body | change, headers=headers).status_code == 409
    for change in (dict(component='spark_plugs'), dict(component='other'),
                   dict(months=0), dict(months=601), dict(months=True), dict(distance=500001),
                   dict(date='2024-02-30'), dict(date=(utc_today() + timedelta(days=1)).isoformat()),
                   dict(odometer=2147483647), dict(distance=-1), dict(odometer=None),
                   dict(months=None, distance=None), dict(notify_days_before=366), dict(date=None)):
        response = client.post(URL, json=body | change, headers=headers)
        assert response.status_code == 400, (change, response.json)
    assert not Reminder.query.count()
    car.distance_unit = None
    db.session.commit()
    body = proposal(car, entry)
    assert client.post(URL, json=body, headers=headers).status_code == 400
    body.update(distance=None, odometer=None)
    assert client.post(URL, json=body, headers=headers).status_code == 201
    entry.title = 'Changed service'
    db.session.commit()
    assert client.post(URL, json=body, headers=headers).json['code'] == 'REVISION_CONFLICT'
    assert Reminder.query.one().due_mileage is None


def test_full_conflict_check_including_work_outside_preview(app, car, client, auth_headers):
    headers = auth_headers(car.user_id)
    entry = oil(car, next_due_mileage=16000)
    body = proposal(car, entry)
    assert client.post(URL, json=body, headers=headers).json['code'] == 'MAINTENANCE_MATCH'
    entry.next_due_mileage = None
    db.session.add_all(Reminder(vehicle_id=car.id, user_id=car.user_id, title=f'Task {i}',
                               due_date=date(2025, 2, 28)) for i in range(110))
    last = Reminder(user_id=car.user_id, vehicle_id=car.id, title='Schimb ulei',
                    due_date=utc_today() + timedelta(days=30))
    db.session.add(last)
    db.session.commit()
    body = proposal(car, entry)
    _, work = preview(client, headers, car)
    assert len(work) == 100 and last.id not in {r['id'] for r in work}
    assert client.post(URL, json=body, headers=headers).json['code'] == 'MAINTENANCE_MATCH'
    last.mark_complete()
    db.session.commit()
    # An unrelated task with the same date never blocks the save.
    assert client.post(URL, json=body, headers=headers).status_code == 201
    assert Reminder.query.filter_by(maintenance_component='oil_change').count() == 1


def test_dismissal_undo_cannot_duplicate_next_occurrence(app, car, client, auth_headers):
    headers = auth_headers(car.user_id)
    first = proposal(car, date=utc_today().isoformat(), odometer=0)
    row = client.post(URL, headers=headers, json=first).json['reminder']
    ref = dict(kind='reminder', ref_id=row['id'])
    for action in ('dismiss', 'undismiss', 'dismiss'):
        assert client.post(f'/api/due/{action}', headers=headers, json=ref).status_code == 200
    assert client.post(URL, json=first, headers=headers).json['code'] == 'MAINTENANCE_CLOSED'
    assert client.post(URL, json=first | dict(odometer=12000), headers=headers).status_code == 201
    assert client.post('/api/due/undismiss', headers=headers, json=ref).status_code == 409
    assert Reminder.query.filter_by(dismissed=False).count() == 1
    assert client.post(f'/api/vehicles/{car.id}/health/actions/complete', headers=headers,
                       json={'component': 'oil_change'}).status_code == 201
    assert Reminder.query.filter_by(dismissed=False).one().completed


@pytest.mark.parametrize('closed', [False, True])
def test_pointer_added_after_save_and_later_service_catchup(app, car, client, auth_headers, closed):
    headers = auth_headers(car.user_id)
    entry = oil(car)
    first = client.post(URL, headers=headers, json=proposal(car, entry)).json['reminder']
    url = f"/api/reminders/{first['id']}"
    if closed:
        assert client.post(url + '/complete', headers=headers).status_code == 200
    assert client.put(f'/api/services/{entry.id}', headers=headers, json={'next_due_mileage': 11500}).status_code == 200
    for _ in range(2):
        process_due_services(app)
    db.session.expire_all()
    row = Reminder.query.one()
    assert row.source_service_id == entry.id and row.completed == closed
    assert row.due_mileage == 16500 and not row.notify_email
    if closed:
        assert client.delete(url, headers=headers).status_code == 200
        process_due_services(app)
        assert Reminder.query.one().dismissed
        return
    # A future booking is not completion. Catch up once it becomes actual
    # work, but never while the vehicle is archived.
    booking = oil(car, date=utc_today() + timedelta(days=1), odometer=18000)
    process_due_services(app)
    db.session.expire_all()
    assert not row.completed and not row.dismissed
    booking.date = utc_today()
    car.archived = True
    db.session.commit()
    process_due_services(app)
    assert not Reminder.query.one().completed
    car.archived = False
    db.session.commit()
    process_due_services(app)
    db.session.expire_all()
    assert Reminder.query.one().completed


def test_email_preferences_and_snooze_survive_schedule_update(car, client, auth_headers):
    from app.services.email_service import get_service_alerts, get_reminder_alerts
    headers = auth_headers(car.user_id)
    body = proposal(car, date=utc_today().replace(day=1).isoformat(), months=1,
                    distance=None, odometer=None)
    row = client.post(URL, headers=headers, json=body).json['reminder']
    assert not get_service_alerts(car.user_id, 40) and not get_reminder_alerts(car.user_id, 40)
    body.update(reminder_id=row['id'], reminder_revision=row['revision'], notify_email=True)
    assert client.post(URL, headers=headers, json=body).status_code == 200
    assert not get_service_alerts(car.user_id, 40) and len(get_reminder_alerts(car.user_id, 40)) == 1
    snoozed = client.post(f"/api/reminders/{row['id']}/snooze", headers=headers, json={'days': 3}).json['reminder']
    body.update(reminder_revision=snoozed['revision'], months=2)
    updated = client.post(URL, headers=headers, json=body).json['reminder']
    assert updated['snoozed_until'] == snoozed['snoozed_until']
    assert not get_reminder_alerts(car.user_id, 90)


def test_concurrent_saves_and_scheduler_share_one_pointer(app, car, auth_headers):
    headers = auth_headers(car.user_id)
    entry = oil(car, next_due_date=date(2025, 2, 28), next_due_mileage=16500)
    body = proposal(car, entry)
    db.session.commit()
    gate = Barrier(4, timeout=15)

    def attempt(n):
        gate.wait()
        if n < 2:
            process_due_services(app)
            return None
        with app.test_client() as client:
            reply = client.post(URL, json=body, headers=headers)
            return reply.status_code, reply.json.get('code') or reply.json.get('outcome')

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(attempt, range(4)))[2:]
    db.session.expire_all()
    saved = Reminder.query.one()
    assert saved.source_service_id == entry.id
    if saved.maintenance_component:
        assert sorted(results) == [(200, 'unchanged'), (201, 'created')]
    else:
        assert results == [(409, 'MAINTENANCE_MATCH')] * 2


def test_adopted_followup_has_only_one_calendar_event(app, user, car, client, auth_headers):
    from app.models import CalendarOutbox
    from app.services.calendar_outbox import enqueue_all
    from tests.test_calendar_outbox import configure

    configure(user)
    start = oil(car, next_due_date=date(2025, 2, 28))
    headers = auth_headers(car.user_id)
    service = CalendarOutbox.query.filter_by(entry_type='service', entry_id=start.id).one()
    assert service.operation == 'upsert'
    uid = service.uid
    created = client.post(URL, json=proposal(car, start, distance=None), headers=headers)
    assert created.status_code == 201
    reminder = created.json['reminder']
    for _ in range(2):
        db.session.expire_all()
        assert service.operation == 'delete' and service.uid == uid
        active = CalendarOutbox.query.filter_by(operation='upsert').one()
        assert active.entry_type == 'reminder' and active.entry_id == reminder['id']
        enqueue_all(user)
        db.session.commit()
    assert client.post(f"/api/reminders/{reminder['id']}/complete", headers=headers).status_code == 200
    process_due_services(app)
    assert CalendarOutbox.query.filter_by(operation='upsert').count() == 0


def test_separate_parts_on_one_service_keep_independent_schedules(app, car, client, auth_headers):
    from app.services import dedupe_duplicate_reminders

    headers = auth_headers(car.user_id)
    source = oil(car, service_types=['oil_change', 'air_filter'], next_due_mileage=16500)
    body = proposal(car, source, title='Workshop', months=None)
    for component in ['oil_change', 'air_filter']:
        reply = client.post(URL, json=body | dict(component=component), headers=headers)
        assert reply.status_code == 201
    for _ in range(2):
        dedupe_duplicate_reminders(app)
        process_due_services(app)
    db.session.expire_all()
    assert Reminder.query.filter_by(source_service_id=source.id).one().maintenance_component == 'oil_change'
    assert Reminder.query.filter_by(maintenance_service_id=source.id, dismissed=False).count() == 2
    oil(car, date=utc_today(), odometer=17000)
    process_due_services(app)
    db.session.expire_all()
    assert Reminder.query.filter_by(completed=False).one().maintenance_component == 'air_filter'
    assert Reminder.query.filter_by(completed=True).one().maintenance_component == 'oil_change'


def test_parallel_new_selection_without_preexisting_work(app, car, auth_headers):
    headers = auth_headers(car.user_id)
    body = proposal(car)
    db.session.commit()
    gate = Barrier(2, timeout=15)

    def submit(index):
        with app.test_client() as client:
            gate.wait()
            options = dict(headers, **{'Idempotency-Key': f'parallel-selection-{index}',
                                       'X-GearCargo-Mutation-Version': '1'})
            result = client.post(URL, json=body, headers=options)
            assert result.status_code in (200, 201)
            return result.json['outcome'], result.json['reminder']['id']

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(submit, range(2)))
    row = Reminder.query.one()
    assert sorted(results) == [('created', row.id), ('unchanged', row.id)]
