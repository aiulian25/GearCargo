"""Personal restore keeps template distances and explicitly disabled parts distinct from defaults."""
from datetime import date
from io import BytesIO
import json

import pytest

from app import db
from app.models import Reminder, Vehicle
from app.routes.backup import gather_user_data, import_backup_data
from tests.test_backup_full_roundtrip import make_target


@pytest.mark.parametrize('mode', ['merge', 'replace'])
@pytest.mark.parametrize('kind', ['json', 'zip'])
def test_restore_keeps_disabled_components_and_respects_later_local_reset(client, user, auth_headers, mode, kind):
    templates = client.get('/api/vehicles/maintenance-templates?distance_unit=miles',
                           headers=auth_headers(user.id)).json['templates']
    settings = {**templates['electric'], 'brake_pads': 31001}
    source = Vehicle(user_id=user.id, name='EV', fuel_type='electric', distance_unit='miles',
                     maintenance_intervals=settings.copy())
    db.session.add(source)
    db.session.flush()
    db.session.add(Reminder(user_id=user.id, vehicle_id=source.id, title='Brake inspection',
                            due_date=date(2027, 6, 15), due_mileage=35000, notify_email=False))
    db.session.add(Vehicle(user_id=user.id, name='Retired', archived=True, distance_unit='km',
                           maintenance_intervals={'timing_belt': 'disabled'}))
    db.session.commit()
    export = client.post('/api/backup/export', headers=auth_headers(user.id), json={'format': kind})
    assert export.status_code == 200
    target = make_target()

    def restore():
        response = client.post('/api/backup/import', headers=auth_headers(target.id), data={
            'file': (BytesIO(export.data), f'garage.{kind}'), 'merge_mode': mode,
        })
        assert response.status_code == 200, response.json
        return response.json['imported']

    assert restore()['vehicles'] == 2
    active = Vehicle.query.filter_by(user_id=target.id, archived=False).one()
    retired = Vehicle.query.filter_by(user_id=target.id, archived=True).one()
    assert active.maintenance_intervals == settings and active.distance_unit == 'miles'
    assert retired.maintenance_intervals == {'timing_belt': 'disabled'}
    assert retired.distance_unit == 'km'
    url = f'/api/vehicles/{active.id}'
    headers = auth_headers(target.id)
    restored = client.get(url + '/health', headers=headers).json['components']
    assert restored['brake_pads']['interval'] == 31001
    assert restored['cabin_filter']['interval'] == 15500
    assert 'spark_plugs' not in restored and 'oil_change' not in restored

    # Replaying an unchanged source must not undo a deliberate local reset.
    reset = client.put(url, json={'maintenance_intervals': None},
                       headers={**headers, 'If-Match': f'"{active.revision}"'})
    assert reset.status_code == 200
    assert restore()['exact_repeats'] == 3  # two vehicles and their one manual reminder
    db.session.refresh(active)
    assert active.maintenance_intervals is None
    defaults = client.get(url + '/health', headers=headers).json['components']
    assert defaults['brake_pads']['interval'] == 31000
    assert defaults['oil_change']['interval'] == 6000
    assert Vehicle.query.filter_by(user_id=target.id).count() == 2
    reminder = Reminder.query.filter_by(user_id=target.id).one()
    assert reminder.vehicle_id == active.id and reminder.title == 'Brake inspection'
    assert reminder.due_mileage == 35000 and reminder.notify_email is False
    assert Vehicle.query.filter_by(user_id=user.id, archived=False).one().maintenance_intervals == settings


def test_older_numeric_overrides_and_missing_units_survive_restore(user):
    data = {'version': '2.0', 'vehicles': [
        {'id': 1, 'name': 'Old EV', 'fuel_type': 'electric', 'distance_unit': 'mi',
         'maintenance_intervals': {'oil_change': 6001}},
        {'id': 2, 'name': 'Unknown unit', 'maintenance_intervals': {'brake_pads': 12345}},
    ]}
    _, vehicles, _ = import_backup_data(user, data)
    old = db.session.get(Vehicle, vehicles[1])
    unknown = db.session.get(Vehicle, vehicles[2])
    assert old.maintenance_intervals == {'oil_change': 6001} and old.distance_unit == 'mi'
    assert unknown.maintenance_intervals == {'brake_pads': 12345} and unknown.distance_unit is None


@pytest.mark.parametrize('invalid', [
    {'oil_change': None}, {'oil_change': False}, {'oil_change': 0}, {'brake_fluid': 10.5},
    {'spark_plugs': 'Disabled'}, {'unknown_part': 'disabled'},
    {'brake_pads': '31001'},  # A numeric string would silently fall back to a default on read.
])
def test_malformed_component_rejects_whole_restore_before_writing(client, user, auth_headers, invalid):
    db.session.add_all([Vehicle(user_id=user.id, name=name) for name in ('First', 'Second')])
    db.session.commit()
    data = gather_user_data(user, False)
    data['vehicles'][1]['maintenance_intervals'] = invalid
    target = make_target()
    response = client.post('/api/backup/import', headers=auth_headers(target.id), data={
        'file': (BytesIO(json.dumps(data).encode()), 'garage.json'), 'merge_mode': 'replace',
    })
    assert response.status_code == 400, response.json
    assert response.json['issues'][0]['path'] == 'vehicles[1].maintenance_intervals'
    assert Vehicle.query.filter_by(user_id=target.id).count() == 0
