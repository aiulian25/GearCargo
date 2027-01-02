"""FIX-235: a CSV distance keeps the unit it was reviewed in.

A reading has no unit of its own in the database: it means what its vehicle's unit says. A review
survived a change of that unit, and a file exported from a miles vehicle was read as km elsewhere.
"""
import csv
import io
from datetime import date
from decimal import Decimal

import pytest

from app import db
from app.models import FuelEntry, ServiceEntry, User, Vehicle
from app.services.csv_io import TYPE_MODELS, export_entries_csv, import_entries_csv
from app.services.import_identity import ImportConflict

SERVICE_AT_100_DUE_AT_1000 = 'vehicle_id,date,amount,odometer,next_due_mileage\n{vehicle},2026-01-03,40,100,1000\n'
MISMATCH_KEY = 'csv.distanceUnitMismatch'
LITRES_PER_100_KM_OVER_100_MILES_ON_10_LITRES = 6.2137119


def vehicle(user, unit):
    car = Vehicle(user_id=user.id, name=f'{unit} car', distance_unit=unit)
    db.session.add(car)
    db.session.commit()
    return car


@pytest.fixture()
def destination(app, user):
    owner = User(username='destination', email='destination@example.invalid', is_active=True)
    owner.set_password('TestOnlyPassword123!')
    db.session.add(owner)
    db.session.commit()
    return owner


def pointed_at(text, vehicle_id):
    rows = list(csv.DictReader(io.StringIO(text)))
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=list(rows[0]))
    writer.writeheader()
    writer.writerows({**row, 'vehicle_id': vehicle_id} for row in rows)
    return output.getvalue()


def test_a_review_ends_when_the_vehicle_changes_unit(app, user):
    car = vehicle(user, 'miles')
    text = SERVICE_AT_100_DUE_AT_1000.format(vehicle=car.id)
    reviewed = import_entries_csv(user, 'service', text, preview=True)['preview']
    car.distance_unit = 'km'
    db.session.commit()

    with pytest.raises(ImportConflict):
        import_entries_csv(user, 'service', text, preview_token=reviewed['preview_token'])
    db.session.rollback()

    assert ServiceEntry.query.count() == 0
    fresh = import_entries_csv(user, 'service', text, preview=True)['preview']
    assert fresh['preview_token'] != reviewed['preview_token']
    assert import_entries_csv(user, 'service', text, preview_token=fresh['preview_token'])['created'] == 1


def test_another_spelling_of_the_same_unit_does_not_end_a_review(app, user):
    car = vehicle(user, 'miles')
    text = SERVICE_AT_100_DUE_AT_1000.format(vehicle=car.id)
    reviewed = import_entries_csv(user, 'service', text, preview=True)['preview']
    car.distance_unit = 'mi'
    db.session.commit()

    assert import_entries_csv(user, 'service', text, preview_token=reviewed['preview_token'])['created'] == 1


def two_fills_and_a_service_in_miles(user):
    car = vehicle(user, 'miles')
    for day, odometer in ((1, 100), (2, 200)):
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=car.id, date=date(2026, 1, day), odometer=odometer,
                                 liters=Decimal('10'), full_tank=True, amount=Decimal('15')))
    db.session.add(ServiceEntry(user_id=user.id, vehicle_id=car.id, date=date(2026, 1, 3), odometer=200,
                                next_due_mileage=500, amount=Decimal('40')))
    db.session.commit()
    return {kind: export_entries_csv(user, kind) for kind in ('fuel', 'service')}


@pytest.mark.parametrize('entry_type', sorted(TYPE_MODELS))
def test_every_export_states_the_unit_of_its_distances(app, user, entry_type):
    header = export_entries_csv(user, entry_type).splitlines()[0].split(',')

    assert header.count('distance_unit') == 1


def test_readings_exported_in_miles_are_not_read_as_km(app, user, destination):
    exported = two_fills_and_a_service_in_miles(user)
    car = vehicle(destination, 'km')

    results = {kind: import_entries_csv(destination, kind, pointed_at(text, car.id), preview=True)['preview']
               for kind, text in exported.items()}
    applied = {kind: import_entries_csv(destination, kind, pointed_at(text, car.id))
               for kind, text in exported.items()}

    assert {kind: (preview['new_records'], preview['error_count']) for kind, preview in results.items()} == {
        'fuel': (0, 2), 'service': (0, 1)}
    assert {issue['message_key'] for preview in results.values() for issue in preview['errors']} == {MISMATCH_KEY}
    assert all(result['created'] == 0 for result in applied.values())
    assert FuelEntry.query.filter_by(user_id=destination.id).count() == 0


@pytest.mark.parametrize('unit', ['miles', 'mi'])
def test_readings_exported_in_miles_keep_their_meaning_on_a_miles_vehicle(app, user, destination, unit):
    exported = two_fills_and_a_service_in_miles(user)
    car = vehicle(destination, unit)

    for kind, text in exported.items():
        result = import_entries_csv(destination, kind, pointed_at(text, car.id))
        assert (result['created'], result['error_count']) == (len(text.splitlines()) - 1, 0), result

    copied_fill = FuelEntry.query.filter_by(user_id=destination.id, odometer=200).one()
    service = ServiceEntry.query.filter_by(user_id=destination.id).one()
    assert copied_fill.fuel_efficiency == pytest.approx(LITRES_PER_100_KM_OVER_100_MILES_ON_10_LITRES)
    assert (service.odometer, service.next_due_mileage) == (200, 500)


def test_a_file_without_a_unit_is_read_in_the_vehicles_unit_and_the_review_says_so(app, user):
    car = vehicle(user, 'km')
    text = SERVICE_AT_100_DUE_AT_1000.format(vehicle=car.id)

    preview = import_entries_csv(user, 'service', text, preview=True)['preview']
    applied = import_entries_csv(user, 'service', text, preview_token=preview['preview_token'])

    assert preview['distance_units_assumed'] == ['km']
    assert applied['created'] == 1
    assert ServiceEntry.query.one().odometer == 100


def test_a_row_without_distances_goes_to_any_vehicle(app, user):
    car = vehicle(user, 'km')
    text = f'vehicle_id,date,amount,distance_unit\n{car.id},2026-01-03,40,miles\n'

    preview = import_entries_csv(user, 'service', text, preview=True)['preview']

    assert (preview['new_records'], preview['error_count']) == (1, 0)
    assert 'distance_units_assumed' not in preview


def test_an_unknown_unit_is_refused_for_its_row(app, user):
    car = vehicle(user, 'km')
    text = f'vehicle_id,date,amount,odometer,distance_unit\n{car.id},2026-01-03,40,100,leagues\n'

    preview = import_entries_csv(user, 'service', text, preview=True)['preview']

    assert (preview['new_records'], preview['error_count']) == (0, 1)
    assert preview['errors'][0]['field'] == 'distance_unit'
