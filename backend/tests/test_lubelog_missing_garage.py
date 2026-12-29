"""FIX-004: a LubeLogger file with no vehicle is refused; no car is invented for it."""
from datetime import datetime

import pytest

from app import db
from app.models import Entry, InsurancePolicy, Reminder, Vehicle
from app.services.lubelog_import import NO_VEHICLES_ERROR, NO_VEHICLES_MESSAGE_KEY, import_lubelog_to_gearcargo
from tests.test_lubelog_import import VEHICLE_ONE, _lubelog_zip, _make_user

JANUARY = datetime(2026, 1, 1)
PLACEHOLDER_ID = 1
SOURCE_VOLUME_UNIT = 'liters'


def tax(record_id, vehicle_id=None, description='Road tax'):
    record = {'_id': record_id, 'Description': description, 'Cost': 120.0, 'IsRecurring': False,
              'RecurringInterval': 'OneYear', 'Date': JANUARY}
    return record if vehicle_id is None else {**record, 'VehicleId': vehicle_id}


def fuel(record_id, vehicle_id):
    return {'_id': record_id, 'VehicleId': vehicle_id, 'Gallons': 40.0, 'Cost': 60.0, 'Mileage': 12000,
            'IsFillToFull': True, 'Date': JANUARY}


def repair(record_id, vehicle_id):
    return {'_id': record_id, 'VehicleId': vehicle_id, 'Cost': 300.0, 'Mileage': 12500, 'Description': 'Bumper',
            'Date': JANUARY}


SOURCES_WITHOUT_A_VEHICLE = [
    pytest.param([], 0, id='empty database'),
    pytest.param([{'_id': 9, 'Theme': 'dark', 'Locale': 'en-GB'}], 0, id='unrecognized records'),
    pytest.param([tax(10, PLACEHOLDER_ID), fuel(11, PLACEHOLDER_ID), repair(12, PLACEHOLDER_ID), tax(13)], 4,
                 id='orphans of vehicle 1 and with no vehicle'),
    pytest.param([tax(10, 7), tax(11, 7, 'Car Insurance premium'), fuel(12, 8)], 3, id='orphans of other vehicles'),
]


@pytest.fixture(autouse=True)
def application_context(app):
    with app.app_context():
        yield


def run(user, records, **options):
    settings = {'merge_mode': 'merge', 'distance_unit': 'km', 'source_volume_unit': SOURCE_VOLUME_UNIT,
                'source_distance_unit': 'km', **options}
    return import_lubelog_to_gearcargo(user, _lubelog_zip(records), **settings)


def stored():
    return (Vehicle.query.count(), Entry.query.count(), InsurancePolicy.query.count(), Reminder.query.count())


@pytest.mark.parametrize('records, orphans', SOURCES_WITHOUT_A_VEHICLE)
@pytest.mark.parametrize('options', [{'preview': True}, {}, {'merge_mode': 'replace'}], ids=['preview', 'apply', 'replace'])
def test_a_source_without_a_vehicle_is_refused_and_writes_nothing(records, orphans, options):
    user = _make_user()
    kept = Vehicle(user_id=user.id, name='Already here')
    db.session.add(kept)
    db.session.commit()

    result = run(user, records, **options)

    assert result == {'error': NO_VEHICLES_ERROR, 'message_key': NO_VEHICLES_MESSAGE_KEY, 'skipped_unmatched_records': orphans}
    assert stored() == (1, 0, 0, 0) and Vehicle.query.one().name == 'Already here'


def test_orphans_beside_a_real_vehicle_are_counted_and_the_vehicle_imports():
    user = _make_user()
    result = run(user, [VEHICLE_ONE, tax(10, 1), tax(11, 2), fuel(12, 3)])
    assert result.get('error') is None, result
    imported = result['imported']
    assert (imported['vehicles'], imported['tax_entries'], imported['skipped_unmatched_records']) == (1, 1, 2)
    assert Vehicle.query.one().make == 'VW' and Entry.query.count() == 1


def test_a_valid_garage_previews_and_imports_as_before():
    user = _make_user()
    records = [VEHICLE_ONE, {**VEHICLE_ONE, '_id': 2, 'LicensePlate': 'ZZ99ZZZ'}, tax(10, 1), tax(11, 2)]
    preview = run(user, records, preview=True)['preview']
    assert preview['new_records'] == 4 and not preview['blocked']
    assert run(user, records)['imported']['skipped_unmatched_records'] == 0
    assert stored() == (2, 2, 0, 0)


@pytest.mark.parametrize('form', [{'preview': 'true'}, {}], ids=['preview', 'apply'])
def test_the_route_answers_400_with_the_reason_and_the_count(client, auth_headers, form):
    user = _make_user()
    response = client.post('/api/backup/import/lubelog', headers=auth_headers(user.id), data={
        'file': (_lubelog_zip([tax(10, PLACEHOLDER_ID), fuel(11, PLACEHOLDER_ID)]), 'lubelog.zip'),
        'distance_unit': 'km', 'source_volume_unit': SOURCE_VOLUME_UNIT, 'source_distance_unit': 'km', **form})
    assert response.status_code == 400
    assert response.json == {'error': NO_VEHICLES_ERROR, 'message_key': NO_VEHICLES_MESSAGE_KEY, 'skipped_unmatched_records': 2}
    assert stored() == (0, 0, 0, 0)
