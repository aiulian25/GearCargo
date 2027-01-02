"""FIX-204: a vehicle that stores miles as `mi` keeps its tire history writable and its backups working.

Vehicles accept both spellings. The two tire guards compared the stored text with 'km' and 'miles',
so one tire set on such a vehicle refused every tire write and every personal backup of the account.
"""
import json
from datetime import datetime, timezone
from io import BytesIO

import pytest

import app.services as services
from app import db
from app.models import Backup, BackupSchedule, User
from app.models.tire import TireSet
from app.services.scheduler_ownership import run_due_job
from tests.test_scheduler_coordination import definition
from tests.test_tire_lifecycle import car, create, event, headers  # noqa: F401  (car is a fixture)

EXPORT_URL = '/api/backup/export'
IMPORT_URL = '/api/backup/import'
MILES_TO_KM = 1.609344
SHORT_SPELLING = 'mi'
DISTANCE_DRIVEN = 500


@pytest.fixture()
def set_on_mi_vehicle(client, user, car, auth_headers):  # noqa: F811
    """A tire set created, fitted, corrected and removed while the vehicle stores `mi`."""
    car.distance_unit = SHORT_SPELLING
    db.session.commit()
    record = create(client, user, car, auth_headers)
    record = event(client, user, auth_headers, record, 'install', None).json
    record = event(client, user, auth_headers, record, 'remove', 1500, '2026-02-01').json
    corrected = client.put(f'/api/tire-sets/{record["id"]}/events/{record["events"][0]["id"]}',
                           headers=headers(auth_headers, user, record), json={'date': '2026-01-01', 'odometer': 1000})
    assert corrected.status_code == 200, corrected.json
    return corrected.json


def test_tire_writes_work_and_distances_are_miles(set_on_mi_vehicle):
    assert set_on_mi_vehicle['distance'] == DISTANCE_DRIVEN
    assert set_on_mi_vehicle['known_distance_km'] == pytest.approx(DISTANCE_DRIVEN * MILES_TO_KM)


@pytest.mark.parametrize('export_format', ['json', 'zip'])
def test_the_account_exports_and_restores_with_the_same_tire_distance(
        client, user, auth_headers, set_on_mi_vehicle, export_format):
    exported = client.post(EXPORT_URL, headers=auth_headers(user.id),
                           json={'format': export_format, 'include_attachments': False})
    destination = User(username='destination', email='destination@example.invalid', is_active=True)
    destination.set_password('TestOnlyPassword123!')
    db.session.add(destination)
    db.session.commit()

    restored = client.post(IMPORT_URL, headers=auth_headers(destination.id),
                           data={'file': (BytesIO(exported.data), f'backup.{export_format}')})

    assert (exported.status_code, restored.status_code) == (200, 200), (exported.json, restored.json)
    copy = TireSet.query.filter_by(user_id=destination.id).one()
    reread = client.get(f'/api/tire-sets/{copy.id}', headers=auth_headers(destination.id)).json
    assert (reread['distance_unit'], reread['distance']) == (SHORT_SPELLING, DISTANCE_DRIVEN)
    assert reread['known_distance_km'] == pytest.approx(DISTANCE_DRIVEN * MILES_TO_KM)


def test_the_scheduled_backup_of_the_account_completes(app, user, set_on_mi_vehicle):
    now = datetime.now(timezone.utc)
    db.session.add(BackupSchedule(user_id=user.id, enabled=True, frequency='weekly', day_of_week=now.weekday(),
                                  hour=now.hour, include_attachments=False))
    db.session.commit()

    run_due_job(app, 'send_scheduled_backups', definition(app, services.process_scheduled_backups,
                                                          name='send_scheduled_backups'))

    db.session.expire_all()
    assert [backup.status for backup in Backup.query.filter_by(user_id=user.id)] == ['completed']


def test_a_real_change_of_unit_stays_locked(client, user, car, auth_headers, set_on_mi_vehicle):  # noqa: F811
    changed = client.put(f'/api/vehicles/{car.id}', headers=auth_headers(user.id), json={'distance_unit': 'km'})

    assert changed.status_code == 409, changed.json
    db.session.refresh(car)
    assert car.distance_unit == SHORT_SPELLING


def test_an_unknown_unit_is_still_refused(client, user, car, auth_headers):  # noqa: F811
    car.distance_unit = 'furlongs'
    db.session.commit()

    refused = client.post('/api/tire-sets', headers=headers(auth_headers, user), json={
        'vehicle_id': car.id, 'name': 'Summer set', 'tires': ['A', 'B', 'C', 'D']})

    assert refused.status_code == 400
    assert 'vehicle_id' in json.dumps(refused.json)
