"""F04-C. Planning a task must never record spending or duplicate an alert."""
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from threading import Barrier

import pytest

from app import db
from app.models import Reminder, ServiceEntry, Todo
from app.services import check_due_reminders, reminder_delivery as delivery
from app.services.due import build_due_items
from app.services.expense_ledger import summarize_expenses
from tests.test_checklists import garage, inspection, intent, item, read, reset
from tests.test_inspection_tasks import finding, task
from tests.test_reminder_delivery_contract import clock, transports


def create(client, headers, **changes):
    response = client.post('/api/todos', headers=headers, json={
        'title': 'Replace belt', 'due_date': '2028-02-22', 'reminder_enabled': True, **changes})
    assert response.status_code == 201, response.json
    return response.json['todo']


def test_estimate_zero_empty_currency_and_replay(client, garage, user):
    headers, car, _ = garage
    user.currency = 'RON'
    db.session.commit()
    op = intent(headers, 'zero')
    zero = create(client, op, vehicle_id=car.id, estimate_amount=0)
    assert zero['estimate_amount'] == '0.00' and zero['estimate_currency'] == 'RON'
    assert zero['task_options_version'] == 1 and zero['reminder_enabled']
    assert 'notification_state' not in zero
    user.currency = 'EUR'
    db.session.commit()
    assert create(client, op, vehicle_id=car.id, estimate_amount=0) == zero
    assert Todo.query.count() == 1
    url = f"/api/todos/{zero['id']}"
    for body in ({'title': 'Belt'}, {'estimate_amount': '12.50'}):
        response = client.put(url, headers=headers, json=body)
        assert response.status_code == 200 and response.json['todo']['estimate_currency'] == 'RON'
    assert client.get(url, headers=headers).json['estimate_amount'] == '12.50'
    for blank in ('', None):
        saved = client.put(url, headers=headers, json={'estimate_amount': blank}).json['todo']
        assert saved['estimate_amount'] is saved['estimate_currency'] is None
        filled = client.put(url, headers=headers, json={'estimate_amount': '9999999999.99'}).json['todo']
        assert filled['estimate_amount'] == '9999999999.99' and filled['estimate_currency'] == 'EUR'
    assert client.get(f'/api/vehicles/{car.id}?view=header', headers=headers).json['task_options_version'] == 1


def test_inspection_estimate_never_enters_ledger(client, garage, user):
    headers, car, _ = garage
    db.session.add(ServiceEntry(user_id=user.id, vehicle_id=car.id, title='Invoice', date=date(2025, 1, 1),
                                service_type='inspection', amount=45, currency='GBP'))
    db.session.commit()
    def ledger():
        return summarize_expenses([car.id], 'GBP', {})
    before = ledger()
    assert before['totals']['grand_total'] == 45
    view = finding(client, headers, car)
    assert view['task_options_version'] == 1
    url = inspection(car)
    draft = task(view, estimate_amount='375.80', estimate_currency='eur', reminder_enabled=True)
    op = intent(headers, 'estimate')
    made = client.post(url + '/task', headers=op, json=draft)
    assert made.status_code == 201 and 'estimate_amount' not in made.json
    replay = client.post(url + '/task', headers=op, json=draft)
    assert replay.json == made.json and replay.headers['Idempotent-Replay'] == 'true'
    other = client.post(url + '/task', headers=headers, json={**draft, 'estimate_amount': 0, 'reminder_enabled': False})
    assert other.status_code == 200 and not other.json['created']
    assert Todo.query.count() == 1 and Reminder.query.count() == 0
    due = build_due_items(user.id, today=date(2027, 1, 15))
    assert [(i['kind'], i['ref_id']) for i in due] == [('todo', made.json['todo_id'])]
    current = read(client, headers, car)
    linked = item(current, 'winter_tires')['task']
    assert linked['estimate_currency'] == 'EUR' and linked['estimate_amount'] == '375.80'
    assert linked['reminder_enabled'] and 'notification_state' not in linked
    assert client.post(url + '/reset', headers=headers, json=reset(current)).status_code == 200
    assert read(client, headers, car)['history'][0]['task'] == linked
    assert ledger() == before
    assert client.post(f"/api/todos/{linked['id']}/complete", headers=headers).status_code == 200
    assert ledger() == before


def test_enabled_task_delivery_once_per_channel(app, client, garage, clock, transports):
    headers, car, _ = garage
    calls, _ = transports
    result = create(client, headers, vehicle_id=car.id, estimate_amount='98.76', description='Private note')
    check_due_reminders(app)
    check_due_reminders(app)
    assert len(calls['email']) == len(calls['push']) == 1
    payload = calls['push'][0][1]['data']
    assert payload['url'] == f"/vehicles/{car.id}/todo/add?edit={result['id']}"
    assert payload['type'] == 'todo_reminder'
    content = str((calls['push'], calls['email'][0][0][1]))
    assert '98.76' not in content and 'Private note' not in content
    saved = client.get(f"/api/todos/{result['id']}", headers=headers).json
    assert saved['estimate_amount'] == '98.76' and 'notification_state' not in saved
    # Dispatch cannot turn a pending edit/cancellation into a version conflict.
    assert saved['revision'] == result['revision'] and saved['updated_at'] == result['updated_at']
    edit = {**intent(headers, 'disable'), 'If-Match': f'"{result["revision"]}"'}
    response = client.put(f"/api/todos/{result['id']}", headers=edit, json={'reminder_enabled': False})
    assert response.status_code == 200 and not response.json['todo']['reminder_enabled']


def test_options_are_validated_before_writes(client, garage):
    headers, car, _ = garage
    view = finding(client, headers, car)
    for invalid in (
        {'estimate_amount': -1}, {'estimate_amount': True}, {'estimate_amount': 'NaN'},
        {'estimate_amount': '10000000000.00'}, {'estimate_amount': '1.001'},
        {'estimate_amount': 2, 'estimate_currency': 'ZZZ'}, {'estimate_amount': 3, 'estimate_currency': 'KWD'},
        {'estimate_currency': 'EUR'}, {'estimate_amount': '', 'estimate_currency': 'GBP'},
        {'reminder_enabled': 'false'}, {'reminder_enabled': 1}, {'reminder_enabled': None},
        {'reminder_enabled': True, 'due_date': None}, {'notification_state': {}},
    ):
        for url, body in (('/api/todos', {'title': 'Draft'}), (inspection(car) + '/task', task(view))):
            response = client.post(url, headers=headers, json={**body, **invalid})
            assert response.status_code == 400, (invalid, response.json)
    assert not Todo.query.count() and read(client, headers, car) == view
    initial = create(client, headers, estimate_amount='12.99')
    url = f"/api/todos/{initial['id']}"
    assert client.put(url, headers=headers, json={'estimate_amount': None, 'due_date': None,
                                                  'reminder_enabled': True}).status_code == 400
    assert client.get(url, headers=headers).json == {**initial, 'attachments': []}


def test_defaults_date_changes_and_completion(app, client, garage, clock, transports):
    headers, car, _ = garage
    plain = client.post('/api/todos', headers=headers, json={'title': 'Quiet', 'due_date': '2028-02-22'}).json['todo']
    assert plain['reminder_enabled'] is False and plain['estimate_amount'] is plain['estimate_currency'] is None
    todo = create(client, headers, vehicle_id=car.id)
    url = f"/api/todos/{todo['id']}"
    calls, _ = transports

    def check(count):
        check_due_reminders(app)
        assert len(calls['push']) == len(calls['email']) == count

    def change(**edits):
        response = client.put(url, headers=headers, json=edits)
        assert response.status_code == 200
        return response.json['todo']

    check(1)
    change(estimate_amount=100, title='A new label')
    change(reminder_enabled=False)
    change(reminder_enabled=True)
    assert client.post(url + '/complete', headers=headers).status_code == 200
    assert client.post(url + '/incomplete', headers=headers).status_code == 200
    check(1)
    change(due_date='2028-02-23')
    check(1)
    clock[0] += timedelta(days=1)
    check(2)
    change(due_date='2028-02-24')
    change(completed=True)
    clock[0] += timedelta(days=1)
    check(2)
    change(completed=False)
    check(3)
    assert not change(due_date='')['reminder_enabled']
    assert db.session.get(Todo, todo['id']).notification_state is None
    change(due_date='2028-02-25')
    clock[0] += timedelta(days=1)
    check(3)


def test_preferences_local_day_archiving_and_dismissal(app, client, user, garage, clock, transports):
    headers, car, _ = garage
    user.timezone = 'America/Los_Angeles'
    user.email_reminder_alerts = False
    db.session.commit()
    result = create(client, headers, vehicle_id=car.id)
    clock[0] = datetime(2028, 2, 22, 7, 59)
    calls, _ = transports
    check_due_reminders(app)
    assert calls['push'] == calls['email'] == []
    clock[0] += timedelta(minutes=1)
    for owner_field, silenced in (('alerts_paused', True), ('is_active', False)):
        setattr(user, owner_field, silenced)
        db.session.commit()
        check_due_reminders(app)
        setattr(user, owner_field, not silenced)
        db.session.commit()
    car.archived = True
    db.session.commit()
    check_due_reminders(app)
    car.archived = False
    db.session.commit()
    request = dict(headers=headers, json={'kind': 'todo', 'ref_id': result['id']})
    assert client.post('/api/due/dismiss', **request).status_code == 200
    check_due_reminders(app)
    assert calls['push'] == calls['email'] == []
    assert client.post('/api/due/undismiss', **request).status_code == 200
    check_due_reminders(app)
    assert len(calls['push']) == 1 and not calls['email']
    user.email_reminder_alerts = True
    db.session.commit()
    check_due_reminders(app)
    assert len(calls['push']) == len(calls['email']) == 1


@pytest.mark.parametrize('action', ['opt-out', 'clear', 'delete', 'complete', 'reschedule'])
def test_change_between_claim_and_send_cancels_old_alert(app, client, garage, clock, transports, monkeypatch, action):
    headers, _, _ = garage
    url = '/api/todos/' + str(create(client, headers)['id'])
    original = delivery.claim
    changed = []

    def change(*args):
        claim = original(*args)
        if claim and not changed:
            if action == 'delete':
                response = client.delete(url, headers=headers)
            elif action == 'complete':
                response = client.post(url + '/complete', headers=headers)
            else:
                updates = {'opt-out': {'reminder_enabled': False}, 'clear': {'due_date': None},
                           'reschedule': {'due_date': '2028-03-01'}}
                response = client.put(url, headers=headers, json=updates[action])
            changed.append(response.status_code)
        return claim

    monkeypatch.setattr(delivery, 'claim', change)
    check_due_reminders(app)
    assert changed == [200]
    clock[0] += timedelta(hours=2)
    check_due_reminders(app)
    assert transports[0]['push'] == transports[0]['email'] == []


def test_retry_and_recurring_successor(app, client, garage, clock, transports):
    headers, car, _ = garage
    calls, outcomes = transports
    first = create(client, headers, vehicle_id=car.id, estimate_amount='24.65',
                   estimate_currency='USD', recurring=True, frequency='weekly', frequency_value=2)
    outcomes['push'] = 0
    check_due_reminders(app)
    outcomes['push'] = 1
    check_due_reminders(app)
    assert len(calls['push']) == len(calls['email']) == 1
    clock[0] += timedelta(hours=1)
    check_due_reminders(app)
    assert len(calls['push']) == 2 and len(calls['email']) == 1
    url = f"/api/todos/{first['id']}/complete"
    next_task = client.post(url, headers=headers).json['next_todo']
    assert client.post(url, headers=headers).json['next_todo'] == next_task
    assert next_task['due_date'] == '2028-03-07' and next_task['reminder_enabled']
    assert next_task['estimate_amount'] == '24.65' and next_task['estimate_currency'] == 'USD'
    assert Todo.query.count() == 2 and Reminder.query.count() == 0
    check_due_reminders(app)
    assert len(calls['push']) == 2
    clock[0] += timedelta(days=14)
    check_due_reminders(app)
    check_due_reminders(app)
    assert len(calls['push']) == 3 and len(calls['email']) == 2
    assert calls['push'][-1][1]['data']['todo_id'] == next_task['id']


def test_concurrent_workers_send_one_alert_per_channel(app, client, garage, clock, transports):
    create(client, garage[0])
    gate = Barrier(2)
    def run(_):
        gate.wait(timeout=10)
        check_due_reminders(app)
    with ThreadPoolExecutor(2) as pool:
        list(pool.map(run, range(2)))
    assert len(transports[0]['email']) == len(transports[0]['push']) == 1
    db.session.expire_all()
    assert {c['status'] for c in Todo.query.one().notification_state['channels'].values()} == {'sent'}


def test_scheduled_task_uses_live_preferences_without_a_second_queue(app, client, garage, clock, monkeypatch):
    from app.models import ScheduledEffect, PushSubscription
    from app.routes import push
    from app.services.scheduler_ownership import run_due_job
    from tests.test_scheduler_coordination import definition
    import json

    headers, car, _ = garage
    task = create(client, headers, vehicle_id=car.id, title='T' * 255, description='Private', estimate_amount='13.49')
    db.session.add(PushSubscription(user_id=car.user_id, endpoint='https://push.example.invalid/fixture',
                                    p256dh_key='fixture', auth_key='fixture', active=True))
    db.session.commit()
    pushes, messages = [], []
    app.config.update(MAIL_ENABLED=True, VAPID_PRIVATE_KEY='fixture')
    monkeypatch.setattr(push, 'webpush', lambda **kw: pushes.append(json.loads(kw['data'])))
    monkeypatch.setattr(push, '_vapid_privkey_to_pem', lambda value: 'fixture')
    monkeypatch.setattr('app.mail.send', lambda message: messages.append(message.html))
    jobs = definition(app, check_due_reminders, 'check_reminders')
    assert run_due_job(app, 'check_reminders', jobs)
    assert not ScheduledEffect.query.count()
    assert len(pushes) == len(messages) == 1
    assert pushes[0]['data']['todo_id'] == task['id']
    assert task['title'] in messages[0]
    assert '13.49' not in messages[0] and 'Private' not in messages[0]
    check_due_reminders(app)
    assert len(pushes) == len(messages) == 1


def test_sent_task_history_uses_bounded_scheduler_reads(app, user, clock, transports):
    from tests.benchmark_api import sql_meter

    due = clock[0].date()
    state = {'version': 1, 'occurrence': delivery.task_occurrence_key(due),
             'channels': {channel: {'status': 'sent'} for channel in delivery.CHANNELS}}
    db.session.add_all([Todo(user_id=user.id, title='Sent', reminder_enabled=True, due_date=due,
                             notification_state=state) for _ in range(205)])
    last = Todo(user_id=user.id, title='Due later in the batch', due_date=due, reminder_enabled=True)
    db.session.add(last)
    db.session.commit()
    check_due_reminders(app)
    assert [call[1]['data']['todo_id'] for call in transports[0]['push']] == [last.id]
    with sql_meter(db.engine) as measure, measure() as counts:
        check_due_reminders(app)
    # Two reminder passes plus two full/partial task pages and their end marker.
    assert counts.sql <= 5
    assert len(transports[0]['email']) == len(transports[0]['push']) == 1
