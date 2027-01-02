"""FIX-043, the consequences: due work and warranty cover read the vehicle's mileage.

A fuel note edit lowered a mileage the owner had entered, which removed a wear warning and
brought back a warranty that had already run out by distance.
"""
import uuid
from datetime import date
from decimal import Decimal

from app import db
from app.models import ConsumableEntry, FuelEntry, ServiceEntry, Vehicle
from app.services.due import build_due_items
from app.services.warranty import build_vehicle_warranties

OWNER_ENTERED = 19000
ON_THE_DAY = date(2026, 10, 2)


def _vehicle(user, unit='km'):
    vehicle = Vehicle(user_id=user.id, name='Car', distance_unit=unit, current_mileage=OWNER_ENTERED)
    db.session.add(vehicle)
    db.session.flush()
    fill = FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2026, 9, 1), odometer=15000,
                     liters=Decimal('40'), amount=Decimal('60'), total_price=Decimal('60'))
    db.session.add(fill)
    db.session.commit()
    return vehicle, fill


def _edit_note(client, auth_headers, user, fill):
    response = client.put(f'/api/fuel/{fill.id}', json={'notes': 'Only a note'}, headers={
        **auth_headers(user.id), 'Idempotency-Key': uuid.uuid4().hex, 'X-GearCargo-Mutation-Version': '1',
        'If-Match': f'"{fill.revision}"'})
    assert response.status_code == 200, response.get_json()
    db.session.expire_all()


def test_a_worn_part_stays_due_after_a_fuel_note_is_edited(client, user, auth_headers):
    vehicle, fill = _vehicle(user)
    db.session.add(ConsumableEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2026, 8, 1), consumable_type='tire',
                                   install_date=date(2026, 8, 1), install_odometer=18000, expected_lifespan_km=1000,
                                   amount=Decimal('100')))
    db.session.commit()
    before = build_due_items(user.id, today=ON_THE_DAY)

    _edit_note(client, auth_headers, user, fill)

    assert before and build_due_items(user.id, today=ON_THE_DAY) == before
    assert db.session.get(Vehicle, vehicle.id).current_mileage == OWNER_ENTERED


def test_a_warranty_that_ran_out_by_distance_stays_run_out(client, user, auth_headers):
    vehicle, fill = _vehicle(user, unit='mi')
    service = ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2026, 10, 1), odometer=18000,
                           amount=Decimal('200'), warranty_months=24, warranty_km=1000)
    db.session.add(service)
    db.session.commit()
    before = build_vehicle_warranties(db.session.get(Vehicle, vehicle.id), today=ON_THE_DAY)

    _edit_note(client, auth_headers, user, fill)

    assert before == [] == build_vehicle_warranties(db.session.get(Vehicle, vehicle.id), today=ON_THE_DAY)
    assert db.session.get(Vehicle, vehicle.id).current_mileage == OWNER_ENTERED
