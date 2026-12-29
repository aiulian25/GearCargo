"""FIX-020: reminders and to-dos are part of the vehicle timeline and its filters."""
from datetime import date

import pytest

from app import db
from app.models import Reminder, ServiceEntry, Todo, Vehicle
from app.models.insurance import InsurancePolicy
from tests.test_attachment_parent_consistency import car

PAGE = 10
TASK_TYPES = ('reminder', 'todo')
MONEY_KEYS = ('cost', 'amount', 'currency')


def timeline(client, auth, vehicle, kind='all', page=1, per_page=PAGE):
    response = client.get(f'/api/vehicles/{vehicle.id}/timeline?type={kind}&page={page}&per_page={per_page}', headers=auth)
    assert response.status_code == 200, response.json
    return response.json


def reminder(user, vehicle, title, due=None, **fields):
    extra = {} if due else {'maintenance_component': 'engine_oil', 'due_mileage': 90000}
    row = Reminder(user_id=user.id, vehicle_id=vehicle.id, title=title, due_date=due, **extra, **fields)
    db.session.add(row)
    db.session.commit()
    return row


def todo(user, vehicle, title, due=None, **fields):
    row = Todo(user_id=user.id, vehicle_id=vehicle.id, title=title, due_date=due, **fields)
    db.session.add(row)
    db.session.commit()
    return row


def service(user, vehicle, when, title='Service'):
    row = ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, title=title, amount=25, date=when)
    db.session.add(row)
    db.session.commit()
    return row


def identities(items):
    return [(item['type'], item['id']) for item in items]


def every_page(client, auth, vehicle, kind='all'):
    first = timeline(client, auth, vehicle, kind)
    items = list(first['entries'])
    for page in range(2, first['pages'] + 1):
        answer = timeline(client, auth, vehicle, kind, page)
        assert answer['has_prev'] and answer['has_next'] is (page < first['pages'])
        items += answer['entries']
    return first, items


def test_one_of_each_task_with_no_expenses_shows_under_its_filter_and_under_all(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    alert = reminder(user, vehicle, 'Renew permit', date(2027, 3, 1))
    job = todo(user, vehicle, 'Wash the car', date(2027, 2, 1))

    reminders = timeline(client, auth, vehicle, 'reminder')
    assert identities(reminders['entries']) == [('reminder', alert.id)] and reminders['total'] == 1
    todos = timeline(client, auth, vehicle, 'todo')
    assert identities(todos['entries']) == [('todo', job.id)] and todos['total'] == 1
    combined = timeline(client, auth, vehicle)
    assert identities(combined['entries']) == [('reminder', alert.id), ('todo', job.id)] and combined['total'] == 2

    item = reminders['entries'][0]
    assert (item['title'], item['date'], item['vehicle_id']) == ('Renew permit', '2027-03-01', vehicle.id)
    # A task is not spending: no amount is invented for it.
    for task in (item, todos['entries'][0]):
        assert not any(key in task for key in MONEY_KEYS)
    # Other filters stay what they were.
    assert timeline(client, auth, vehicle, 'service')['entries'] == []
    assert 'insurance' not in reminders


def test_overlapping_ids_undated_rows_tied_dates_and_policies_page_without_duplicates(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    tied = date(2027, 5, 5)
    expected = set()
    for index in range(12):
        expected.add(('service', service(user, vehicle, tied).id))
        expected.add(('reminder', reminder(user, vehicle, f'Reminder {index}', tied).id))
        expected.add(('todo', todo(user, vehicle, f'Todo {index}', tied).id))
    undated = {('reminder', reminder(user, vehicle, 'By mileage only').id), ('todo', todo(user, vehicle, 'Someday').id)}
    expected |= undated
    # The three kinds number their rows independently: the same number names three records.
    assert len({number for _, number in expected}) < len(expected)
    for year in (2025, 2026):
        db.session.add(InsurancePolicy(user_id=user.id, vehicle_id=vehicle.id, provider=f'Insurer {year}', premium=100,
                                       start_date=date(year, 1, 1), end_date=date(year, 12, 31)))
    db.session.commit()

    first, items = every_page(client, auth, vehicle)
    assert first['pages'] == 4 and first['total'] == len(expected) + 2
    assert len(first['insurance']) == 2
    assert len(identities(items)) == len(set(identities(items))) == len(expected)
    assert set(identities(items)) == expected
    # Undated rows come last, in a fixed place.
    assert set(identities(items[-2:])) == undated and all(item['date'] is None for item in items[-2:])
    assert all(item['date'] == tied.isoformat() for item in items[:-2])
    # The same request gives the same order.
    assert identities(every_page(client, auth, vehicle)[1]) == identities(items)

    for kind in TASK_TYPES:
        first, rows = every_page(client, auth, vehicle, kind)
        assert first['total'] == 13 and first['pages'] == 2
        assert set(identities(rows)) == {identity for identity in expected if identity[0] == kind}
        assert rows[-1]['date'] is None and 'insurance' not in first


def test_newer_dates_come_first_across_kinds(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    old = service(user, vehicle, date(2026, 1, 10))
    middle = todo(user, vehicle, 'Middle', date(2026, 6, 10))
    new = reminder(user, vehicle, 'Newest', date(2026, 12, 10))
    assert identities(timeline(client, auth, vehicle)['entries']) == [
        ('reminder', new.id), ('todo', middle.id), ('service', old.id)]


def test_tasks_of_another_vehicle_or_owner_stay_out(client, user, auth_headers):
    from tests.test_attachment_parent_consistency import other_user
    auth = auth_headers(user.id)
    vehicle, second = car(user), car(user)
    mine = reminder(user, vehicle, 'Mine', date(2027, 1, 1))
    reminder(user, second, 'Other car', date(2027, 1, 1))
    todo(user, second, 'Other car task', date(2027, 1, 1))
    stranger = other_user()
    foreign = Vehicle(user_id=stranger.id, name='Foreign')
    db.session.add(foreign)
    db.session.commit()
    reminder(stranger, foreign, 'Foreign', date(2027, 1, 1))
    assert identities(timeline(client, auth, vehicle)['entries']) == [('reminder', mine.id)]
    assert timeline(client, auth, vehicle, 'todo')['total'] == 0


@pytest.mark.parametrize('kind', TASK_TYPES)
def test_a_filter_with_nothing_is_an_empty_first_page(client, user, auth_headers, kind):
    answer = timeline(client, auth_headers(user.id), car(user), kind)
    assert (answer['entries'], answer['total'], answer['pages'], answer['has_next']) == ([], 0, 1, False)
