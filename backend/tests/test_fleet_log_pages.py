"""FIX-022: the fleet fuel, service and repair lists can be paged through, each record once."""
from datetime import date

import pytest

from app import db
from app.models import FuelEntry, RepairEntry, ServiceEntry
from tests.test_attachment_parent_consistency import car

PAGE_SIZE = 20
ROWS = 45
SAME_DAY = date(2026, 6, 15)
LOGS = {
    '/api/fuel': lambda user, vehicle, index: FuelEntry(
        user_id=user.id, vehicle_id=vehicle.id, date=SAME_DAY, amount=40 + index, currency='EUR', odometer=1000 + index),
    '/api/services': lambda user, vehicle, index: ServiceEntry(
        user_id=user.id, vehicle_id=vehicle.id, date=SAME_DAY, amount=80 + index, currency='EUR', odometer=1000 + index,
        title=f'Service {index}', garage_name='Garage North'),
    '/api/repairs': lambda user, vehicle, index: RepairEntry(
        user_id=user.id, vehicle_id=vehicle.id, date=SAME_DAY, amount=120 + index, currency='EUR', odometer=1000 + index,
        title=f'Repair {index}', garage_name='Body shop'),
}


def fill(user, path, vehicle, count=ROWS):
    rows = [LOGS[path](user, vehicle, index) for index in range(count)]
    db.session.add_all(rows)
    db.session.commit()
    return sorted((row.id for row in rows), reverse=True)


def page(client, auth, path, number, vehicle=None):
    query = f'page={number}' + (f'&vehicle_id={vehicle.id}' if vehicle else '')
    response = client.get(f'{path}?{query}', headers=auth)
    assert response.status_code == 200, response.json
    return response.json


@pytest.mark.parametrize('path', LOGS)
def test_every_record_is_reached_once_in_a_stable_order(client, user, auth_headers, path):
    auth = auth_headers(user.id)
    ids = fill(user, path, car(user))
    first = page(client, auth, path, 1)
    assert (first['total'], first['pages'], first['current_page']) == (ROWS, 3, 1)
    seen = [row['id'] for number in range(1, 4) for row in page(client, auth, path, number)['entries']]
    assert seen == ids
    assert [row['id'] for row in page(client, auth, path, 1)['entries']] == ids[:PAGE_SIZE]


@pytest.mark.parametrize('path', LOGS)
def test_a_vehicle_filter_pages_that_vehicle_only_and_rows_carry_the_real_values(client, user, auth_headers, path):
    auth = auth_headers(user.id)
    first_car, second_car = car(user), car(user)
    fill(user, path, first_car, 3)
    ids = fill(user, path, second_car, 25)
    answer = page(client, auth, path, 2, second_car)
    assert (answer['total'], answer['pages']) == (25, 2) and [row['id'] for row in answer['entries']] == ids[PAGE_SIZE:]
    row = answer['entries'][0]
    # The fields the fleet pages show: who, when, how far, how much and in which currency.
    assert row['vehicle_id'] == second_car.id and row['date'] == SAME_DAY.isoformat()
    assert row['odometer'] >= 1000 and row['currency'] == 'EUR' and row['amount'] == row['cost'] > 0
    if path != '/api/fuel':
        assert row['garage_name'] in ('Garage North', 'Body shop') and row['title']
