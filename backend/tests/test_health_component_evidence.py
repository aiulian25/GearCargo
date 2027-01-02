"""FIX-166: work on one part does not clear another, and the same day's work has one winner."""
from datetime import timedelta

import pytest

from app import db
from app.models import RepairEntry, ServiceEntry, Vehicle
from app.utils.timeutils import utc_today

DAYS_AGO = 400


@pytest.fixture
def car(client, user, auth_headers):
    vehicle = Vehicle(user_id=user.id, name='Car', make='Acme', model='Road', fuel_type='petrol', current_mileage=60000,
                      distance_unit='km')
    db.session.add(vehicle)
    db.session.commit()
    headers, user_id, vehicle_id = auth_headers(user.id), user.id, vehicle.id

    def add(model, **fields):
        fields.setdefault('date', utc_today())
        db.session.add(model(user_id=user_id, vehicle_id=vehicle_id, amount=1, currency='GBP', **fields))
        db.session.commit()

    def health():
        db.session.remove()
        return client.get(f'/api/vehicles/{vehicle_id}/health', headers=headers).get_json()

    def last_readings(*components):
        answer = health()
        return [answer['components'][component]['last_service_mileage'] for component in components]

    last_readings.health = health
    return add, last_readings


def _health(car):
    return car[1].health()


def _component(car, name):
    return _health(car)['components'][name]


def test_marking_the_brake_pads_done_leaves_the_brake_fluid_as_it_was(car):
    add, last_readings = car

    add(ServiceEntry, service_type='brake_service', service_types=['brake_service'], title='Brake pads', odometer=60000)

    assert last_readings('brake_pads', 'brake_fluid') == [60000, None]


def test_marking_the_brake_fluid_done_leaves_the_brake_pads_as_they_were(car):
    add, last_readings = car

    add(ServiceEntry, service_type='brake_service', service_types=['brake_service'], title='Brake fluid', odometer=60000)

    assert last_readings('brake_pads', 'brake_fluid') == [None, 60000]


def test_a_brake_service_that_names_no_part_still_counts_for_both(car):
    add, last_readings = car

    add(ServiceEntry, service_type='brake_service', service_types=['brake_service'], title='Brakes done', odometer=60000)

    assert last_readings('brake_pads', 'brake_fluid') == [60000, 60000]


def test_a_full_service_still_counts_for_the_parts_it_lists(car):
    add, last_readings = car

    add(ServiceEntry, service_type='full_service', service_types=['full_service'], title='Annual service', odometer=58000)

    assert last_readings('oil_change', 'air_filter', 'brake_fluid') == [58000, 58000, 58000]


def test_an_inspection_that_mentions_oil_does_not_count_as_an_oil_change(car):
    add, last_readings = car
    add(ServiceEntry, service_type='oil_change', title='Oil change', odometer=40000, date=utc_today() - timedelta(days=DAYS_AGO))

    add(ServiceEntry, service_type='inspection', title='Inspection', notes='No oil change performed', odometer=60000)
    add(RepairEntry, repair_type='other', title='Bodywork', notes='Oil change not needed', odometer=60000)

    assert last_readings('oil_change') == [40000]


def test_two_oil_changes_on_the_same_day_use_the_later_reading(car):
    add, last_readings = car

    add(ServiceEntry, service_type='oil_change', title='Oil change', odometer=40000)
    add(ServiceEntry, service_type='oil_change', title='Oil change', odometer=60000)

    assert last_readings('oil_change') == [60000]


def test_a_repair_and_a_service_on_the_same_day_are_ordered_by_reading_then_service_first(car):
    add, last_readings = car

    add(RepairEntry, repair_type='battery', title='Battery', odometer=59000)
    add(ServiceEntry, service_type='other', title='Battery', odometer=58000)
    add(RepairEntry, repair_type='timing_belt', title='Timing belt', odometer=57000)
    add(ServiceEntry, service_type='timing_belt', title='Timing belt', odometer=57000)

    assert last_readings('battery', 'timing_belt') == [59000, 57000]


def test_a_repair_that_names_a_part_counts_for_that_part_only(car):
    add, last_readings = car

    add(RepairEntry, repair_type='brakes', title='Brake pads', odometer=60000)

    assert last_readings('brake_pads', 'brake_fluid') == [60000, None]


# FIX-167: a long history neither hides the last work on a part nor shrinks the totals.
DISPLAYED_ROWS = 500


@pytest.mark.parametrize('unrelated', [DISPLAYED_ROWS - 1, DISPLAYED_ROWS, DISPLAYED_ROWS + 1])
def test_the_last_oil_change_and_the_totals_survive_a_long_history(client, user, auth_headers, unrelated):
    vehicle = Vehicle(user_id=user.id, name='Car', make='Acme', model='Road', fuel_type='petrol', current_mileage=60000,
                      distance_unit='km')
    db.session.add(vehicle)
    db.session.flush()
    db.session.add(ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today() - timedelta(days=2), amount=1,
                                currency='GBP', service_type='oil_change', title='Oil change', odometer=59999))
    db.session.add_all(ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today() - timedelta(days=1), amount=1,
                                    currency='GBP', service_type='other', title=f'Wash {number}')
                       for number in range(unrelated))
    db.session.add(RepairEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today() - timedelta(days=3), amount=1,
                               currency='GBP', repair_type='other', title='Wiper'))
    db.session.commit()
    user.currency = 'GBP'
    db.session.commit()

    health = client.get(f'/api/vehicles/{vehicle.id}/health', headers=auth_headers(user.id)).get_json()

    assert health['components']['oil_change']['last_service_mileage'] == 59999
    assert health['components']['oil_change']['status'] == 'good'
    assert (health['maintenance']['total_services'], health['maintenance']['total_repairs']) == (unrelated + 1, 1)
    assert sum(health['cost_efficiency']['monthly_costs'].values()) == unrelated + 2


# FIX-168: work recorded without a reading is not counted from zero.
def test_work_without_a_reading_is_reported_as_done_with_unknown_distance_not_as_overdue(car):
    add, _ = car
    add(ServiceEntry, service_type='oil_change', title='Oil change')

    oil = _component(car, 'oil_change')

    assert (oil['status'], oil['wear_percentage'], oil['km_since_last']) == ('unknown', None, None)
    assert oil['last_service_date'] == utc_today().isoformat()
    assert all(action.get('component') != 'oil_change' for action in _health(car)['recommended_actions'])


def test_a_reading_of_zero_is_a_reading(car):
    add, _ = car
    add(ServiceEntry, service_type='oil_change', title='Oil change', odometer=0)

    oil = _component(car, 'oil_change')

    assert (oil['status'], oil['km_since_last'], oil['last_service_mileage']) == ('overdue', 60000, 0)


def test_a_known_reading_resets_the_distance(car):
    add, _ = car
    add(ServiceEntry, service_type='oil_change', title='Oil change', odometer=60000)

    oil = _component(car, 'oil_change')

    assert (oil['status'], oil['km_since_last'], oil['wear_percentage']) == ('good', 0, 0)


def test_a_part_with_no_recorded_work_is_still_counted_from_zero(car):
    assert _component(car, 'oil_change')['status'] == 'overdue'


# FIX-169: a completion sent again with the same operation key is answered, not repeated.
def test_a_repeated_completion_creates_one_service(client, user, auth_headers):
    from tests.test_mutation_retries import operation
    vehicle = Vehicle(user_id=user.id, name='Car', make='Acme', model='Road', fuel_type='petrol', current_mileage=60000,
                      distance_unit='km')
    db.session.add(vehicle)
    db.session.commit()
    url, vehicle_id = f'/api/vehicles/{vehicle.id}/health/actions/complete', vehicle.id
    one_intent, another_intent = operation(auth_headers(user.id)), operation(auth_headers(user.id))
    payload = {'component': 'oil_change', 'mileage': 60000, 'notes': 'Done at home'}

    first = client.post(url, headers=one_intent, json=payload)
    repeated = client.post(url, headers=one_intent, json=payload)

    assert (first.status_code, repeated.status_code) == (201, 201)
    assert repeated.headers['Idempotent-Replay'] == 'true'
    assert repeated.get_json() == first.get_json()
    assert ServiceEntry.query.filter_by(vehicle_id=vehicle_id).count() == 1

    changed = client.post(url, headers=one_intent, json={**payload, 'mileage': 60100})
    assert (changed.status_code, changed.get_json()['code']) == (409, 'OPERATION_KEY_REUSED')

    second = client.post(url, headers=another_intent, json=payload)
    assert second.status_code == 201 and second.get_json()['service_entry_id'] != first.get_json()['service_entry_id']
    assert ServiceEntry.query.filter_by(vehicle_id=vehicle_id).count() == 2


def test_a_completion_without_an_operation_key_still_works(client, user, auth_headers):
    vehicle = Vehicle(user_id=user.id, name='Car', make='Acme', model='Road', fuel_type='petrol', current_mileage=60000,
                      distance_unit='km')
    db.session.add(vehicle)
    db.session.commit()

    plain = client.post(f'/api/vehicles/{vehicle.id}/health/actions/complete', headers=auth_headers(user.id),
                        json={'component': 'oil_change'})

    assert plain.status_code == 201
