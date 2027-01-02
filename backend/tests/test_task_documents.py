"""FIX-001: a document picked on a reminder or to-do belongs to that task, never to an expense."""
from datetime import date
from io import BytesIO

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import inspect, text
from sqlalchemy.exc import IntegrityError

from app import db
from app.models import Attachment, Reminder, ServiceEntry, Todo
from app.services.attachment_consistency import AttachmentParentError, scan_relationships
from app.services.backup_schema import BackupSchemaError, prepare_backup
from app.routes.backup import gather_user_data
from tests.test_attachment_parent_consistency import car, corrupt_attachment, other_user
from tests.test_backup_full_roundtrip import make_target
from tests.test_backup_inspections import _migration
from tests.test_mutation_retries import operation
from tests.test_receipt_draft_links import PDF

TASKS = {
    'reminder': dict(model=Reminder, key='reminder_id', path='/api/reminders',
                     body={'title': 'Renew permit', 'due_date': '2027-01-10'}),
    'todo': dict(model=Todo, key='todo_id', path='/api/todos', body={'title': 'Wash the car'}),
}
OTHER_KEY = {'reminder': 'todo_id', 'todo': 'reminder_id'}


@pytest.fixture(autouse=True)
def no_background(monkeypatch):
    monkeypatch.setattr('app.services.task_queue.enqueue_task', lambda *a, **kw: None)


def task(client, auth, kind, vehicle=None):
    body = {**TASKS[kind]['body'], **({'vehicle_id': vehicle.id} if vehicle else {})}
    response = client.post(TASKS[kind]['path'], headers=operation(auth), json=body)
    assert response.status_code == 201, response.json
    return response.json[kind]


def service(user, vehicle):
    row = ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, title='Service', amount=25, date=date(2026, 1, 1))
    db.session.add(row)
    db.session.commit()
    return row


def upload(client, auth, headers=None, **form):
    data = {'file': (BytesIO(PDF), 'document.pdf'), 'category': 'document',
            **{key: str(value) for key, value in form.items()}}
    return client.post('/api/attachments', headers=headers or operation(auth), data=data)


@pytest.mark.parametrize('kind', TASKS)
def test_document_links_to_the_task_with_and_without_a_same_number_expense(client, user, auth_headers, kind):
    auth = auth_headers(user.id)
    vehicle = car(user)
    key = TASKS[kind]['key']
    saved = task(client, auth, kind, vehicle)

    first = upload(client, auth, vehicle_id=vehicle.id, **{key: saved['id']})
    assert first.status_code == 201, first.json
    assert first.json['attachment'][key] == saved['id'] and first.json['attachment']['entry_id'] is None

    expense = service(user, vehicle)
    assert expense.id == saved['id']
    second = upload(client, auth, vehicle_id=vehicle.id, **{key: saved['id']})
    assert second.status_code == 201, second.json

    files = Attachment.query.order_by(Attachment.id).all()
    assert [(getattr(row, key), row.entry_id, row.vehicle_id) for row in files] == [(saved['id'], None, vehicle.id)] * 2
    assert db.session.get(ServiceEntry, expense.id).attachments == []
    read = client.get(f'{TASKS[kind]["path"]}/{saved["id"]}', headers=auth).json
    assert [item['id'] for item in read['attachments']] == [row.id for row in files]
    listed = client.get(f'/api/attachments?vehicle_id={vehicle.id}&{key}={saved["id"]}', headers=auth).json
    assert listed['total'] == 2
    assert {item['expense_link']['kind'] for item in listed['attachments']} == {kind}
    assert client.get(f'/api/attachments?entry_id={expense.id}', headers=auth).json['total'] == 0
    # A task document is not a free receipt that an expense may claim.
    detail = client.get(f'/api/attachments/{files[0].id}', headers=auth).json
    assert detail['expense_link'] == {'kind': kind, 'id': saved['id']} and 'service_receipt_revision' not in detail


@pytest.mark.parametrize('kind', TASKS)
def test_upload_validates_the_task_owner_vehicle_and_a_single_parent(client, user, auth_headers, kind):
    auth = auth_headers(user.id)
    vehicle, elsewhere = car(user), car(user)
    key = TASKS[kind]['key']
    saved = task(client, auth, kind, vehicle)
    expense = service(user, vehicle)

    assert upload(client, auth, vehicle_id=vehicle.id, **{key: saved['id'] + 50}).status_code == 404
    assert upload(client, auth, vehicle_id=elsewhere.id, **{key: saved['id']}).status_code == 409
    assert upload(client, auth, entry_id=expense.id, **{key: saved['id']}).status_code == 400
    assert upload(client, auth, **{key: 'abc'}).status_code == 400
    stranger = other_user()
    assert upload(client, auth_headers(stranger.id), **{key: saved['id']}).status_code == 404
    assert Attachment.query.count() == 0

    # The task's vehicle is derived, and a task with no vehicle keeps an unassigned document.
    derived = upload(client, auth, **{key: saved['id']})
    assert derived.status_code == 201 and derived.json['attachment']['vehicle_id'] == vehicle.id
    loose = task(client, auth, kind)
    unassigned = upload(client, auth, **{key: loose['id']})
    assert unassigned.status_code == 201 and unassigned.json['attachment']['vehicle_id'] is None


@pytest.mark.parametrize('kind', TASKS)
def test_retried_upload_creates_one_document_and_one_link(client, user, auth_headers, kind):
    auth = auth_headers(user.id)
    vehicle = car(user)
    key = TASKS[kind]['key']
    saved = task(client, auth, kind, vehicle)
    headers = operation(auth)
    first = upload(client, auth, headers=headers, vehicle_id=vehicle.id, **{key: saved['id']})
    replay = upload(client, auth, headers=headers, vehicle_id=vehicle.id, **{key: saved['id']})
    assert first.status_code == replay.status_code == 201
    assert first.json['attachment']['id'] == replay.json['attachment']['id']
    assert TASKS[kind]['model'].query.count() == 1 and Attachment.query.count() == 1


@pytest.mark.parametrize('kind', TASKS)
def test_detach_and_delete_leave_unrelated_expenses_intact(client, user, auth_headers, kind):
    auth = auth_headers(user.id)
    vehicle = car(user)
    key = TASKS[kind]['key']
    saved = task(client, auth, kind, vehicle)
    expense = service(user, vehicle)
    receipt = client.post('/api/attachments', headers=operation(auth), data={
        'file': (BytesIO(PDF), 'receipt.pdf'), 'entry_id': str(expense.id), 'category': 'receipt'}).json['attachment']
    kept = upload(client, auth, **{key: saved['id']}).json['attachment']
    removed = upload(client, auth, **{key: saved['id']}).json['attachment']

    # A task document cannot silently become an expense receipt, or the other task type's document.
    claimed = client.put(f'/api/attachments/{kept["id"]}', headers=operation(auth, kept['revision']),
                         json={'entry_id': expense.id})
    assert claimed.status_code == 409 and claimed.json['code'] == 'RECEIPT_PARENT_MISMATCH'
    moved = client.put(f'/api/attachments/{receipt["id"]}', headers=operation(auth, receipt['revision']),
                       json={key: saved['id']})
    assert moved.status_code == 409

    detached = client.put(f'/api/attachments/{kept["id"]}', headers=operation(auth, kept['revision']), json={key: None})
    assert detached.status_code == 200 and detached.json['attachment'][key] is None
    assert detached.json['attachment']['vehicle_id'] == vehicle.id
    relinked = client.put(f'/api/attachments/{kept["id"]}',
                          headers=operation(auth, detached.json['attachment']['revision']), json={key: saved['id']})
    assert relinked.status_code == 200 and relinked.json['attachment'][key] == saved['id']

    row = db.session.get(TASKS[kind]['model'], saved['id'])
    deleted = client.delete(f'{TASKS[kind]["path"]}/{saved["id"]}', headers=operation(auth, row.revision))
    assert deleted.status_code == 200, deleted.json
    db.session.expire_all()
    # Without ?documents=delete both files stay in the vehicle's documents, unlinked.
    assert {(item.id, getattr(item, key)) for item in Attachment.query.filter(Attachment.entry_id.is_(None))} == {
        (kept['id'], None), (removed['id'], None)}
    assert db.session.get(Attachment, receipt['id']).entry_id == expense.id


@pytest.mark.parametrize('kind', TASKS)
def test_deleting_a_task_with_its_documents_removes_only_those(client, user, auth_headers, kind):
    auth = auth_headers(user.id)
    vehicle = car(user)
    key = TASKS[kind]['key']
    saved = task(client, auth, kind, vehicle)
    other = task(client, auth, kind, vehicle)
    upload(client, auth, **{key: saved['id']})
    survivor = upload(client, auth, **{key: other['id']}).json['attachment']
    row = db.session.get(TASKS[kind]['model'], saved['id'])
    deleted = client.delete(f'{TASKS[kind]["path"]}/{saved["id"]}?documents=delete', headers=operation(auth, row.revision))
    assert deleted.status_code == 200, deleted.json
    assert [item.id for item in Attachment.query] == [survivor['id']]


def test_one_parent_rule_and_relationship_guard(app, client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle, elsewhere = car(user), car(user)
    reminder, todo = task(client, auth, 'reminder', vehicle), task(client, auth, 'todo', vehicle)
    document = upload(client, auth, reminder_id=reminder['id']).json['attachment']

    row = db.session.get(Attachment, document['id'])
    row.todo_id = todo['id']
    with pytest.raises(IntegrityError):
        db.session.commit()
    db.session.rollback()

    row = db.session.get(Attachment, document['id'])
    row.vehicle_id = elsewhere.id
    with pytest.raises(AttachmentParentError):
        db.session.commit()
    db.session.rollback()

    corrupt_attachment(document['id'], vehicle_id=elsewhere.id)
    with db.engine.connect() as connection:
        report = scan_relationships(connection)
    assert [(issue['code'], issue['field']) for issue in report['issues']] == [('reminder_vehicle_mismatch', 'vehicle_id')]


@pytest.mark.parametrize('mode', ['merge', 'replace'])
def test_task_documents_survive_backup_and_restore(client, user, auth_headers, mode):
    auth = auth_headers(user.id)
    vehicle = car(user)
    reminder, todo = task(client, auth, 'reminder', vehicle), task(client, auth, 'todo', vehicle)
    expense = service(user, vehicle)
    assert expense.id == reminder['id'] == todo['id']
    upload(client, auth, reminder_id=reminder['id'])
    upload(client, auth, todo_id=todo['id'])

    exported = client.post('/api/backup/export', json={'format': 'zip'}, headers=auth)
    assert exported.status_code == 200, exported.json
    target = make_target()
    restored = client.post('/api/backup/import', headers=auth_headers(target.id), data={
        'file': (BytesIO(exported.data), 'tasks.zip'), 'merge_mode': mode})
    assert restored.status_code == 200, restored.json

    files = Attachment.query.filter_by(user_id=target.id).all()
    new_reminder = Reminder.query.filter_by(user_id=target.id).one()
    new_todo = Todo.query.filter_by(user_id=target.id).one()
    assert sorted(((row.reminder_id, row.todo_id, row.entry_id) for row in files), key=str) == sorted(
        [(new_reminder.id, None, None), (None, new_todo.id, None)], key=str)
    assert ServiceEntry.query.filter_by(user_id=target.id).one().attachments == []


def test_older_formats_cannot_carry_task_documents_and_links_must_agree(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle, elsewhere = car(user), car(user)
    reminder = task(client, auth, 'reminder', vehicle)
    upload(client, auth, reminder_id=reminder['id'])
    data = gather_user_data(user, False)
    assert data['attachments'][0]['reminder_id'] == reminder['id'] and data['attachments'][0]['todo_id'] is None
    prepare_backup(data)

    with pytest.raises(BackupSchemaError, match='4.16'):
        prepare_backup({**data, 'version': '4.15'})
    older = {**data, 'version': '4.15', 'attachments': [
        {key: value for key, value in data['attachments'][0].items() if key not in ('reminder_id', 'todo_id')}]}
    assert prepare_backup(older).records['attachments'][0]['reminder_id'] is None

    absent = {**data, 'attachments': [{**data['attachments'][0], 'reminder_id': reminder['id'] + 9}]}
    with pytest.raises(BackupSchemaError, match='absent'):
        prepare_backup(absent)
    contradictory = {**data, 'attachments': [{**data['attachments'][0], 'vehicle_id': elsewhere.id}]}
    with pytest.raises(BackupSchemaError, match='conflicts'):
        prepare_backup(contradictory)
    todo = task(client, auth, 'todo', vehicle)
    both = gather_user_data(user, False)
    both['attachments'][0]['todo_id'] = todo['id']
    with pytest.raises(BackupSchemaError, match='one parent'):
        prepare_backup(both)


def test_deleting_a_vehicle_removes_its_task_documents(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    reminder, todo = task(client, auth, 'reminder', vehicle), task(client, auth, 'todo', vehicle)
    upload(client, auth, reminder_id=reminder['id'])
    upload(client, auth, todo_id=todo['id'])
    deleted = client.delete(f'/api/vehicles/{vehicle.id}?hard=true', headers=auth)
    assert deleted.status_code == 200, deleted.json
    assert Attachment.query.count() == Reminder.query.count() == Todo.query.count() == 0


def test_migration_keeps_existing_links_and_refuses_to_drop_task_documents(client, user, auth_headers):
    migration = _migration('f06a_task_documents')
    auth = auth_headers(user.id)
    vehicle = car(user)
    reminder = task(client, auth, 'reminder', vehicle)
    expense = service(user, vehicle)
    receipt = client.post('/api/attachments', headers=operation(auth), data={
        'file': (BytesIO(PDF), 'receipt.pdf'), 'entry_id': str(expense.id), 'category': 'receipt'}).json['attachment']
    document = upload(client, auth, reminder_id=reminder['id']).json['attachment']
    expense_id = expense.id
    db.session.remove()
    with db.engine.begin() as connection:
        if connection.dialect.name == 'sqlite':
            connection.exec_driver_sql('PRAGMA foreign_keys=ON')
        migration.op = Operations(MigrationContext.configure(connection))
        with pytest.raises(RuntimeError, match='backup'):
            migration.downgrade()
        connection.execute(text('UPDATE attachments SET reminder_id = NULL WHERE id = :id'), {'id': document['id']})
        migration.downgrade()
        assert not {'reminder_id', 'todo_id'}.intersection(c['name'] for c in inspect(connection).get_columns('attachments'))
        migration.upgrade()
        assert {c['name'] for c in inspect(connection).get_columns('attachments')} == set(inspect(Attachment).columns.keys())
        # The upgrade moves nothing: a number alone cannot say which record a document was meant for.
        assert connection.execute(text('SELECT id, entry_id, reminder_id, todo_id FROM attachments ORDER BY id')).all() == [
            (receipt['id'], expense_id, None, None), (document['id'], None, None, None)]
        for invalid in ('reminder_id = :task', 'reminder_id = 999', 'todo_id = 999'):
            with pytest.raises(IntegrityError), connection.begin_nested():
                connection.execute(text(f'UPDATE attachments SET {invalid} WHERE id = :id'),
                                   {'id': receipt['id'], 'task': reminder['id']})


# FIX-213: expense rows for tasks list their documents, so the delete dialog can offer to remove them.
@pytest.mark.parametrize('kind', TASKS)
@pytest.mark.parametrize('files', [0, 1, 2])
def test_task_rows_in_expenses_list_their_documents(client, user, auth_headers, kind, files):
    auth = auth_headers(user.id)
    vehicle = car(user)
    key = TASKS[kind]['key']
    saved = task(client, auth, kind, vehicle)
    uploaded = {upload(client, auth, **{key: saved['id']}).json['attachment']['id'] for _ in range(files)}

    rows = client.get(f'/api/vehicles/{vehicle.id}/expense-records?category={kind}', headers=auth).json['records']
    row = next(item for item in rows if item['id'] == saved['id'])

    assert {document['id'] for document in row['attachments']} == uploaded
    assert row['keeps_documents_on_delete'] is False


def test_a_reminder_its_service_keeps_says_so(client, user, auth_headers):
    from app.models import Reminder
    auth = auth_headers(user.id)
    vehicle = car(user)
    origin = service(user, vehicle)
    db.session.add(Reminder(user_id=user.id, vehicle_id=vehicle.id, title='Oil change', due_date=origin.date,
                            maintenance_component='oil_change', source_service_id=origin.id))
    db.session.commit()

    rows = client.get(f'/api/vehicles/{vehicle.id}/expense-records?category=reminder', headers=auth).json['records']

    assert [row['keeps_documents_on_delete'] for row in rows] == [True]
