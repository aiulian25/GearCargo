
import pytest

from app import db
from app.models import FuelEntry, Vehicle
from app.utils.timeutils import utc_today


def _create_vehicle_and_entries(user_id, vehicle_mileage=0, odometers=None):
    vehicle = Vehicle(
        user_id=user_id,
        name="Test Vehicle",
        fuel_type="petrol",
        current_mileage=vehicle_mileage,
    )
    db.session.add(vehicle)
    db.session.flush()

    created_entries = []
    for value in odometers or []:
        entry = FuelEntry(
            user_id=user_id,
            vehicle_id=vehicle.id,
            date=utc_today(),
            odometer=value,
            liters=10,
            total_price=20,
            amount=20,
            currency="EUR",
            fuel_type="petrol",
            full_tank=True,
        )
        db.session.add(entry)
        created_entries.append(entry)

    db.session.commit()
    return vehicle.id, [entry.id for entry in created_entries]


def test_update_vehicle_mileage_allows_decrease_above_recorded_max(app, client, user, auth_headers):
    with app.app_context():
        vehicle_id, _ = _create_vehicle_and_entries(
            user.id,
            vehicle_mileage=20000,
            odometers=[15000, 18000],
        )

    response = client.post(
        f"/api/vehicles/{vehicle_id}/mileage",
        headers=auth_headers(user.id),
        json={"mileage": 19000},
    )

    assert response.status_code == 200
    payload = response.get_json()
    assert payload["current_mileage"] == 19000


def test_update_vehicle_mileage_rejects_below_recorded_max(app, client, user, auth_headers):
    with app.app_context():
        vehicle_id, _ = _create_vehicle_and_entries(
            user.id,
            vehicle_mileage=22000,
            odometers=[15000, 18000],
        )

    response = client.post(
        f"/api/vehicles/{vehicle_id}/mileage",
        headers=auth_headers(user.id),
        json={"mileage": 17000},
    )

    assert response.status_code == 400
    payload = response.get_json()
    assert payload["message_key"] == "vehicles.mileageBelowRecordedMax"
    assert payload["min_allowed_mileage"] == 18000


def test_fuel_update_recalculates_vehicle_current_mileage(app, client, user, auth_headers):
    with app.app_context():
        vehicle_id, entry_ids = _create_vehicle_and_entries(
            user.id,
            vehicle_mileage=20000,
            odometers=[12000, 20000],
        )
        high_entry_id = entry_ids[-1]

    response = client.put(
        f"/api/fuel/{high_entry_id}",
        headers=auth_headers(user.id),
        json={"odometer": 13000},
    )

    assert response.status_code == 200

    with app.app_context():
        vehicle = db.session.get(Vehicle, vehicle_id)
        assert vehicle is not None
        assert vehicle.current_mileage == 13000


# R4-11 — `if not new_mileage` rejected a legitimate 0, and the comparison
# against the recorded maximum raised TypeError on anything non-numeric.

def test_update_vehicle_mileage_accepts_zero_when_nothing_is_recorded(app, client, user, auth_headers):
    with app.app_context():
        vehicle_id, _ = _create_vehicle_and_entries(user.id, vehicle_mileage=5000)

    response = client.post(
        f"/api/vehicles/{vehicle_id}/mileage",
        headers=auth_headers(user.id),
        json={"mileage": 0},
    )

    assert response.status_code == 200, response.get_json()   # was: 400 "required"
    assert response.get_json()["current_mileage"] == 0
    with app.app_context():
        assert db.session.get(Vehicle, vehicle_id).current_mileage == 0


def test_update_vehicle_mileage_rejects_zero_below_the_recorded_max(app, client, user, auth_headers):
    with app.app_context():
        vehicle_id, _ = _create_vehicle_and_entries(
            user.id, vehicle_mileage=20000, odometers=[15000])

    response = client.post(
        f"/api/vehicles/{vehicle_id}/mileage",
        headers=auth_headers(user.id),
        json={"mileage": 0},
    )

    assert response.status_code == 400
    payload = response.get_json()
    assert payload["message_key"] == "vehicles.mileageBelowRecordedMax"
    assert payload["min_allowed_mileage"] == 15000


def test_update_vehicle_mileage_accepts_the_numeric_string_a_form_submits(app, client, user, auth_headers):
    with app.app_context():
        vehicle_id, _ = _create_vehicle_and_entries(user.id, vehicle_mileage=5000)

    response = client.post(
        f"/api/vehicles/{vehicle_id}/mileage",
        headers=auth_headers(user.id),
        json={"mileage": "19000"},
    )

    assert response.status_code == 200, response.get_json()
    assert response.get_json()["current_mileage"] == 19000
    with app.app_context():
        assert db.session.get(Vehicle, vehicle_id).current_mileage == 19000


def test_update_vehicle_mileage_rejects_a_non_numeric_value(app, client, user, auth_headers):
    with app.app_context():
        vehicle_id, _ = _create_vehicle_and_entries(user.id, vehicle_mileage=5000)

    response = client.post(
        f"/api/vehicles/{vehicle_id}/mileage",
        headers=auth_headers(user.id),
        json={"mileage": "abc"},
    )

    assert response.status_code == 400, response.get_json()   # was: TypeError 500
    assert response.get_json()["message_key"] == "validation.invalidNumber"
    with app.app_context():
        assert db.session.get(Vehicle, vehicle_id).current_mileage == 5000


def test_update_vehicle_mileage_requires_a_value(app, client, user, auth_headers):
    with app.app_context():
        vehicle_id, _ = _create_vehicle_and_entries(user.id, vehicle_mileage=5000)

    response = client.post(
        f"/api/vehicles/{vehicle_id}/mileage",
        headers=auth_headers(user.id),
        json={},
    )

    assert response.status_code == 400
    assert response.get_json()["message_key"] == "validation.required"
    with app.app_context():
        assert db.session.get(Vehicle, vehicle_id).current_mileage == 5000


# FIX-043: a mileage the owner entered above every recorded odometer survives edits of the entries.

OWNER_ENTERED = 19000


def _vehicle_with_fills_and_an_owner_reading(user_id):
    vehicle_id, entry_ids = _create_vehicle_and_entries(user_id, vehicle_mileage=OWNER_ENTERED, odometers=[15000, 18000])
    return vehicle_id, entry_ids


def _mileage(vehicle_id):
    db.session.expire_all()
    return db.session.get(Vehicle, vehicle_id).current_mileage


@pytest.mark.parametrize('edited', [0, 1], ids=['the older fill', 'the latest fill'])
def test_editing_only_the_notes_of_a_fill_keeps_the_owner_reading(app, client, user, auth_headers, edited):
    vehicle_id, entry_ids = _vehicle_with_fills_and_an_owner_reading(user.id)

    response = client.put(f'/api/fuel/{entry_ids[edited]}', headers=auth_headers(user.id), json={'notes': 'Only a note'})

    assert response.status_code == 200, response.get_json()
    assert _mileage(vehicle_id) == OWNER_ENTERED


@pytest.mark.parametrize('deleted, left', [([0], OWNER_ENTERED), ([1], OWNER_ENTERED), ([0, 1], OWNER_ENTERED)],
                         ids=['an older fill', 'the latest fill', 'every fill'])
def test_deleting_fills_keeps_the_owner_reading(app, client, user, auth_headers, deleted, left):
    vehicle_id, entry_ids = _vehicle_with_fills_and_an_owner_reading(user.id)

    for position in deleted:
        assert client.delete(f'/api/fuel/{entry_ids[position]}', headers=auth_headers(user.id)).status_code == 200

    assert _mileage(vehicle_id) == left


def test_a_new_highest_reading_on_a_fill_raises_the_mileage(app, client, user, auth_headers):
    vehicle_id, entry_ids = _vehicle_with_fills_and_an_owner_reading(user.id)

    response = client.put(f'/api/fuel/{entry_ids[1]}', headers=auth_headers(user.id), json={'odometer': 19500})

    assert response.status_code == 200, response.get_json()
    assert _mileage(vehicle_id) == 19500


def test_lowering_a_fill_below_the_owner_reading_keeps_the_owner_reading(app, client, user, auth_headers):
    vehicle_id, entry_ids = _vehicle_with_fills_and_an_owner_reading(user.id)

    client.put(f'/api/fuel/{entry_ids[1]}', headers=auth_headers(user.id), json={'odometer': 17500})

    assert _mileage(vehicle_id) == OWNER_ENTERED


def test_a_mileage_that_followed_the_fills_still_follows_a_deletion(app, client, user, auth_headers):
    vehicle_id, entry_ids = _create_vehicle_and_entries(user.id, vehicle_mileage=18000, odometers=[15000, 18000])

    client.delete(f'/api/fuel/{entry_ids[1]}', headers=auth_headers(user.id))
    after_the_latest = _mileage(vehicle_id)
    client.delete(f'/api/fuel/{entry_ids[0]}', headers=auth_headers(user.id))

    assert (after_the_latest, _mileage(vehicle_id)) == (15000, 0)
