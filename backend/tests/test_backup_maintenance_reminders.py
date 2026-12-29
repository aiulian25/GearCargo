"""F03-D selected maintenance reminders survive upgrades, recovery and graph edits."""
from copy import deepcopy
from datetime import date
import importlib.util
from io import BytesIO
import json
from pathlib import Path

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import inspect, text
from sqlalchemy.exc import IntegrityError

from app import db
from app.models import CalendarOutbox, ImportIdentity, Reminder, ServiceEntry, Vehicle
from app.routes.backup import gather_user_data, import_backup_data
from app.services import process_due_services
from app.services.backup_schema import USER_BACKUP_VERSION, BackupSchemaError, prepare_backup
from app.services.import_identity import digest
from tests.test_backup_full_roundtrip import make_target


BASIS = {'date': '2024-02-29', 'odometer': 0, 'months': None, 'distance': 6500, 'manual': False}


def test_migration_roundtrip_preserves_existing_rows_and_refuses_loss(user):
    """Run the real migration against the configured test engine and its related tables."""
    path = Path(__file__).parents[1] / 'migrations/versions/f03d_maintenance_reminders.py'
    spec = importlib.util.spec_from_file_location('maintenance_migration', path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    uid = user.id
    db.session.remove()
    with db.engine.begin() as connection:
        migration.op = Operations(MigrationContext.configure(connection))
        migration.downgrade()
        cols = {c['name']: c for c in inspect(connection).get_columns('reminders')}
        assert 'maintenance_basis' not in cols and not cols['due_date']['nullable']
        connection.execute(text("""
            INSERT INTO reminders (user_id, title, due_date, due_mileage, notify_email)
            VALUES (:uid, 'Keep me', '2025-01-31', 25000, false)
        """), {'uid': uid})
        migration.upgrade()
        inspector = inspect(connection)
        assert next(c for c in inspector.get_columns('reminders') if c['name'] == 'due_date')['nullable']
        assert any(fk['constrained_columns'] == ['maintenance_service_id'] and
                   fk['options'].get('ondelete') == 'SET NULL' for fk in inspector.get_foreign_keys('reminders'))
        assert {'ix_reminders_maintenance_service_id', 'ix_reminders_source_service_id'} <= {
            index['name'] for index in inspector.get_indexes('reminders')}
        with pytest.raises(IntegrityError), connection.begin_nested():
            connection.execute(text("INSERT INTO reminders (user_id, title) VALUES (:uid, 'No trigger')"), {'uid': uid})
        connection.execute(text("""
            INSERT INTO reminders (user_id, title, maintenance_component, maintenance_basis, due_mileage)
            VALUES (:uid, 'Mileage', 'oil_change', :basis, 6500)
        """), {'uid': uid, 'basis': json.dumps(BASIS)})
        with pytest.raises(RuntimeError, match='pre-maintenance-reminder'):
            migration.downgrade()
    old, selected = Reminder.query.order_by(Reminder.id).all()
    assert old.title == 'Keep me' and old.due_date == date(2025, 1, 31)
    assert old.notify_email is False and old.due_mileage == 25000
    assert old.maintenance_component is old.maintenance_service_id is old.maintenance_basis is None
    assert selected.due_date is None and selected.maintenance_basis == BASIS
    assert selected.to_dict()['is_overdue'] is False and selected.days_until_due is None


def _garage(user):
    vehicle = Vehicle(user_id=user.id, name='Daily', distance_unit='miles')
    db.session.add(vehicle)
    db.session.flush()
    common = dict(user_id=user.id, vehicle_id=vehicle.id)
    service = ServiceEntry(**common, date=date(2024, 2, 29), odometer=0, service_type='oil_change',
                           next_due_mileage=6500, currency='GBP')
    db.session.add(service)
    db.session.flush()
    selected = Reminder(**common, title='Oil', reminder_type='maintenance', notify_email=False,
                        notify_push=True, due_mileage=6500, source_service_id=service.id,
                        maintenance_component='oil_change', maintenance_service_id=service.id,
                        maintenance_basis=BASIS.copy())
    db.session.add(selected)
    db.session.commit()
    return selected


@pytest.mark.parametrize('mode', ['merge', 'replace'])
@pytest.mark.parametrize('kind', ['json', 'zip'])
def test_restore_remaps_service_and_preserves_manual_choices(client, user, auth_headers, mode, kind):
    selected = _garage(user)
    personal = Reminder(user_id=user.id, vehicle_id=selected.vehicle_id, title='Keep my choice',
                        maintenance_component='cabin_filter', due_date=date(2026, 8, 31),
                        maintenance_basis={**BASIS, 'manual': True, 'months': 12, 'distance': None},
                        dismissed=True, notify_push=False, notify_days_before=9)
    db.session.add(personal)
    db.session.commit()
    export = client.post('/api/backup/export', headers=auth_headers(user.id), json={'format': kind})
    assert export.status_code == 200
    target = make_target()

    def restore():
        response = client.post('/api/backup/import', headers=auth_headers(target.id), data={
            'file': (BytesIO(export.data), f'garage.{kind}'), 'merge_mode': mode,
        })
        assert response.status_code == 200, response.json
        return response.json['imported']

    assert restore()['reminders'] == 2
    service = ServiceEntry.query.filter_by(user_id=target.id).one()
    restored = Reminder.query.filter_by(user_id=target.id, maintenance_component='oil_change').one()
    assert restored.maintenance_service_id == restored.source_service_id == service.id
    assert service.id != selected.maintenance_service_id and restored.vehicle_id == service.vehicle_id
    assert restored.maintenance_basis == BASIS and restored.notify_email is False
    assert restored.notify_push and restored.due_date is None and restored.due_mileage == 6500
    kept = Reminder.query.filter_by(user_id=target.id, maintenance_component='cabin_filter').one()
    assert kept.maintenance_basis == personal.maintenance_basis
    assert kept.dismissed and not kept.notify_push and kept.notify_days_before == 9
    assert kept.due_date == personal.due_date and kept.maintenance_service_id is None
    restored.title = 'Local title'
    restored.maintenance_basis = {**BASIS, 'manual': True}
    db.session.commit()
    assert restore()['exact_repeats'] == 4
    db.session.refresh(restored)
    assert restored.title == 'Local title' and restored.maintenance_basis['manual']
    assert Reminder.query.filter_by(user_id=target.id).count() == 2


@pytest.mark.parametrize('separate_auto', [False, True])
def test_deleting_source_retains_user_choice_as_manual(app, client, user, auth_headers, separate_auto):
    selected = _garage(user)
    if separate_auto:
        selected.source_service_id = None
        db.session.add(Reminder(user_id=user.id, vehicle_id=selected.vehicle_id, title='Service',
                                due_date=date(2025, 2, 28), source_service_id=selected.maintenance_service_id))
        db.session.commit()
    uid, sid, rid, revision = user.id, selected.maintenance_service_id, selected.id, selected.revision
    if db.engine.dialect.name == 'sqlite':
        db.session.execute(text('PRAGMA foreign_keys=ON'))
    result = client.delete(f'/api/services/{sid}', headers=auth_headers(uid))
    assert result.status_code == 200, result.json
    db.session.expire_all()
    assert db.session.get(ServiceEntry, sid) is None
    kept = db.session.get(Reminder, rid)
    assert kept.revision > revision
    assert kept.source_service_id is kept.maintenance_service_id is None
    assert kept.maintenance_basis == {**BASIS, 'manual': True}
    assert kept.due_mileage == 6500 and kept.notify_push and not kept.notify_email
    changed = client.put(f'/api/reminders/{rid}', headers=auth_headers(uid), json={'due_mileage': 7000})
    assert changed.status_code == 200, changed.json
    for _ in range(2):
        process_due_services(app)
    db.session.expire_all()
    assert Reminder.query.filter_by(user_id=uid).count() == (2 if separate_auto else 1)
    assert Reminder.query.filter_by(user_id=uid, maintenance_component='oil_change').one().due_mileage == 7000
    assert not Reminder.query.filter_by(user_id=uid, source_service_id=sid).count()
    prepare_backup(gather_user_data(user, False))


def test_legacy_date_requirement_and_prior_format_replay(user):
    db.session.add(Reminder(user_id=user.id, title='Legacy', due_date=date(2026, 7, 2)))
    db.session.commit()
    current = gather_user_data(user, False)
    assert current['version'] == USER_BACKUP_VERSION
    payload = deepcopy(current)
    payload['version'] = '4.8'
    fields = ('maintenance_component', 'maintenance_service_id', 'maintenance_basis')
    for name in fields:
        assert payload['reminders'][0].pop(name) is None
    target = make_target()
    import_backup_data(target, payload)
    # Preserve identity from an earlier installation whose source snapshot
    # predated the three nullable additions.
    identity = ImportIdentity.query.filter_by(user_id=target.id, entity_kind='reminders').one()
    identity.source_payload = {key: value for key, value in identity.source_payload.items() if key not in fields}
    identity.source_hash = digest(identity.source_payload)
    db.session.commit()
    result, _, _ = import_backup_data(target, current)
    assert result['exact_repeats'] == 1 and Reminder.query.filter_by(user_id=target.id).count() == 1
    for data in (payload, current):
        data['reminders'][0]['due_date'] = None
        with pytest.raises(BackupSchemaError):
            prepare_backup(data)


def test_invalid_maintenance_data_cannot_partially_import(client, user, auth_headers):
    _garage(user)
    extra = Vehicle(user_id=user.id, name='Other car', distance_unit='miles')
    db.session.add(extra)
    db.session.commit()
    valid = gather_user_data(user, False)
    target = make_target()
    headers = auth_headers(target.id)
    for patch in (
        {'maintenance_component': 'unknown'}, {'maintenance_service_id': None},
        {'maintenance_service_id': 999999}, {'vehicle_id': extra.id}, {'vehicle_id': None},
        {'maintenance_basis': {**BASIS, 'manual': 1}}, {'maintenance_basis': {'months': None}},
        {'maintenance_basis': {**BASIS, 'distance': True}}, {'maintenance_basis': {**BASIS, 'months': 900}},
        {'maintenance_basis': {**BASIS, 'date': '2024-02-30'}},
        {'due_mileage': 6501}, {'due_mileage': None}, {'recurring': True},
    ):
        data = deepcopy(valid)
        data['reminders'][0].update(patch)
        with pytest.raises(BackupSchemaError):
            prepare_backup(data)
    data = deepcopy(valid)
    data['reminders'].append({**data['reminders'][0], 'id': 901})
    result = client.post('/api/backup/import', headers=headers, data={
        'file': (BytesIO(json.dumps(data).encode()), 'garage.json'), 'merge_mode': 'replace',
    })
    assert result.status_code == 400, result.json
    assert Vehicle.query.filter_by(user_id=target.id).count() == 0
    assert Reminder.query.filter_by(user_id=target.id).count() == 0


@pytest.mark.parametrize('conflict', ['auto', 'open', 'completed', 'deleted'])
def test_incremental_restore_preserves_destination_occurrences(user, conflict):
    _garage(user)
    payload = gather_user_data(user, False)
    target = make_target()
    import_backup_data(target, {**payload, 'reminders': []})
    db.session.commit()
    service = ServiceEntry.query.filter_by(user_id=target.id).one()
    if conflict == 'deleted':
        db.session.delete(service)
    else:
        existing = Reminder(user_id=target.id, vehicle_id=service.vehicle_id, title='Existing',
                            due_date=date(2025, 2, 28))
        if conflict == 'auto':
            existing.source_service_id = service.id
        else:
            existing.maintenance_component = 'oil_change'
            existing.maintenance_basis = {**BASIS, 'months': 12, 'distance': None}
            if conflict == 'completed':
                existing.maintenance_service_id = service.id
                existing.completed = True
        db.session.add(existing)
    db.session.commit()
    with pytest.raises(BackupSchemaError):
        import_backup_data(target, payload)
    assert Reminder.query.filter_by(user_id=target.id, title='Oil').count() == 0
    assert Reminder.query.filter_by(user_id=target.id).count() == (0 if conflict == 'deleted' else 1)


def test_only_dated_selections_appear_in_calendar_status_entries_and_ics(client, user, auth_headers):
    mileage = _garage(user)
    mileage.calendar_sync = True  # Legacy preference retained after removing a date.
    dated = Reminder(user_id=user.id, vehicle_id=mileage.vehicle_id, title='Cabin',
                     maintenance_component='cabin_filter', due_date=date(2025, 2, 28),
                     maintenance_basis={**BASIS, 'months': 12, 'distance': None})
    db.session.add(dated)
    db.session.commit()
    headers = auth_headers(user.id)
    assert client.post('/api/calendar/sync-all', headers=headers).json['updated'] == 1
    assert client.get('/api/calendar/sync-status', headers=headers).json == {
        'synced_reminders': 1, 'total_pending': 1,
        # FIX-016: what the subscription shows now, and how many more could be added.
        'in_subscription': 1, 'can_be_added': 0}
    entries = client.get('/api/calendar/entries?start_date=2024-01-01&end_date=2026-12-31', headers=headers)
    assert [row['id'] for row in entries.json['entries'] if row['type'] == 'reminder'] == [f'reminder-{dated.id}']
    token = client.post('/api/calendar/feed-token', headers=headers).json['token']
    for response in (client.get('/api/calendar/export', headers=headers), client.get(f'/api/calendar/feed/{token}')):
        assert response.status_code == 200 and response.mimetype == 'text/calendar'
        text_ics = response.get_data(as_text=True)
        assert text_ics.count('BEGIN:VEVENT') == 1
        assert f'UID:reminder-{dated.id}@gearcargo' in text_ics
        assert 'DTSTART;VALUE=DATE:20250228' in text_ics


def test_mileage_only_sync_skips_new_events_but_retires_an_earlier_date(client, user, auth_headers):
    from tests.test_calendar_outbox import configure
    configure(user)
    row = _garage(user)
    headers = auth_headers(user.id)
    jobs = CalendarOutbox.query.filter_by(user_id=user.id, entry_type='reminder', entry_id=row.id)
    assert jobs.count() == 0
    assert client.post('/api/calendar/sync', headers=headers).status_code == 202
    single = client.post('/api/calendar/sync/entry', headers=headers, json={'type': 'reminder', 'id': row.id})
    assert single.json['queued'] is False
    assert jobs.count() == 0
    row.maintenance_basis = {**BASIS, 'months': 12}
    row.due_date = date(2025, 2, 28)
    db.session.commit()
    job = jobs.one()
    assert job.operation == 'upsert' and job.payload['start'].startswith('2025-02-28')
    original_uid = job.uid
    row.maintenance_basis = BASIS.copy()
    row.due_date = None
    db.session.commit()
    removed = jobs.one()
    assert removed.uid == original_uid and removed.operation == 'delete' and removed.payload is None
