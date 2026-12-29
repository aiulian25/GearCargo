"""FIX-021: a typed timeline link finds its record wherever it sits in the history."""
from datetime import date, timedelta

import pytest

from app import db
from app.models import FuelEntry, Reminder, ServiceEntry, Todo
from app.models.insurance import InsurancePolicy
from tests.test_attachment_parent_consistency import car, other_user

PAGE = 50
NEWEST = date(2026, 12, 1)


def timeline(client, auth, vehicle, kind, focus=None, page=1):
    query = f'type={kind}&page={page}&per_page={PAGE}' + (f'&focus={focus}' if focus is not None else '')
    response = client.get(f'/api/vehicles/{vehicle.id}/timeline?{query}', headers=auth)
    assert response.status_code == 200, response.json
    return response.json


def services(user, vehicle, count):
    rows = [ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, title=f'Service {index}', amount=25,
                         date=NEWEST - timedelta(days=index)) for index in range(count)]
    db.session.add_all(rows)
    db.session.commit()
    return rows


def test_the_51st_service_is_resolved_although_it_is_on_page_two(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    rows = services(user, vehicle, 51)
    oldest = rows[-1]

    answer = timeline(client, auth, vehicle, 'service', focus=oldest.id)
    assert oldest.id not in [item['id'] for item in answer['entries']] and len(answer['entries']) == PAGE
    assert answer['focus']['found'] is True
    assert (answer['focus']['entry']['type'], answer['focus']['entry']['id']) == ('service', oldest.id)
    assert answer['focus']['entry']['date'] == oldest.date.isoformat()
    # The page itself is the ordinary first page, so paging on from it still works.
    assert (answer['current_page'], answer['has_next'], answer['total']) == (1, True, 51)

    newest = timeline(client, auth, vehicle, 'service', focus=rows[0].id)
    assert newest['focus']['found'] is True and rows[0].id in [item['id'] for item in newest['entries']]
    assert 'focus' not in timeline(client, auth, vehicle, 'service')
    assert 'focus' not in timeline(client, auth, vehicle, 'service', focus=oldest.id, page=2)


def test_equal_numbers_resolve_by_type(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    service = services(user, vehicle, 1)[0]
    reminder = Reminder(user_id=user.id, vehicle_id=vehicle.id, title='Renew permit', due_date=date(2027, 1, 1))
    todo = Todo(user_id=user.id, vehicle_id=vehicle.id, title='Wash the car')
    policy = InsurancePolicy(user_id=user.id, vehicle_id=vehicle.id, provider='Insurer', premium=100,
                             start_date=date(2025, 1, 1), end_date=date(2025, 12, 31))
    db.session.add_all([reminder, todo, policy])
    db.session.commit()
    assert service.id == reminder.id == todo.id == policy.id

    def found(kind):
        entry = timeline(client, auth, vehicle, kind, focus=service.id)['focus']['entry']
        return entry['type'], entry.get('title') or entry.get('description')

    assert found('service') == ('service', 'Service 0')
    assert found('reminder') == ('reminder', 'Renew permit')
    assert found('todo') == ('todo', 'Wash the car')
    assert found('insurance') == ('insurance', 'Insurer')
    # An untyped link, as the dashboard sends for a kind with no filter, means an expense.
    assert found('all') == ('service', 'Service 0')
    # The number exists, but not as a fuel record.
    assert timeline(client, auth, vehicle, 'fuel', focus=service.id)['focus'] == {'found': False, 'entry': None}


def test_a_removed_foreign_or_other_vehicle_record_is_reported_unavailable(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle, second = car(user), car(user)
    elsewhere = services(user, second, 1)[0]
    stranger = other_user()
    foreign_car = car(stranger)
    foreign = FuelEntry(user_id=stranger.id, vehicle_id=foreign_car.id, date=NEWEST, amount=10)
    db.session.add(foreign)
    db.session.commit()
    gone = services(user, vehicle, 1)[0]
    gone_id = gone.id
    db.session.delete(gone)
    db.session.commit()

    for kind, number in (('service', gone_id), ('service', elsewhere.id), ('fuel', foreign.id), ('reminder', 999)):
        assert timeline(client, auth, vehicle, kind, focus=number)['focus'] == {'found': False, 'entry': None}


@pytest.mark.parametrize('value', ['abc', '0', '-4', ''])
def test_a_malformed_focus_is_ignored(client, user, auth_headers, value):
    vehicle = car(user)
    response = client.get(f'/api/vehicles/{vehicle.id}/timeline?type=service&focus={value}', headers=auth_headers(user.id))
    assert response.status_code == 200 and 'focus' not in response.json
