"""FIX-233: an imported vehicle is linked to an existing one only when exactly one can be meant.

The first vehicle with the same VIN or the same plate used to win, so the vehicle that received a
whole imported history depended on the order of the rows.
"""
import itertools
from datetime import date
from decimal import Decimal

import pytest

from app import db
from app.models import ServiceEntry, Vehicle
from app.services.backup_schema import export_user_data, prepare_backup
from app.services.import_identity import (
    VEHICLE_LINK_AMBIGUOUS, VEHICLE_LINK_REQUIRED, ImportConflict, ImportPlan,
)
from tests.test_import_identity import apply, other_user, vehicle

VIN_OF_THE_IMPORTED_CAR = 'WVWZZZ1JZXW000001'
ANOTHER_VIN = 'WVWZZZ1JZXW000002'
SHARED_PLATE = 'ABC12'
ANOTHER_PLATE = 'NEW998'
SOURCE_NUMBERS = itertools.count(1)


def incoming(*cars):
    """A backup of another account holding one car per (vin, plate, service amount)."""
    source = other_user(f'source{next(SOURCE_NUMBERS)}')
    for vin, plate, amount in cars:
        car = vehicle(source, vin=vin, license_plate=plate)
        db.session.add(ServiceEntry(user_id=source.id, vehicle_id=car.id, date=date(2026, 1, 1),
                                    amount=Decimal(amount), title='Service'))
    db.session.commit()
    return export_user_data(source)


def vehicle_actions(user, payload):
    preview = ImportPlan(user, prepare_backup(payload)).preview
    return preview, [(row['reason'], row['existing_id']) for row in preview['records'] if row['kind'] == 'vehicles']


def services_by_vehicle(user):
    return {vehicle_id: sorted(str(entry.amount.normalize()) for entry in ServiceEntry.query.filter_by(
        user_id=user.id, vehicle_id=vehicle_id)) for (vehicle_id,) in db.session.query(Vehicle.id).filter_by(user_id=user.id)}


@pytest.mark.parametrize('plate_match_first', [True, False], ids=['plate match first', 'vin match first'])
def test_a_same_plate_on_a_car_with_another_vin_is_not_a_match(app, user, plate_match_first):
    by_plate = dict(vin=ANOTHER_VIN, license_plate=SHARED_PLATE)
    by_vin = dict(vin=VIN_OF_THE_IMPORTED_CAR, license_plate=ANOTHER_PLATE)
    first, second = (by_plate, by_vin) if plate_match_first else (by_vin, by_plate)
    created = [vehicle(user, **first), vehicle(user, **second)]
    same_car = next(car for car in created if car.vin == VIN_OF_THE_IMPORTED_CAR)
    other_car = next(car for car in created if car.vin == ANOTHER_VIN)
    payload = incoming((VIN_OF_THE_IMPORTED_CAR, SHARED_PLATE, '75'))

    preview, actions = vehicle_actions(user, payload)
    apply(user, payload, conflict_policy='keep_existing')

    assert actions == [(VEHICLE_LINK_REQUIRED, same_car.id)] and not preview['blocked']
    assert services_by_vehicle(user) == {same_car.id: ['75'], other_car.id: []}


def test_two_existing_vehicles_with_the_plate_stop_the_import(app, user):
    cars = [vehicle(user, license_plate=SHARED_PLATE), vehicle(user, license_plate=SHARED_PLATE)]
    payload = incoming((None, SHARED_PLATE, '75'))

    preview, actions = vehicle_actions(user, payload)
    with pytest.raises(ImportConflict, match='more than one'):
        apply(user, payload, conflict_policy='keep_existing')
    db.session.rollback()

    assert actions == [(VEHICLE_LINK_AMBIGUOUS, None)]
    assert preview['blocked'] and preview['vehicle_ambiguous']
    assert services_by_vehicle(user) == {car.id: [] for car in cars}


def test_two_imported_vehicles_cannot_both_go_to_one_existing_vehicle(app, user):
    car = vehicle(user, license_plate=SHARED_PLATE)
    payload = incoming((None, SHARED_PLATE, '75'), (None, SHARED_PLATE, '120'))

    preview, actions = vehicle_actions(user, payload)
    with pytest.raises(ImportConflict, match='more than one'):
        apply(user, payload, conflict_policy='keep_existing')
    db.session.rollback()

    assert actions == [(VEHICLE_LINK_AMBIGUOUS, None)] * 2 and preview['blocked']
    assert services_by_vehicle(user) == {car.id: []}


def test_a_single_match_is_proposed_and_takes_the_history_when_kept(app, user):
    car = vehicle(user, license_plate=SHARED_PLATE)
    bystander = vehicle(user, license_plate=ANOTHER_PLATE)
    payload = incoming((None, SHARED_PLATE, '75'))

    preview, actions = vehicle_actions(user, payload)
    apply(user, payload, conflict_policy='keep_existing')

    assert actions == [(VEHICLE_LINK_REQUIRED, car.id)] and not preview['blocked']
    assert services_by_vehicle(user) == {car.id: ['75'], bystander.id: []}


def test_a_single_match_in_other_distance_units_is_still_stopped(app, user):
    vehicle(user, license_plate=SHARED_PLATE, distance_unit='mi')
    payload = incoming((None, SHARED_PLATE, '75'))

    preview, actions = vehicle_actions(user, payload)

    assert [reason for reason, _ in actions] == ['distance_unit_mismatch'] and preview['blocked']
    assert 'vehicle_ambiguous' not in preview
