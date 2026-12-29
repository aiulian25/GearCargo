"""F04-D. Follow failed inspections through the existing workshop lifecycle."""
from datetime import date

from app import db
from app.models import AppointmentExpense, Attachment, RepairEntry, ServiceEntry
from app.services.expense_ledger import summarize_expenses
from tests.test_appointments import action, create, ready
from tests.test_checklists import garage, inspection, item, read, reset
from tests.test_inspection_tasks import finding, task


def test_follow_two_findings_across_paid_cancelled_and_no_expense_visits(client, user, garage, auth_headers):
    auth, car, _ = garage
    keys = ('winter_tires', 'antifreeze')
    links = []
    for key in keys:
        snapshot = finding(client, auth, car, key)
        details = task(snapshot, key, title='Check ' + key, estimate_amount='300.00',
                       estimate_currency='EUR', due_date='2030-01-01')
        created = client.post(inspection(car) + '/task', headers=auth, json=details)
        assert created.status_code == 201
        todo = client.get(f"/api/todos/{created.json['todo_id']}", headers=auth).json
        links.append(dict(todo_id=todo['id'], title=todo['title'], todo_revision=todo['revision']))

    def visits(link):
        response = client.get('/api/appointments/by-task', headers=auth,
                              query_string=dict(vehicle_id=car.id, todo_id=link['todo_id']))
        assert response.status_code == 200
        return response.json['visits']

    def ledger():
        return summarize_expenses([car.id], 'GBP', {'GBP': 0.8})

    first, second = links
    paid = ready(client, user, car, auth_headers, tasks=links)
    assert visits(first)[0]['status'] == 'confirmed'
    assert ledger()['entry_counts']['total'] == 0
    scope = dict(user_id=user.id, vehicle_id=car.id)
    service = ServiceEntry(**scope, title='Inspection', service_type='inspection',
                           amount=53.25, currency='GBP', date=date(2025, 6, 1))
    repair = RepairEntry(**scope, title='Tyres', repair_type='tires',
                         amount=120, currency='EUR', date=date(2025, 6, 1))
    db.session.add_all([service, repair])
    db.session.flush()
    receipt = Attachment(**scope, filename='internal.png', original_filename='invoice.png',
                         filepath='internal.png', entry_id=repair.id, category='invoice')
    db.session.add(receipt)
    db.session.commit()
    recorded = ledger()
    assert recorded['entry_counts']['total'] == 2
    assert recorded['totals']['service'] == 53.25 and recorded['totals']['repair'] == 96
    assert recorded['recorded_total'] == 149.25

    selected = next(row for row in paid['tasks'] if row['todo_id'] == first['todo_id'])
    body = dict(resolved_task_ids=[selected['id']], entry_ids=[service.id, repair.id])
    result = action(client, user, auth_headers, paid, 'complete', body, key='inspection-collect')
    assert result.status_code == 200, result.json
    retry = action(client, user, auth_headers, paid, 'complete', body, key='inspection-collect')
    assert retry.json == result.json and retry.headers['Idempotent-Replay'] == 'true'
    current = read(client, auth, car)
    assert [item(current, k)['task']['state'] for k in keys] == ['completed', 'open']
    assert all(item(current, k)['status'] == 'failed' for k in keys)
    completed, = visits(first)
    assert completed['task_done'] and completed['status'] == 'completed'
    assert visits(second) == [completed | dict(task_done=False)]
    assert [e['entry_id'] for e in completed['expenses']] == [service.id, repair.id]
    assert completed['expenses'][1]['receipts'] == [dict(id=receipt.id, original_filename='invoice.png')]
    assert ledger() == recorded

    cancelled = create(client, user, car, auth_headers, tasks=[second])
    assert action(client, user, auth_headers, cancelled, 'cancel').status_code == 200
    assert item(read(client, auth, car), keys[1])['task']['state'] == 'open'
    assert ledger() == recorded
    assert client.post(inspection(car) + '/reset', headers=auth, json=reset(current)).status_code == 200

    free = ready(client, user, car, auth_headers, tasks=[second])
    resolve = dict(resolved_task_ids=[free['tasks'][0]['id']])
    for extra in ({}, dict(entry_ids=[repair.id])):
        assert action(client, user, auth_headers, free, 'complete', resolve | extra).status_code == 400
        assert visits(second)[0]['status'] == 'confirmed'
    assert action(client, user, auth_headers, free, 'complete', resolve | dict(no_cost=True)).status_code == 200
    past = read(client, auth, car)['history']
    assert len(past) == 2 and all(row['task']['state'] == 'completed' and row['status'] == 'failed' for row in past)
    assert [(v['status'], v['task_done'], len(v['expenses'])) for v in visits(second)] == [
        ('completed', True, 0), ('cancelled', False, 0), ('completed', False, 2)]
    assert visits(first) == [completed]
    assert ledger() == recorded
    assert AppointmentExpense.query.count() == 2 and Attachment.query.count() == 1
