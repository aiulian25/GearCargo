"""FIX-165: the Health page describes what has happened up to today; work and fuel dated later change nothing."""
from datetime import timedelta

import pytest

from app import db
from app.models import FuelEntry, RepairEntry, ServiceEntry, Vehicle
from app.utils.timeutils import utc_today

PETROL_KG_PER_LITRE = 2.31


@pytest.fixture
def car(client, user, auth_headers):
    vehicle = Vehicle(user_id=user.id, name='Car', make='Acme', model='Road', fuel_type='petrol', current_mileage=60000,
                      distance_unit='km')
    db.session.add(vehicle)
    db.session.flush()
    db.session.add(ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today() - timedelta(days=410),
                                odometer=40000, amount=100, currency='GBP', service_type='oil_change', title='Oil change'))
    db.session.add(FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today() - timedelta(days=2), odometer=59900,
                             liters=10, amount=15, total_price=15, currency='GBP'))
    db.session.commit()
    headers, user_id, vehicle_id = auth_headers(user.id), user.id, vehicle.id

    def health():
        db.session.remove()
        return client.get(f'/api/vehicles/{vehicle_id}/health', headers=headers).get_json()

    def add(model, days_from_today, **fields):
        db.session.add(model(user_id=user_id, vehicle_id=vehicle_id, date=utc_today() + timedelta(days=days_from_today),
                             currency='GBP', **fields))
        db.session.commit()

    return health, add


def without_schedule(health):
    """The page's content apart from the line that names the next scheduled service."""
    maintenance = {key: value for key, value in health['maintenance'].items() if key != 'next_scheduled_service_date'}
    return {**health, 'maintenance': maintenance}


def test_an_oil_change_booked_for_next_week_does_not_count_as_done(car):
    health, add = car
    before = health()
    assert before['maintenance']['days_since_service'] == 410 and before['maintenance']['next_scheduled_service_date'] is None

    add(ServiceEntry, 10, odometer=60000, amount=100, service_type='oil_change', title='Oil change')

    after = health()
    assert without_schedule(after) == without_schedule(before)
    assert after['maintenance']['next_scheduled_service_date'] == (utc_today() + timedelta(days=10)).isoformat()
    assert (after['maintenance']['total_services'], after['maintenance']['days_since_service']) == (1, 410)


def test_fuel_dated_in_the_future_adds_no_emissions(car):
    health, add = car
    before = health()['carbon_footprint']
    assert before['yearly_co2_kg'] == round(10 * PETROL_KG_PER_LITRE, 1)

    add(FuelEntry, 5, odometer=60100, liters=10, amount=15, total_price=15)

    assert health()['carbon_footprint'] == before


def test_a_repair_dated_in_the_future_is_not_part_of_the_history(car):
    health, add = car
    before = health()

    add(RepairEntry, 3, amount=200, title='Planned repair')

    assert health() == before


def test_work_dated_today_counts(car):
    health, add = car

    add(ServiceEntry, 0, odometer=60000, amount=100, service_type='oil_change', title='Oil change')

    maintenance = health()['maintenance']
    assert (maintenance['total_services'], maintenance['days_since_service']) == (2, 0)
    assert maintenance['next_scheduled_service_date'] is None
