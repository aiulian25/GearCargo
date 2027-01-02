"""FIX-170: fleet list rows carry their own vehicle's name and distance unit, archived or not."""
from datetime import date

import pytest

from app import db
from app.models import FuelEntry, RepairEntry, ServiceEntry, Vehicle


@pytest.fixture
def cars(user):
    active = Vehicle(user_id=user.id, name='Golf', distance_unit='km')
    archived = Vehicle(user_id=user.id, name='OldMiles', distance_unit='miles', archived=True)
    db.session.add_all([active, archived])
    db.session.flush()
    for vehicle in (active, archived):
        db.session.add_all([
            FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2026, 6, 1), odometer=1000, liters=10, amount=15, total_price=15),
            ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2026, 6, 2), odometer=1000, amount=80, service_type='oil_change'),
            RepairEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2026, 6, 3), odometer=1000, amount=120, description='Brakes'),
        ])
    db.session.commit()
    return {'active': active.id, 'archived': archived.id}


@pytest.mark.parametrize('path', ['/api/fuel', '/api/services', '/api/repairs'])
def test_each_row_names_its_own_vehicle_and_unit(client, user, auth_headers, cars, path):
    rows = client.get(path, headers=auth_headers(user.id)).get_json()['entries']

    by_vehicle = {row['vehicle_id']: row for row in rows}
    assert (by_vehicle[cars['archived']]['vehicle_name'], by_vehicle[cars['archived']]['distance_unit'],
            by_vehicle[cars['archived']]['vehicle_archived']) == ('OldMiles', 'miles', True)
    assert (by_vehicle[cars['active']]['vehicle_name'], by_vehicle[cars['active']]['distance_unit'],
            by_vehicle[cars['active']]['vehicle_archived']) == ('Golf', 'km', False)
