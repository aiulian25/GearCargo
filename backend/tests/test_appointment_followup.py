"""F04-D. Task-side workshop history reuses only live, vehicle-owned records."""
from datetime import date, datetime

import pytest

from app import db
from app.models import (Appointment, AppointmentExpense, AppointmentTask, Attachment,
                        Reminder, RepairEntry, ServiceEntry, Todo)
from tests.test_appointments import action, headers, ready
from tests.test_checklists import _mk_user, garage, read
from tests.test_list_query_count import statement_counter


def _task(car):
    todo = Todo(user_id=car.user_id, vehicle_id=car.id, title='Replace wipers')
    db.session.add(todo)
    db.session.commit()
    return todo


def _link(todo):
    return dict(title=todo.title, todo_id=todo.id, todo_revision=todo.revision)


def _url(car, todo):
    return f'/api/appointments/by-task?vehicle_id={car.id}&todo_id={todo.id}'


def test_task_workshop_capability_and_empty_scope(client, garage, auth_headers):
    auth, car, other = garage
    todo = _task(car)
    assert read(client, auth, car)['workshop_version'] == 1
    assert client.get(f'/api/todos/{todo.id}', headers=auth).json['workshop_version'] == 1
    personal = client.post('/api/todos', headers=auth, json={'title': 'Personal task'}).json['todo']
    assert 'workshop_version' not in client.get(f"/api/todos/{personal['id']}", headers=auth).json
    url = _url(car, todo)
    response = client.get(url, headers=auth)
    assert response.status_code == 200
    assert response.cache_control.no_store and response.cache_control.private
    assert response.json == dict(vehicle_id=car.id, todo_id=todo.id, visits=[], next_before=None)
    assert client.get(_url(other, todo), headers=auth).status_code == 404
    outside = auth_headers(_mk_user('outside@example.invalid', 'outside').id)
    assert client.get(url, headers=outside).status_code == 404
    for bad in ('&before=', '&before=-3', '&before=bad', '&before=2147483648',
                '&vehicle_id=1', '&todo_id=1'):
        assert client.get(url + bad, headers=auth).status_code == 400
    for query in ('', '?todo_id=1', '?vehicle_id=1', '?vehicle_id=0&todo_id=1',
                  '?vehicle_id=1&todo_id=9999999999999999999999'):
        assert client.get('/api/appointments/by-task' + query, headers=auth).status_code == 400


def test_selected_task_must_match_when_request_is_saved_or_replayed(client, user, garage, auth_headers):
    _, car, other = garage
    todo = _task(car)
    selected = _link(todo)
    todo.priority = 'high'
    db.session.commit()
    payload = dict(vehicle_id=car.id, title='Wipers', time_zone='UTC',
                   start_local='2027-06-15T09:30', end_local='2027-06-15T17:00')
    for row in [selected, _link(_task(other)), dict(title='Unlinked', todo_revision=todo.revision),
                *[_link(todo) | dict(todo_revision=bad) for bad in (None, True, str(todo.revision), [])]]:
        response = client.post('/api/appointments', headers=headers(auth_headers, user),
                               json=payload | dict(tasks=[row]))
        assert response.status_code == 400, response.json
        assert Appointment.query.count() == AppointmentTask.query.count() == Reminder.query.count() == 0

    intent = headers(auth_headers, user)
    payload['tasks'] = [_link(todo)]
    saved = client.post('/api/appointments', headers=intent, json=payload)
    assert saved.status_code == 201
    assert saved.json['tasks'][0]['todo_id'] == todo.id
    assert 'todo_revision' not in saved.json['tasks'][0]
    todo.mark_complete()
    db.session.commit()
    replay = client.post('/api/appointments', headers=intent, json=payload)
    assert replay.headers['Idempotent-Replay'] == 'true' and replay.json == saved.json
    payload['tasks'] = [_link(todo)]
    assert client.post('/api/appointments', headers=headers(auth_headers, user), json=payload).status_code == 400
    result = client.put(f'/api/appointments/{saved.json["id"]}',
                        headers=headers(auth_headers, user, saved.json), json={'tasks': [selected]})
    assert result.status_code == 400 and result.json['message_key'] == 'appointments.changedTask'
    assert Appointment.query.count() == AppointmentTask.query.count() == Reminder.query.count() == 1


def test_no_expense_conflicts_with_expense_selection(client, user, garage, auth_headers):
    _, car, _ = garage
    task = _task(car)
    entry = RepairEntry(user_id=user.id, vehicle_id=car.id, amount=20)
    db.session.add(entry)
    db.session.commit()
    visit = ready(client, user, car, auth_headers, tasks=[_link(task)])
    values = dict(no_cost=True, entry_ids=[entry.id], resolved_task_ids=[visit['tasks'][0]['id']])
    assert action(client, user, auth_headers, visit, 'complete', values).status_code == 400
    assert not task.completed and AppointmentExpense.query.count() == 0
    assert Appointment.query.one().status == 'confirmed'


def test_followup_skips_unrelated_links_and_reflects_live_documents(client, user, garage, auth_headers):
    auth, car, other = garage
    task = _task(car)
    scope = dict(user_id=user.id, vehicle_id=car.id)
    first = ServiceEntry(**scope, title='Original')
    second = RepairEntry(**scope, title='Moved')
    db.session.add_all([first, second])
    db.session.flush()
    receipt = Attachment(**scope, entry_id=first.id, filename='opaque', filepath='private')
    db.session.add(receipt)
    db.session.commit()
    visit = ready(client, user, car, auth_headers, tasks=[_link(task)])
    result = action(client, user, auth_headers, visit, 'complete', {'entry_ids': [first.id, second.id]})
    assert result.status_code == 200
    url = _url(car, task)
    expenses = client.get(url, headers=auth).json['visits'][0]['expenses']
    assert len(expenses) == 2 and expenses[0]['receipts'] == [dict(id=receipt.id, original_filename=None)]

    first.title = 'New title'
    receipt.original_filename = 'Edited.png'
    second.vehicle_id = other.id
    db.session.commit()
    expense, = client.get(url, headers=auth).json['visits'][0]['expenses']
    assert expense['title'] == first.title and expense['receipts'][0]['original_filename'] == 'Edited.png'

    # A detached document disappears from this view even if the owner keeps
    # the file. A vehicle-mismatched expense link must likewise be skipped.
    receipt.entry_id = None
    db.session.commit()
    expense, = client.get(url, headers=auth).json['visits'][0]['expenses']
    assert expense['receipts'] == []
    AppointmentExpense.query.filter_by(entry_id=first.id).update({'vehicle_id': other.id})
    db.session.commit()
    assert client.get(url, headers=auth).json['visits'][0]['expenses'] == []


def test_large_workshop_history_is_paged_and_reads_only_linked_fields(client, user, garage, statement_counter):
    auth, car, other = garage
    task = _task(car)
    scope = dict(user_id=user.id, vehicle_id=car.id)
    start = datetime(2027, 4, 7, 10)
    end = datetime(2027, 4, 7, 13)
    ids = []
    for index in range(23):
        visit = Appointment(**scope, title=f'Garage {index}', start_at=start, end_at=end, time_zone='UTC',
                            status='completed', confirmed_at=start, dropoff_at=start, pickup_at=end,
                            notes='Private notes', shop_contact='Private phone')
        visit.tasks.append(AppointmentTask(**scope, title=task.title, todo_id=task.id, done=False))
        db.session.add(visit)
        db.session.flush()
        ids.append(visit.id)
        for kind in (ServiceEntry, RepairEntry):
            entry = kind(**scope, title='Visit record', date=date(2027, 4, 7),
                         currency='RON', amount=-2.50 if kind is RepairEntry else 0)
            db.session.add(entry)
            db.session.flush()
            visit.expenses.append(AppointmentExpense(**scope, entry_id=entry.id))
            for number in range(2):
                entry.attachments.append(Attachment(
                    **scope, filename='Internal', original_filename=f'Invoice {number}.png',
                    filepath='Internal', ocr_text='Private OCR'))
    # A mismatched link must not appear, even with a matching task ID.
    visit.tasks[0].vehicle_id = other.id
    car.archived = True
    db.session.commit()
    url = _url(car, task)
    seen = []
    cursor = ''
    for count in (10, 10, 2):
        statement_counter.clear()
        response = client.get(url + cursor, headers=auth)
        assert response.status_code == 200
        statements = [sql.lower() for sql in statement_counter
                      if 'appointments' in sql or 'appointment_' in sql or 'attachments' in sql]
        assert 1 <= len(statements) <= 2
        assert all('ocr_text' not in sql and 'filepath' not in sql for sql in statements)
        assert 'Private' not in response.text and 'Internal' not in response.text
        page = response.json
        assert len(page['visits']) == count
        for visit in page['visits']:
            assert visit['task_done'] is False and visit['status'] == 'completed'
            assert visit['start_at'] == '2027-04-07T10:00:00Z' and visit['time_zone'] == 'UTC'
            seen.append(visit['id'])
            service, repair = visit['expenses']
            assert service['type'] == 'service' and service['amount'] == 0
            assert repair['type'] == 'repair' and repair['amount'] == -2.5
            for entry in visit['expenses']:
                assert entry['currency'] == 'RON' and entry['date'] == '2027-04-07'
                assert [r['original_filename'] for r in entry['receipts']] == ['Invoice 0.png', 'Invoice 1.png']
                assert all(set(r) == {'id', 'original_filename'} for r in entry['receipts'])
        assert page['next_before'] == (seen[-1] if count == 10 else None)
        cursor = f'&before={page["next_before"]}'
    assert seen == ids[-2::-1]


@pytest.mark.parametrize('model,endpoint', [(RepairEntry, 'repairs'), (ServiceEntry, 'services')])
def test_deleted_and_reused_ids_do_not_revive_old_workshop_links(client, user, garage, auth_headers, model, endpoint):
    auth, car, _ = garage
    task = _task(car)
    scope = dict(user_id=user.id, vehicle_id=car.id)
    entry = model(**scope, title='Original')
    db.session.add(entry)
    db.session.commit()
    todo_id, entry_id = task.id, entry.id
    tasks = [_link(task)]
    if model is ServiceEntry:
        tasks.append(dict(service_id=entry.id, title='Service reminder'))
    visit = ready(client, user, car, auth_headers, tasks=tasks)
    data = dict(entry_ids=[entry_id], resolved_task_ids=[visit['tasks'][0]['id']])
    assert action(client, user, auth_headers, visit, 'complete', data).status_code == 200
    url = _url(car, task)
    original, = client.get(url, headers=auth).json['visits']
    assert original['task_done'] and original['expenses'][0]['entry_id'] == entry_id
    assert client.delete(f'/api/{endpoint}/{entry_id}', headers=auth).status_code == 200
    db.session.add(model(**scope, id=entry_id, title='Unrelated'))
    db.session.commit()
    assert client.get(url, headers=auth).json['visits'] == [original | dict(expenses=[])]
    assert client.delete(f'/api/todos/{todo_id}', headers=auth).status_code == 200
    assert client.get(url, headers=auth).status_code == 404
    db.session.add(Todo(**scope, id=todo_id, title='Replacement'))
    db.session.commit()
    assert client.get(url, headers=auth).json['visits'] == []
    assert all(link.todo_id is None and link.service_id is None for link in AppointmentTask.query.all())
    assert Appointment.query.one().status == 'completed'
