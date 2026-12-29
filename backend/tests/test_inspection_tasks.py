"""F04-B. A task belongs to one saved finding, including after its reset."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app import db
from app.models import InspectionResult, Reminder, ServiceEntry, Todo
from tests.test_checklists import (
    _mk_user, garage, inspection, intent, item, read, reset, scope, selection,
)


def finding(client, headers, car, key='winter_tires'):
    view = read(client, headers, car)
    saved = client.post(inspection(car), headers=headers,
                        json=selection(view, key, note='Cracked rubber'))
    assert saved.status_code == 200
    return read(client, headers, car)


def task(view, key='winter_tires', **changes):
    row = item(view, key)
    body = dict(**scope(view), item_id=key, result_id=row['id'], result_revision=row['revision'],
                title='Replace winter tires', description=row['note'], priority='high', due_date='2027-01-15')
    return {**body, **changes}


def test_inspection_task_lost_response_and_lifecycle(client, garage):
    headers, car, _ = garage
    url = inspection(car)
    action = url + '/task'
    view = finding(client, headers, car)
    assert view['task_version'] == 1
    result = item(view, 'winter_tires')
    assert result['task'] is None and not Todo.query.count()
    body = task(view, description='  Replace on both sides.  ')
    operation = intent(headers, 'lost')
    created = client.post(action, headers=operation, json=body)
    assert created.status_code == 201 and created.json['created'] is True
    assert created.json['result_id'] == result['id'] and created.json['action'] == 'task'
    assert created.cache_control.no_store and created.cache_control.private
    assert 'Replace' not in created.text and 'Cracked' not in created.text
    todo_id = created.json['todo_id']
    todo_url = f'/api/todos/{todo_id}'
    todo = client.get(todo_url, headers=headers).json
    assert todo['vehicle_id'] == car.id and todo['title'] == body['title']
    assert todo['description'] == body['description'].strip()
    assert todo['priority'] == 'high' and todo['due_date'] == body['due_date']
    assert not todo['completed'] and not todo['recurring']
    assert not ServiceEntry.query.count() and not Reminder.query.count()
    linked = read(client, headers, car)
    current = item(linked, 'winter_tires')
    assert current['task'] == dict(id=todo_id, state='open', title=todo['title'],
                                   due_date=body['due_date'], priority='high', estimate_amount=None,
                                   estimate_currency=None, reminder_enabled=False)
    assert current['updated_at'] == result['updated_at'] and current['note'] == result['note']
    assert current['revision'] != result['revision']
    assert client.post(url + '/reset', headers=headers, json=reset(view)).status_code == 409
    replay = client.post(action, headers=operation, json=body)
    assert replay.headers['Idempotent-Replay'] == 'true' and replay.json == created.json
    assert client.post(action, headers=operation, json=body | {'title': 'New'}).status_code == 409
    assert client.put(todo_url, headers=headers, json={'title': 'Changed', 'priority': 'low',
                                                       'due_date': None}).status_code == 200
    assert client.post(todo_url + '/complete', headers=headers).status_code == 200
    repeated = client.post(action, headers=intent(headers, 'other-tab'), json=body)
    assert repeated.status_code == 200 and not repeated.json['created'] and repeated.json['todo_id'] == todo_id
    assert Todo.query.count() == 1
    done = item(read(client, headers, car), 'winter_tires')
    assert done['task'] == dict(id=todo_id, state='completed', title='Changed', due_date=None, priority='low',
                                estimate_amount=None, estimate_currency=None, reminder_enabled=False)
    assert done['status'] == 'failed'
    assert client.post(todo_url + '/incomplete', headers=headers).status_code == 200
    assert item(read(client, headers, car), 'winter_tires')['task']['state'] == 'open'
    assert client.post(url + '/reset', headers=headers, json=reset(linked)).status_code == 200
    later = finding(client, headers, car)
    assert later['history'][0]['task']['id'] == todo_id and later['occurrence'] == 2
    assert client.post(action, headers=headers, json=body).status_code == 409
    again = client.post(action, headers=headers, json=task(later))
    assert again.status_code == 201 and again.json['todo_id'] != todo_id
    assert client.delete(todo_url, headers=headers).status_code == 200
    final = read(client, headers, car)
    previous, = final['history']
    assert previous['task'] == dict(state='deleted', id=None, title=None, priority=None, due_date=None)
    assert previous['updated_at'] == result['updated_at'] and previous['note'] == result['note']
    assert item(final, 'winter_tires')['task']['id'] == again.json['todo_id']
    assert Todo.query.count() == 1 and InspectionResult.query.count() == 2


@pytest.mark.parametrize('same_key', [False, True])
def test_two_tabs_make_one_task(app, client, garage, same_key):
    headers, car, _ = garage
    view = finding(client, headers, car)
    url = inspection(car) + '/task'
    barrier = Barrier(2, timeout=10)
    db.session.commit()

    def submit(name):
        with app.test_client() as tab:
            barrier.wait()
            name = 'same' if same_key else name
            response = tab.post(url, headers=intent(headers, name), json=task(view, title=name))
            return response.status_code, response.json, name, response.headers.get('Idempotent-Replay')

    with ThreadPoolExecutor(2) as pool:
        first, second = sorted(pool.map(submit, ('left', 'right')), key=lambda r: r[0])
    if same_key:
        assert first[:3] == second[:3] and first[0] == 201
        assert {first[3], second[3]} == {None, 'true'}
    else:
        assert (first[0], second[0]) == (200, 201)
        assert not first[1]['created'] and second[1]['created']
    assert first[1]['todo_id'] == second[1]['todo_id']
    record = Todo.query.one()
    assert record.id == second[1]['todo_id'] == InspectionResult.query.one().todo_id
    assert record.title == second[2]


def test_inspection_task_scope_and_validation(client, garage, auth_headers, monkeypatch):
    from datetime import date

    headers, car, other = garage
    url = inspection(car)
    action = url + '/task'
    view = finding(client, headers, car)
    body = task(view)
    outside = auth_headers(_mk_user('separate@example.com', 'separate').id)
    assert client.post(action, headers=outside, json=body).status_code == 404
    different = finding(client, headers, other)
    assert client.post(inspection(other) + '/task', headers=headers,
                       json=body | scope(different)).status_code == 409
    for changes in ({'vehicle_id': other.id}, {'recurring': True}, {'completed': True}, {'todo_id': 6},
                    {'result_revision': False}, {'result_id': None}, {'item_id': ['winter_tires']},
                    {'description': 'x' * 2001}, {'description': 'a\x00b'}, {'description': [1]},
                    {'title': ' \n'}, {'title': 'a\x00b'}, {'title': 't' * 256}, {'priority': 'urgent'},
                    {'due_date': '2027-02-29'}, {'due_date': '2027-01-12T23:00:00Z'}, {'due_date': ''},
                    {'due_date': '9999-01-01'}, {'due_date': None}, {'priority': None}):
        response = client.post(action, headers=headers, json=body | changes)
        assert response.status_code == 400, (changes, response.json)
    for changes in ({'vehicle_revision': body['vehicle_revision'] + 1}, {'item_id': 'antifreeze'},
                    {'result_revision': body['result_revision'] + 1}, {'occurrence': 2}):
        assert client.post(action, headers=headers, json=body | changes).status_code == 409
    # No task without a saved failure, including an old form after a correction.
    assert client.post(url, headers=headers, json=selection(view, status='passed')).status_code == 200
    assert client.post(action, headers=headers, json=body).status_code == 409
    passed = read(client, headers, car)
    assert client.post(action, headers=headers, json=task(passed)).status_code == 409
    assert client.post(url, headers=headers, json=selection(passed, note='New finding')).status_code == 200
    assert client.post(action, headers=headers, json=body).status_code == 409
    now = task(read(client, headers, car))
    monkeypatch.setattr('app.routes.checklists.utc_today', lambda: date(2027, 10, 1))
    assert client.post(action, headers=headers, json=now).status_code == 409
    car.archived = True
    db.session.commit()
    assert client.post(action, headers=headers, json=now).json['code'] == 'VEHICLE_ARCHIVED'
    assert not Todo.query.count()


def test_removed_custom_item_and_deleted_task_keep_distinct_history(client, garage):
    from app.utils.timeutils import utc_today

    headers, car, other = garage
    url = inspection(car)
    action = url + '/task'
    custom = '/api/checklists/winter/custom-items'
    name = 'Verifică lanțurile'
    key = client.post(custom, headers=headers, json={'label': name}).json['item']['id']
    view = finding(client, headers, car, key)
    other_view = finding(client, headers, other, key)
    body = task(view, key, title=name, description=None, priority='medium', due_date=utc_today().isoformat())
    op = intent(headers, 'new-task')
    made = client.post(action, headers=op, json=body)
    assert made.status_code == 201
    task_id = made.json['todo_id']
    due = client.get('/api/due?days=30', headers=headers).json['items']
    assert [i['title'] for i in due if i['kind'] == 'todo'] == [name]
    assert client.post(url, headers=headers, json=selection(view, status='failed')).status_code == 200
    second = client.post(action, headers=headers, json=task(read(client, headers, car), title=name))
    assert second.status_code == 201 and second.json['todo_id'] != task_id
    assert client.delete(f'/api/todos/{task_id}', headers=headers).status_code == 200
    after = read(client, headers, car)
    assert item(after, key)['task']['state'] == 'deleted'
    assert client.post(action, headers=headers, json=task(after, key)).status_code == 409
    # The original receipt can still be retrieved. It must not create again.
    assert client.post(action, headers=op, json=body).json == made.json
    assert Todo.query.count() == 1
    assert client.delete(custom, headers=headers, json={'id': key}).status_code == 200
    past, = read(client, headers, car)['history']
    assert past['task']['state'] == 'deleted' and past['custom_label'] == name
    assert client.post(inspection(other) + '/task', headers=headers, json=task(other_view, key)).status_code == 409
    assert read(client, headers, other)['history'][0]['task'] is None


def test_correction_and_recurrence_never_move_a_link(client, garage):
    headers, car, _ = garage
    url = inspection(car)
    view = finding(client, headers, car)
    made = client.post(url + '/task', headers=headers, json=task(view))
    task_id = made.json['todo_id']
    active = read(client, headers, car)
    assert client.post(url, headers=headers, json=selection(active, status='passed')).status_code == 200
    todo_url = f'/api/todos/{task_id}'
    assert client.put(todo_url, headers=headers, json={'recurring': True, 'frequency': 'weekly'}).status_code == 200
    completed = client.post(todo_url + '/complete', headers=headers).json
    successor = db.session.get(Todo, completed['next_todo']['id'])
    assert successor.completed_from_id == task_id
    after = read(client, headers, car)
    corrected = item(after, 'winter_tires')
    assert corrected['task']['id'] == task_id and corrected['task']['state'] == 'completed'
    assert corrected['status'] == 'passed' and corrected['note'] is None
    assert client.post(url + '/reset', headers=headers, json=reset(after)).status_code == 200
    old, = read(client, headers, car)['history']
    assert old['task'] == corrected['task']
    assert item(read(client, headers, car), 'winter_tires')['task'] is None


def test_link_and_reset_cannot_split_the_transaction(app, client, garage):
    headers, car, _ = garage
    view = finding(client, headers, car)
    url = inspection(car)
    db.session.commit()
    barrier = Barrier(2, timeout=10)

    def post(action):
        with app.test_client() as tab:
            barrier.wait()
            body = task(view) if action == 'task' else reset(view)
            return tab.post(url + '/' + action, headers=intent(headers, action), json=body).status_code

    with ThreadPoolExecutor(2) as pool:
        outcomes = tuple(pool.map(post, ('task', 'reset')))
    assert outcomes in ((201, 409), (409, 200))
    live = read(client, headers, car)
    if outcomes[0] == 201:
        assert live['occurrence'] == 1 and item(live, 'winter_tires')['task']['id'] == Todo.query.one().id
    else:
        assert live['occurrence'] == 2 and live['history'][0]['task'] is None
        assert not Todo.query.count()


def test_link_failure_rolls_back_task_and_durable_receipt(client, garage, monkeypatch):
    from app.services import inspections

    headers, car, _ = garage
    view = finding(client, headers, car)
    op = intent(headers, 'try-again')
    url = inspection(car) + '/task'

    def fail_after_insert():
        with db.session.no_autoflush:
            assert Todo.query.count() == 1
        raise RuntimeError('Interrupted link')

    with monkeypatch.context() as patch:
        patch.setattr(inspections, 'utc_naive_now', fail_after_insert)
        with pytest.raises(RuntimeError, match='Interrupted link'):
            client.post(url, headers=op, json=task(view))
    assert not Todo.query.count() and read(client, headers, car) == view
    assert client.post(url, headers=op, json=task(view)).status_code == 201
    assert Todo.query.one().id == InspectionResult.query.one().todo_id


def test_task_history_cost_is_independent_of_link_count(client, garage):
    from tests.benchmark_api import sql_meter
    from app.utils.timeutils import utc_naive_now

    headers, car, _ = garage
    tasks = [Todo(user_id=car.user_id, vehicle_id=car.id, title=f'Check lights {year}',
                  description='Private task details', completed=bool(year % 2)) for year in range(2000, 2027)]
    db.session.add_all(tasks)
    db.session.flush()
    stamp = utc_naive_now()
    db.session.add_all([
        InspectionResult(user_id=car.user_id, vehicle_id=car.id, checklist_id='winter',
                         season_year=year, occurrence=1, item_id='lights_check', status='failed',
                         created_at=stamp, updated_at=stamp, todo_id=todo.id, task_linked_at=stamp)
        for year, todo in enumerate(tasks, 2000)
    ])
    db.session.commit()
    path = inspection(car)
    seen = set()
    with sql_meter(db.engine) as measure:
        for length in (20, 6):
            with measure() as counts:
                response = client.get(path, headers=headers)
            assert response.status_code == 200 and counts.sql <= 6
            assert 'Private task details' not in response.text
            view = response.json
            assert len(view['history']) == length
            assert item(view, 'lights_check')['task']['title'] == 'Check lights 2026'
            for old in view['history']:
                year = old['season_year']
                assert old['task']['title'] == f'Check lights {year}'
                assert old['task']['state'] == ('completed' if year % 2 else 'open')
                seen.add(old['task']['id'])
            path = f"{path}?before={view['history_next']}"
    assert len(seen) == 26 and view['history_next'] is None
