"""Portable vehicle inspection history, including reset and removed items."""
from copy import deepcopy
from datetime import date, datetime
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
from app.models import ImportIdentity, InspectionResult, Todo, Vehicle
from app.routes.backup import gather_user_data, import_backup_data
from app.services.backup_schema import USER_BACKUP_VERSION, BackupSchemaError, prepare_backup
from tests.test_backup_full_roundtrip import make_target


def _migration(name):
    path = Path(__file__).parents[1] / 'migrations/versions' / f'{name}.py'
    spec = importlib.util.spec_from_file_location(name, path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    return migration


def test_migration_preserves_legacy_progress_and_refuses_loss(user):
    migration = _migration('f04a_inspection_results')
    tasks = _migration('f04b_inspection_tasks')
    car = Vehicle(name='Before', user_id=user.id)
    db.session.add(car)
    user.preferences = {'seasonal_checklists': {'winter': {'completed': ['winter_tires']}}}
    db.session.commit()
    uid, vid = user.id, car.id
    db.session.remove()
    with db.engine.begin() as connection:
        tasks.op = migration.op = Operations(MigrationContext.configure(connection))
        tasks.downgrade()
        migration.downgrade()
        assert not inspect(connection).has_table('inspection_results')
        migration.upgrade()
        assert connection.scalar(text('SELECT count(*) FROM inspection_results')) == 0
        assert {fk['referred_table'] for fk in inspect(connection).get_foreign_keys('inspection_results')} == {'vehicles', 'users'}
        tasks.upgrade()
        assert set(inspect(InspectionResult).columns.keys()) == {
            c['name'] for c in inspect(connection).get_columns('inspection_results')}
        assert {index['name'] for index in inspect(connection).get_indexes('inspection_results')} >= {
            'ix_inspection_history', 'ix_inspection_results_user_id'}
        row = dict(user_id=uid, vehicle_id=vid, checklist_id='winter', season_year=2025,
                   occurrence=1, item_id='winter_tires', status='passed')
        connection.execute(InspectionResult.__table__.insert().values(**row))
        for invalid in ({}, {'item_id': 'lights_check', 'note': 'Invalid'},
                        {'occurrence': 0}, {'season_year': 1000}, {'item_id': 'wiper_blades', 'status': 'maybe'}):
            with pytest.raises(IntegrityError), connection.begin_nested():
                connection.execute(InspectionResult.__table__.insert().values(**(row | invalid)))
        with pytest.raises(RuntimeError, match='backup'):
            migration.downgrade()
    from app.models import User
    assert db.session.get(User, uid).preferences['seasonal_checklists']['winter']['completed'] == ['winter_tires']
    assert InspectionResult.query.one().vehicle_id == vid


def test_migration_keeps_old_results_and_protects_deleted_task_history(user):
    migration = _migration('f04b_inspection_tasks')
    first, _ = _history(user)
    task = Todo(user_id=user.id, vehicle_id=first.id, title='Follow up')
    db.session.add(task)
    db.session.commit()
    task_id = task.id
    db.session.remove()
    with db.engine.begin() as connection:
        if connection.dialect.name == 'sqlite':
            connection.exec_driver_sql('PRAGMA foreign_keys=ON')
        migration.op = Operations(MigrationContext.configure(connection))
        migration.downgrade()
        assert 'todo_id' not in {c['name'] for c in inspect(connection).get_columns('inspection_results')}
        migration.upgrade()
        assert connection.scalar(text('SELECT COUNT(*) FROM inspection_results '
                                      'WHERE todo_id IS NULL AND task_linked_at IS NULL')) == 4
        assert any(fk['constrained_columns'] == ['todo_id'] and fk['referred_table'] == 'todos'
                   and fk['options'].get('ondelete') == 'SET NULL'
                   for fk in inspect(connection).get_foreign_keys('inspection_results'))
        with pytest.raises(IntegrityError), connection.begin_nested():
            connection.execute(text('UPDATE inspection_results SET todo_id=:task'), {'task': task_id})
        link = text('UPDATE inspection_results SET todo_id=:task, task_linked_at=created_at WHERE item_id=:item')
        connection.execute(link, {'task': task_id, 'item': 'custom_012345abcdef'})
        with pytest.raises(IntegrityError), connection.begin_nested():
            connection.execute(link, {'task': task_id, 'item': 'winter_tires'})
        with pytest.raises(RuntimeError, match='backup'):
            migration.downgrade()
        connection.execute(text('DELETE FROM todos WHERE id=:task'), {'task': task_id})
        assert connection.scalar(text('SELECT COUNT(*) FROM inspection_results '
                                      'WHERE todo_id IS NULL AND task_linked_at IS NOT NULL')) == 1
        with pytest.raises(RuntimeError, match='backup'):
            migration.downgrade()


def _history(user):
    owner = user.id
    first = Vehicle(name='First', user_id=owner)
    second = Vehicle(name='Second', user_id=owner, archived=True)
    db.session.add_all([first, second])
    db.session.flush()
    user.preferences = {'seasonal_checklists': {'winter': {'completed': ['antifreeze'], 'custom_items': []}}}
    start = datetime(2025, 12, 20, 12)
    reset = datetime(2026, 1, 8, 9)
    common = dict(user_id=owner, vehicle_id=first.id, checklist_id='winter', season_year=2025,
                  occurrence=1, item_id='winter_tires', status='passed', reset_at=reset,
                  created_at=start, updated_at=start)
    for changes in ({}, dict(item_id='custom_012345abcdef', custom_label='Vérifier', status='failed', note='De reparat'),
                    dict(vehicle_id=second.id, status='failed', reset_at=None),
                    dict(occurrence=2, status='unchecked', created_at=reset, updated_at=reset, reset_at=None)):
        db.session.add(InspectionResult(**(common | changes)))
    db.session.commit()
    return first, second


@pytest.mark.parametrize('mode', ['merge', 'replace'])
@pytest.mark.parametrize('kind', ['json', 'zip'])
def test_export_and_restore_vehicle_history(client, user, auth_headers, kind, mode):
    first, second = _history(user)
    file = client.post('/api/backup/export', headers=auth_headers(user.id), json={'format': kind})
    assert file.status_code == 200, file.json
    target = make_target()
    headers = auth_headers(target.id)

    def restore():
        response = client.post('/api/backup/import', headers=headers, data={
            'file': (BytesIO(file.data), f'inspections.{kind}'), 'merge_mode': mode})
        assert response.status_code == 200, response.json
        return response.json['imported']

    assert restore()['inspection_results'] == 4
    cars = Vehicle.query.filter_by(user_id=target.id)
    restored_first = cars.filter_by(name='First').one()
    restored_second = cars.filter_by(name='Second').one()
    assert restored_first.id != first.id and restored_second.id != second.id and restored_second.archived
    rows = InspectionResult.query.filter_by(user_id=target.id)
    assert rows.filter_by(vehicle_id=restored_second.id).one().status == 'failed'
    current = rows.filter_by(vehicle_id=restored_first.id, occurrence=2).one()
    assert current.status == 'unchecked' and current.reset_at is None
    removed = rows.filter_by(item_id='custom_012345abcdef').one()
    assert removed.custom_label == 'Vérifier' and removed.note == 'De reparat'
    assert (removed.season_year, removed.occurrence, removed.reset_at) == (2025, 1, datetime(2026, 1, 8, 9))
    assert target.preferences['seasonal_checklists'] == user.preferences['seasonal_checklists']
    current.status, current.note = 'failed', 'Edited locally'
    db.session.commit()
    assert restore()['exact_repeats'] == 6
    db.session.refresh(current)
    assert current.note == 'Edited locally'
    assert rows.count() == 4
    assert len(prepare_backup(gather_user_data(target, False)).records['inspection_results']) == 4


def test_prior_format_keeps_account_checklist_without_inventing_vehicle_results(user):
    _history(user)
    data = gather_user_data(user, False)
    assert data['version'] == USER_BACKUP_VERSION
    old = deepcopy(data)
    old['version'] = '4.9'
    with pytest.raises(BackupSchemaError):
        prepare_backup(old)
    del old['inspection_results']
    target = make_target()
    imported, *_ = import_backup_data(target, old)
    db.session.commit()
    assert imported['inspection_results'] == 0 and target.preferences == user.preferences
    imported, *_ = import_backup_data(target, data)
    db.session.commit()
    assert imported['inspection_results'] == 4 and imported['exact_repeats'] == 2


def test_preflight_rejects_incoherent_inspections_before_adding_vehicles(user, client, auth_headers):
    _history(user)
    data = gather_user_data(user, False)
    target = make_target()
    for idx, damage in [
        (0, dict(checklist_id='unknown')), (0, dict(item_id='oil_level')), (0, dict(custom_label='invented')),
        (0, dict(occurrence=0)), (0, dict(season_year=0)), (0, dict(status='unknown')),
        (0, dict(note='invalid')), (0, dict(vehicle_id=9999)), (0, dict(reset_at=None)),
        (1, dict(custom_label=None)), (1, dict(custom_label=' ')), (1, dict(item_id='custom_invented')),
        (1, dict(note='n' * 501)), (1, dict(note='\x00')), (1, dict(note='\ud800')), (1, dict(status='unchecked')),
        (0, dict(updated_at='2026-01-08T10:00:00')), (3, dict(created_at='2026-01-08T08:00:00')),
        (1, dict(item_id='winter_tires', custom_label=None)), (3, dict(occurrence=3)),
    ]:
        damaged = deepcopy(data)
        damaged['inspection_results'][idx].update(damage)
        with pytest.raises(BackupSchemaError):
            prepare_backup(damaged)
    response = client.post('/api/backup/import', headers=auth_headers(target.id), data={
        'file': (BytesIO(json.dumps(damaged).encode()), 'broken.json'), 'merge_mode': 'replace'})
    assert response.status_code == 400
    assert not Vehicle.query.filter_by(user_id=target.id).count()
    assert not InspectionResult.query.filter_by(user_id=target.id).count()


@pytest.mark.parametrize('closed', [True, False])
def test_merge_cannot_fill_or_overwrite_an_independent_occurrence(user, closed):
    _history(user)
    data = gather_user_data(user, False)
    target = make_target()
    _, mappings, _ = import_backup_data(target, {**data, 'inspection_results': []})
    db.session.commit()
    vehicle_id = mappings[data['inspection_results'][0]['vehicle_id']]
    local = InspectionResult(user_id=target.id, vehicle_id=vehicle_id, checklist_id='winter',
                             season_year=2025, occurrence=1, item_id='winter_tires', status='failed',
                             note='Owner note', created_at=datetime(2025, 12, 12),
                             updated_at=datetime(2025, 12, 13), reset_at=datetime(2026, 1, 4) if closed else None)
    db.session.add(local)
    db.session.commit()
    with pytest.raises(BackupSchemaError, match='independent or closed'):
        import_backup_data(target, data)
    assert InspectionResult.query.filter_by(user_id=target.id).one().note == 'Owner note'


def test_incremental_backup_extends_only_known_open_inspections(user, monkeypatch):
    first, second = _history(user)
    target = make_target()
    data = gather_user_data(user, False)
    _, mappings, _ = import_backup_data(target, data)
    db.session.commit()
    rows = data['inspection_results']
    rows.append({**rows[-1], 'id': 1000, 'item_id': 'antifreeze', 'status': 'passed'})
    monkeypatch.setattr('app.services.inspection_backup.utc_today', lambda: date(2027, 1, 8))
    with pytest.raises(BackupSchemaError, match='past inspection'):
        import_backup_data(target, data)
    monkeypatch.setattr('app.services.inspection_backup.utc_today', lambda: date(2026, 1, 8))
    imported, *_ = import_backup_data(target, data)
    db.session.commit()
    assert imported['inspection_results'] == 1 and imported['exact_repeats'] == 6
    local = InspectionResult.query.filter_by(user_id=target.id, item_id='antifreeze').one()
    assert local.vehicle_id == mappings[first.id] and local.occurrence == 2
    # The source ID is already bound to the first car, even if the incoming
    # payload would describe a valid, unique result for another car.
    rows[-1].update(vehicle_id=second.id, occurrence=1)
    with pytest.raises(BackupSchemaError, match='another vehicle'):
        import_backup_data(target, data)
    assert local.vehicle_id == mappings[first.id]


def test_export_refuses_inspections_outside_the_owners_garage(user):
    vehicle, _ = _history(user)
    target = make_target()
    db.session.add(InspectionResult(user_id=target.id, vehicle_id=vehicle.id, checklist_id='winter',
                                  season_year=2025, occurrence=1, item_id='antifreeze', status='passed'))
    db.session.commit()
    with pytest.raises(BackupSchemaError, match='no vehicle'):
        gather_user_data(target, False)
    assert len(gather_user_data(user, False)['inspection_results']) == 4


def _task_history(user):
    first, second = _history(user)
    row = InspectionResult.query.filter_by(user_id=user.id, item_id='custom_012345abcdef').one()
    task = Todo(user_id=user.id, vehicle_id=first.id, title='Check tire', description=row.note,
                priority='high', due_date=date(2026, 1, 1), created_at=row.created_at,
                completed=True, completed_at=datetime(2026, 1, 4))
    db.session.add(task)
    db.session.flush()
    from sqlalchemy.orm.attributes import flag_modified
    row.todo_id, row.task_linked_at = task.id, row.created_at
    flag_modified(row, 'updated_at')
    closed = InspectionResult.query.filter_by(vehicle_id=second.id).one()
    closed.task_linked_at = closed.created_at
    flag_modified(closed, 'updated_at')
    db.session.commit()
    return task


@pytest.mark.parametrize('mode', ['merge', 'replace'])
@pytest.mark.parametrize('kind', ['json', 'zip'])
def test_linked_and_deleted_tasks_survive_restore_and_replay(client, user, auth_headers, kind, mode):
    task = _task_history(user)
    file = client.post('/api/backup/export', headers=auth_headers(user.id), json={'format': kind})
    assert file.status_code == 200, file.json
    target = make_target()
    headers = auth_headers(target.id)

    def restore():
        response = client.post('/api/backup/import', headers=headers, data={
            'file': (BytesIO(file.data), f'inspections.{kind}'), 'merge_mode': mode})
        assert response.status_code == 200, response.json
        return response.json['imported']

    assert restore()['todos'] == 1
    rows = InspectionResult.query.filter_by(user_id=target.id)
    copy = Todo.query.filter_by(user_id=target.id).one()
    removed = rows.filter_by(item_id='custom_012345abcdef').one()
    assert removed.todo_id == copy.id != task.id
    assert removed.vehicle_id == copy.vehicle_id != task.vehicle_id
    assert copy.completed and copy.description == removed.note == 'De reparat'
    assert removed.task_linked_at == datetime(2025, 12, 20, 12)
    deleted = rows.filter_by(status='failed', todo_id=None).one()
    assert deleted.task_linked_at == removed.task_linked_at
    assert rows.filter_by(task_linked_at=None).count() == 2
    assert restore()['exact_repeats'] == 7
    assert rows.count() == 4 and Todo.query.filter_by(user_id=target.id).count() == 1
    assert len(prepare_backup(gather_user_data(target, False)).records['inspection_results']) == 4


def test_pre_task_format_preserves_inspections_and_previous_provenance(user):
    _history(user)
    old = gather_user_data(user, False)
    assert old['version'] == USER_BACKUP_VERSION
    old['version'] = '4.10'
    for row in old['inspection_results']:
        del row['todo_id'], row['task_linked_at']
    target = make_target()
    imported, *_ = import_backup_data(target, old)
    db.session.commit()
    assert imported['inspection_results'] == 4
    assert InspectionResult.query.filter_by(user_id=target.id, todo_id=None, task_linked_at=None).count() == 4
    for identity in ImportIdentity.query.filter_by(user_id=target.id, entity_kind='inspection_results'):
        identity.source_payload = {k: v for k, v in identity.source_payload.items() if k not in ('todo_id', 'task_linked_at')}
    db.session.commit()
    imported, *_ = import_backup_data(target, gather_user_data(user, False))
    db.session.commit()
    assert imported['inspection_results'] == 0 and imported['exact_repeats'] == 6


def test_inspection_task_preflight_rejects_broken_links_before_restore(user, client, auth_headers):
    task = _task_history(user)
    archive = gather_user_data(user, False)
    target = make_target()
    stamp = archive['inspection_results'][1]['task_linked_at']
    assert stamp is not None
    for index, changes in (
        (1, {'todo_id': 9999}), (1, {'task_linked_at': None}),
        (1, {'task_linked_at': '2025-12-19T12:00:00'}),
        (1, {'task_linked_at': '2026-01-08T10:00:00'}),
        (0, {'todo_id': task.id, 'task_linked_at': stamp}),
    ):
        data = deepcopy(archive)
        data['inspection_results'][index].update(changes)
        with pytest.raises(BackupSchemaError):
            prepare_backup(data)
    with pytest.raises(BackupSchemaError, match='format 4.11'):
        prepare_backup({**archive, 'version': '4.10'})
    archive['todos'][0]['vehicle_id'] = archive['inspection_results'][2]['vehicle_id']
    result = client.post('/api/backup/import', headers=auth_headers(target.id), data={
        'file': (BytesIO(json.dumps(archive).encode()), 'wrong-car.json'), 'merge_mode': 'replace'})
    assert result.status_code == 400
    for model in (Vehicle, InspectionResult, Todo):
        assert not model.query.filter_by(user_id=target.id).count()


def test_export_refuses_other_account_or_vehicle_task(user):
    task = _task_history(user)
    task.vehicle_id = Vehicle.query.filter_by(user_id=user.id, archived=True).one().id
    db.session.commit()
    with pytest.raises(BackupSchemaError, match='own vehicle'):
        gather_user_data(user, False)
    task.user_id = make_target().id
    db.session.commit()
    with pytest.raises(BackupSchemaError, match='own vehicle'):
        gather_user_data(user, False)


def test_incremental_inspection_tasks_keep_later_work_distinct(user):
    source_task = _task_history(user)
    target = make_target()
    archive = gather_user_data(user, False)
    _, vehicles, _ = import_backup_data(target, archive)
    db.session.commit()
    earlier = Todo.query.filter_by(user_id=target.id).one()
    new_row = dict(archive['inspection_results'][1], id=78, season_year=2026,
                   created_at='2026-12-20T10:00:00', updated_at='2026-12-20T10:00:00',
                   task_linked_at='2026-12-20T12:00:00', reset_at=None)
    # The task already belongs to an earlier saved occurrence in the destination.
    with pytest.raises(BackupSchemaError, match='another vehicle or inspection'):
        import_backup_data(target, {**archive, 'inspection_results': [new_row]})
    archive['todos'].append(dict(archive['todos'][0], id=88, title='Second winter', completed=False,
                                 completed_at=None, created_at='2026-12-20T12:00:00', due_date='2026-12-25'))
    archive['inspection_results'].append(dict(new_row, todo_id=88))
    imported, *_ = import_backup_data(target, archive)
    db.session.commit()
    assert imported['inspection_results'] == imported['todos'] == 1
    rows = InspectionResult.query.filter_by(user_id=target.id, item_id='custom_012345abcdef')
    later = Todo.query.filter_by(user_id=target.id, title='Second winter').one()
    assert rows.filter_by(season_year=2025).one().todo_id == earlier.id
    assert rows.filter_by(season_year=2026).one().todo_id == later.id != earlier.id
    assert later.vehicle_id == earlier.vehicle_id == vehicles[source_task.vehicle_id]
    assert earlier.completed and not later.completed


def test_incremental_restore_never_creates_a_loose_task_when_keeping_a_result(user):
    _task_history(user)
    target = make_target()
    archive = gather_user_data(user, False)
    first = deepcopy(archive)
    first['todos'] = []
    first['inspection_results'][1].update(todo_id=None, task_linked_at=None)
    import_backup_data(target, first)
    db.session.commit()
    prepared = prepare_backup(archive)
    prepared.conflict_policy = 'keep_existing'
    with pytest.raises(BackupSchemaError, match='Cannot add a new task'):
        import_backup_data(target, archive, prepared=prepared)
    assert not Todo.query.filter_by(user_id=target.id).count()


def test_incremental_restore_never_reassigns_a_task_to_another_car(user):
    _task_history(user)
    target = make_target()
    archive = gather_user_data(user, False)
    import_backup_data(target, {**archive, 'inspection_results': []})
    db.session.commit()
    task = Todo.query.filter_by(user_id=target.id).one()
    task.vehicle_id = Vehicle.query.filter_by(user_id=target.id, archived=True).one().id
    db.session.commit()
    with pytest.raises(BackupSchemaError, match='another vehicle or inspection'):
        import_backup_data(target, archive)
    assert not InspectionResult.query.filter_by(user_id=target.id).count()
