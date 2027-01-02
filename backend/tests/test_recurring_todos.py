"""Tests for F15 — recurring todos (parity with reminders)."""

from datetime import timedelta

from app import db
from app.models import User, Vehicle
from app.models.todo import Todo
from app.utils.timeutils import utc_today


def _mk_vehicle(user_id):
    v = Vehicle(user_id=user_id, name='Focus', make='Ford', model='Focus')
    db.session.add(v)
    db.session.commit()
    db.session.refresh(v)
    return v


def _create(client, auth_headers, user_id, **body):
    return client.post('/api/todos', headers=auth_headers(user_id), json=body)


def test_weekly_recurring_todo_spawns_one_successor(app, client, user, auth_headers):
    due = utc_today()
    with app.app_context():
        v = _mk_vehicle(user.id)
        vid = v.id

    created = _create(client, auth_headers, user.id, vehicle_id=vid,
                      title='Tyre pressure check', due_date=due.isoformat(),
                      recurring=True, frequency='weekly').get_json()['todo']
    assert created['recurring'] is True
    assert created['frequency'] == 'weekly'

    resp = client.post(f"/api/todos/{created['id']}/complete", headers=auth_headers(user.id))
    body = resp.get_json()
    assert body['todo']['completed'] is True
    # Exactly one successor, 7 days out, not completed.
    assert 'next_todo' in body
    assert body['next_todo']['due_date'] == (due + timedelta(days=7)).isoformat()
    assert body['next_todo']['completed'] is False
    assert body['next_todo']['recurring'] is True

    with app.app_context():
        assert Todo.query.filter_by(vehicle_id=vid).count() == 2  # original + successor


def test_monthly_recurring_advances_one_month(app, client, user, auth_headers):
    from dateutil.relativedelta import relativedelta
    due = utc_today()
    with app.app_context():
        v = _mk_vehicle(user.id)
        vid = v.id
    tid = _create(client, auth_headers, user.id, vehicle_id=vid, title='Wash',
                  due_date=due.isoformat(), recurring=True, frequency='monthly').get_json()['todo']['id']
    body = client.post(f'/api/todos/{tid}/complete', headers=auth_headers(user.id)).get_json()
    assert body['next_todo']['due_date'] == (due + relativedelta(months=1)).isoformat()


def test_non_recurring_todo_is_terminal(app, client, user, auth_headers):
    with app.app_context():
        v = _mk_vehicle(user.id)
        vid = v.id
    tid = _create(client, auth_headers, user.id, vehicle_id=vid, title='One-off',
                  due_date=utc_today().isoformat()).get_json()['todo']['id']
    body = client.post(f'/api/todos/{tid}/complete', headers=auth_headers(user.id)).get_json()
    assert 'next_todo' not in body
    with app.app_context():
        assert Todo.query.filter_by(vehicle_id=vid).count() == 1  # no successor


def test_recurring_without_due_date_does_not_spawn(app, client, user, auth_headers):
    with app.app_context():
        v = _mk_vehicle(user.id)
        vid = v.id
    # Recurring but no due_date → nothing to advance from → terminal.
    tid = _create(client, auth_headers, user.id, vehicle_id=vid, title='No date',
                  recurring=True, frequency='weekly').get_json()['todo']['id']
    body = client.post(f'/api/todos/{tid}/complete', headers=auth_headers(user.id)).get_json()
    assert 'next_todo' not in body
    with app.app_context():
        assert Todo.query.filter_by(vehicle_id=vid).count() == 1


# FIX-054: both ways of completing a task make the next occurrence, once, and follow the same archive rule.
import pytest


def _weekly_task(app, client, user, auth_headers, **extra):
    with app.app_context():
        vehicle_id = _mk_vehicle(user.id).id
    created = _create(client, auth_headers, user.id, vehicle_id=vehicle_id, title='Tyre pressure check',
                      due_date='2027-01-01', recurring=True, frequency='weekly', **extra).get_json()['todo']
    return vehicle_id, created['id']


def _successors(app, task_id):
    with app.app_context():
        db.session.remove()
        return [(row.due_date.isoformat(), row.completed) for row in Todo.query.filter_by(completed_from_id=task_id)]


def _update(client, auth_headers, user, task_id, **fields):
    return client.put(f'/api/todos/{task_id}', headers=auth_headers(user.id), json=fields)


def _complete(client, auth_headers, user, task_id):
    return client.post(f'/api/todos/{task_id}/complete', headers=auth_headers(user.id))


@pytest.mark.parametrize('first, second', [('update', 'action'), ('action', 'update'), ('update', 'update'), ('action', 'action')])
def test_completing_by_update_or_by_action_in_any_order_leaves_one_successor(app, client, user, auth_headers, first, second):
    _, task_id = _weekly_task(app, client, user, auth_headers)
    send = {'update': lambda: _update(client, auth_headers, user, task_id, completed=True),
            'action': lambda: _complete(client, auth_headers, user, task_id)}

    answers = [send[first](), send[second]()]

    assert [answer.status_code for answer in answers] == [200, 200]
    assert all(answer.get_json()['next_todo']['due_date'] == '2027-01-08' for answer in answers)
    assert _successors(app, task_id) == [('2027-01-08', False)]


def test_a_task_reopened_and_completed_again_keeps_its_one_successor(app, client, user, auth_headers):
    _, task_id = _weekly_task(app, client, user, auth_headers)
    _update(client, auth_headers, user, task_id, completed=True)
    assert _update(client, auth_headers, user, task_id, completed=False).status_code == 200

    again = _complete(client, auth_headers, user, task_id)

    assert again.get_json()['next_todo']['due_date'] == '2027-01-08'
    assert _successors(app, task_id) == [('2027-01-08', False)]


def test_the_successor_inherits_the_estimate_and_reminder_choice_from_either_path(app, client, user, auth_headers):
    _, task_id = _weekly_task(app, client, user, auth_headers, estimate_amount=12, estimate_currency='GBP', reminder_enabled=True)

    answer = _update(client, auth_headers, user, task_id, completed=True).get_json()['next_todo']

    assert (float(answer['estimate_amount']), answer['estimate_currency'], answer['reminder_enabled']) == (12.0, 'GBP', True)


@pytest.mark.parametrize('path', ['update', 'action'])
def test_a_recurring_task_of_an_archived_vehicle_is_refused_on_both_paths(app, client, user, auth_headers, path):
    vehicle_id, task_id = _weekly_task(app, client, user, auth_headers)
    with app.app_context():
        db.session.get(Vehicle, vehicle_id).archived = True
        db.session.commit()

    refused = (_update(client, auth_headers, user, task_id, completed=True, title='Renamed') if path == 'update'
               else _complete(client, auth_headers, user, task_id))

    assert (refused.status_code, refused.get_json()['code']) == (409, 'VEHICLE_ARCHIVED')
    with app.app_context():
        db.session.remove()
        task = db.session.get(Todo, task_id)
        assert (task.completed, task.title) == (False, 'Tyre pressure check')
    assert _successors(app, task_id) == []


def test_a_task_without_a_date_or_a_schedule_just_ends_on_both_paths(app, client, user, auth_headers):
    with app.app_context():
        vehicle_id = _mk_vehicle(user.id).id
    undated = _create(client, auth_headers, user.id, vehicle_id=vehicle_id, title='Undated', recurring=True, frequency='weekly').get_json()['todo']['id']
    single = _create(client, auth_headers, user.id, vehicle_id=vehicle_id, title='Single', due_date='2027-01-01').get_json()['todo']['id']

    answers = [_update(client, auth_headers, user, undated, completed=True), _complete(client, auth_headers, user, single)]

    assert all(answer.status_code == 200 and 'next_todo' not in answer.get_json() for answer in answers)
    assert _successors(app, undated) == _successors(app, single) == []
