"""P07-A: the opt-in header is a projection of the current owner's full vehicle."""
from datetime import date

import pytest

from app import db
from app.models import User, Vehicle


@pytest.fixture
def garage(app):
    with app.app_context():
        owner, other = [
            User(username=name, email=f'{name}@example.invalid', is_active=True,
                 password_hash='unused')
            for name in ('owner', 'other')
        ]
        db.session.add_all([owner, other])
        db.session.flush()
        car = Vehicle(
            user_id=owner.id, name='Mașina', make='Honda', model='Civic', year=2018,
            license_plate='TEST', current_mileage=850, distance_unit='miles',
            vin='12345678901234567', fuel_type='petrol', tank_capacity=47.5, engine_cc=1500,
            drivetrain='fwd', vehicle_height_cm=142, vehicle_width_cm=180,
            vehicle_length_cm=451, vehicle_weight_kg=1250, purchase_price=0,
            purchase_currency='GBP', purchase_date=date(2024, 5, 1),
            maintenance_intervals={'oil_change': 5000},
        )
        db.session.add(car)
        db.session.flush()
        ids = owner.id, other.id, car.id, car.revision
        db.session.commit()
        return ids


def test_header_matches_full_record_and_keeps_edit_fields_on_default_read(client, auth_headers, garage):
    owner, _, car, revision = garage
    headers = auth_headers(owner)
    url = f'/api/vehicles/{car}'
    header = client.get(url + '?view=header', headers=headers)
    assert header.status_code == 200
    assert header.json == {
        'id': car, 'revision': revision, 'name': 'Mașina', 'full_name': '2018 Honda Civic',
        'make': 'Honda', 'model': 'Civic', 'year': 2018, 'license_plate': 'TEST',
        'current_mileage': 850, 'distance_unit': 'miles', 'archived': False, 'archived_at': None,
        'task_options_version': 1, 'fuel_type': 'petrol', 'charging_writes_enabled': True,
    }

    # A full read after the header must still populate EditVehicle and its unit lock.
    full = client.get(url, headers=headers)
    assert full.status_code == 200
    assert len(header.data) < len(full.data)
    expected = {
        **header.json,
        'vin': '12345678901234567', 'fuel_type': 'petrol', 'tank_capacity': 47.5,
        'engine_cc': 1500, 'drivetrain': 'fwd', 'vehicle_height_cm': 142,
        'vehicle_width_cm': 180, 'vehicle_length_cm': 451, 'vehicle_weight_kg': 1250,
        'purchase_date': '2024-05-01', 'purchase_currency': 'GBP', 'purchase_price': 0,
        'maintenance_intervals': {'oil_change': 5000}, 'distance_unit_locked': True,
        'photo': None, 'photo_url': None, 'photo_thumbnails': {},
    }
    assert {key: full.json[key] for key in expected} == expected
    assert full.json['stats']['fuel_entries_count'] == 0
    assert client.get(url + '?view=other', headers=headers).json == full.json


@pytest.mark.parametrize('unit', ['km', 'mi', None, 'unknown'])
def test_header_preserves_stored_units_and_name_fallback(app, client, auth_headers, garage, unit):
    owner, _, car, _ = garage
    with app.app_context():
        vehicle = db.session.get(Vehicle, car)
        vehicle.make = vehicle.model = vehicle.year = None
        vehicle.distance_unit = unit
        db.session.commit()
    headers = auth_headers(owner)
    url = f'/api/vehicles/{car}'
    header = client.get(url + '?view=header', headers=headers).json
    full = client.get(url, headers=headers).json
    assert header['full_name'] == header['name'] == 'Mașina'
    assert header['distance_unit'] == unit
    assert header == {key: full[key] for key in header}


def test_header_follows_archive_restore_and_revision(client, auth_headers, garage):
    owner, _, car, revision = garage
    headers = auth_headers(owner)
    url = f'/api/vehicles/{car}'
    for action, archived in [('archive', True), ('unarchive', False)]:
        change = client.post(f'{url}/{action}', headers=headers)
        assert change.status_code == 200
        record = change.json['vehicle']
        header = client.get(url + '?view=header', headers=headers).json
        assert header['archived'] is archived
        assert header['archived_at'] == record['archived_at']
        if archived:
            assert header['archived_at'].endswith('Z')
        else:
            assert header['archived_at'] is None
        assert header['revision'] == record['revision'] != revision
        revision = record['revision']


def test_header_has_the_same_owner_and_missing_record_rules(client, auth_headers, garage):
    owner, other, car, _ = garage
    for caller, vehicle_id in [(other, car), (owner, car + 1)]:
        headers = auth_headers(caller)
        url = f'/api/vehicles/{vehicle_id}'
        full = client.get(url, headers=headers)
        header = client.get(url + '?view=header', headers=headers)
        assert full.status_code == header.status_code == 404
        assert full.json == header.json == {'error': 'Vehicle not found'}


# FIX-184: the documented header fields are exactly those returned, active or archived, capability on or off.
def _documented_header_fields():
    from pathlib import Path
    import re
    text = (Path(__file__).resolve().parents[2] / 'docs' / 'VEHICLE_HEADERS.md').read_text()
    contract = text[text.index('The response is a flat object'):text.index('The header skips')]
    rows = [line for line in contract.splitlines() if line.startswith('| ') and not line.startswith('| Purpose')]
    return {field for row in rows for field in re.findall(r'`([a-z_]+)`', row.split('|')[2])}


@pytest.mark.parametrize('archived', [False, True])
@pytest.mark.parametrize('charging', [True, False])
def test_the_documented_header_fields_are_the_returned_ones(app, client, auth_headers, garage, archived, charging):
    owner, _, car, _ = garage
    with app.app_context():
        db.session.get(Vehicle, car).archived = archived
        db.session.commit()
    app.config['CHARGING_WRITES_ENABLED'] = charging

    header = client.get(f'/api/vehicles/{car}?view=header', headers=auth_headers(owner)).json

    assert set(header) == _documented_header_fields()
    assert len(header) == 15 and header['charging_writes_enabled'] is charging and header['archived'] is archived
