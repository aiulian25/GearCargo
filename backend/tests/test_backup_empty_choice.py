"""A personal backup restores fill-ups whose fuel type was saved empty.

Releases before 1.8.0 saved an unset fuel type as an empty string. Restore checks a backup in exact mode, which
refused an empty choice, so such a backup could not be restored at all. It now reads as no fuel type.
"""
from copy import deepcopy
from datetime import date

from app import db
from app.models import FuelEntry, User, Vehicle
from app.services.backup_schema import export_user_data, import_records, prepare_backup

UNSET_CHOICE = ''


def test_a_backup_with_an_empty_fuel_type_restores_it_as_unset(user):
    car = Vehicle(user_id=user.id, name='Car', distance_unit='miles')
    db.session.add(car)
    db.session.flush()
    db.session.add(FuelEntry(user_id=user.id, vehicle_id=car.id, date=date(2026, 5, 1), odometer=1000, liters=40,
                             total_price=60, amount=60, currency='GBP', fuel_type=UNSET_CHOICE))
    db.session.commit()
    payload = export_user_data(user)
    target = User(username='destination', email='destination@example.invalid')
    target.set_password('FixturePassword123!')
    db.session.add(target)
    db.session.commit()

    import_records(target, prepare_backup(deepcopy(payload)), 'merge', {}, {})
    db.session.commit()

    assert FuelEntry.query.filter_by(user_id=target.id).one().fuel_type is None
