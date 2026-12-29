"""F05-G records a cumulative plug-in hybrid electric reading in the vehicle unit."""
from app import db
from app.models import ChargingEntry, MutationOperation
from tests.test_charging import METERED, create, edit, garage
from tests.test_mutation_retries import operation


def test_optional_electric_reading_round_trips_in_vehicle_unit(client, garage):
    auth, car, url = garage
    car.distance_unit = 'miles'
    db.session.commit()
    row = create(client, garage, odometer=200)
    assert row['electric_odometer'] is None
    row = edit(client, garage, row, electric_odometer='0')
    assert row['electric_odometer'] == 0 and row['odometer'] == 200
    row = edit(client, garage, row, electric_odometer=120)
    assert edit(client, garage, row, notes='Corrected')['electric_odometer'] == 120
    assert car.current_mileage == 200
    db.session.remove()
    saved, = client.get(url, headers=auth).json['entries']
    assert saved['electric_odometer'] == 120 and saved['odometer'] == 200
    assert edit(client, garage, saved, electric_odometer=None, odometer=None)['electric_odometer'] is None
    maximum = create(client, garage, odometer=2147483647, electric_odometer=2147483647)
    assert maximum['electric_odometer'] == maximum['odometer'] == 2147483647


def test_bad_readings_cannot_change_mileage_or_leave_partial_edits(client, garage):
    auth, car, url = garage
    for electric, total in [(0, None), (1, 0), (-1, 100), (True, 100), ('1.5', 100), (2147483648, 2147483647)]:
        payload = dict(METERED, odometer=total, electric_odometer=electric)
        response = client.post(url, headers=operation(auth), json=payload)
        assert response.status_code == 400 and response.json['field'] == 'electric_odometer'
    assert car.current_mileage == ChargingEntry.query.count() == MutationOperation.query.count() == 0
    row = create(client, garage, odometer=100, electric_odometer=75)
    item = f"{url}/{row['id']}"
    for update in [dict(odometer=None), dict(odometer=74), dict(electric_odometer=101)]:
        response = client.put(item, headers=operation(auth, row['revision']), json=dict(update, notes='Invalid'))
        assert response.status_code == 400
        assert client.get(item, headers=auth).json == row


def test_only_plug_in_hybrids_can_add_evidence_but_old_readings_survive_type_changes(client, garage):
    auth, car, url = garage
    row = create(client, garage, odometer=100, electric_odometer=75)
    for fuel_type in ('electric', 'hybrid', 'petrol'):
        car.fuel_type = fuel_type
        db.session.commit()
        payload = dict(METERED, odometer=300, electric_odometer=0)
        assert client.post(url, headers=operation(auth), json=payload).status_code == 400
        response = client.put(f"{url}/{row['id']}", headers=operation(auth, row['revision']),
                              json={'electric_odometer': 80})
        assert response.status_code == 400
        row = edit(client, garage, row, notes=f'Corrected type to {fuel_type}')
        assert row['electric_odometer'] == 75 and car.current_mileage == 100
    assert edit(client, garage, row, electric_odometer=None)['electric_odometer'] is None


def test_existing_total_without_a_known_unit_cannot_gain_an_electric_reading(client, garage):
    auth, car, url = garage
    row = create(client, garage, odometer=100)
    car.distance_unit = None
    db.session.commit()
    response = client.put(f"{url}/{row['id']}", headers=operation(auth, row['revision']),
                          json={'electric_odometer': 50})
    assert response.status_code == 400 and response.json['field'] == 'electric_odometer'
    assert edit(client, garage, row, notes='Historical')['electric_odometer'] is None


def test_archive_keeps_electric_evidence_and_permanent_vehicle_delete_removes_it(client, garage):
    auth, car, _ = garage
    session = create(client, garage, odometer=400, electric_odometer=123)
    url = f'/api/vehicles/{car.id}'
    assert client.delete(url, headers=auth).status_code == 200
    db.session.remove()
    assert db.session.get(ChargingEntry, session['id']).electric_odometer == 123
    assert client.delete(url + '?hard=true', headers=auth).status_code == 200
    db.session.remove()
    assert db.session.scalars(db.select(ChargingEntry.__table__.c.id)).all() == []
