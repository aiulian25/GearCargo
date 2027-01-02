"""FIX-234: an amount exported without a currency is imported without a currency.

The export writes an unknown currency as an empty cell. The import left the field out, the model
filled in the owner's current currency, and 450 of unknown currency became 450 RON in the totals.
"""
import csv
import io
from datetime import date
from decimal import Decimal

import pytest

from sqlalchemy import null

from app import db
from app.models import (ConsumableEntry, Entry, FuelEntry, ParkingEntry, RepairEntry, ServiceEntry, TaxEntry, User,
                        Vehicle)
from app.services.csv_io import export_entries_csv, import_entries_csv
from app.services.expense_ledger import summarize_expenses

MODELS_BY_TYPE = {'fuel': FuelEntry, 'service': ServiceEntry, 'repair': RepairEntry, 'tax': TaxEntry,
                  'parking': ParkingEntry, 'consumable': ConsumableEntry}
DESTINATION_CURRENCY = 'RON'
UNKNOWN = 'UNKNOWN'
NEW_YEAR = date(2026, 1, 1)


@pytest.fixture()
def destination(app, user):
    """Another account whose own currency is not what the source recorded."""
    owner = User(username='destination', email='destination@example.invalid', is_active=True,
                 currency=DESTINATION_CURRENCY)
    owner.set_password('TestOnlyPassword123!')
    db.session.add(owner)
    db.session.flush()
    vehicle = Vehicle(user_id=owner.id, name='Destination car')
    db.session.add(vehicle)
    db.session.commit()
    return owner, vehicle


def source_car(user):
    vehicle = Vehicle(user_id=user.id, name='Source car')
    db.session.add(vehicle)
    db.session.commit()
    return vehicle


def exported_for(user, entry_type, vehicle_id):
    """The account's own CSV with only vehicle_id pointed at the destination's vehicle."""
    rows = list(csv.DictReader(io.StringIO(export_entries_csv(user, entry_type))))
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=list(rows[0]))
    writer.writeheader()
    writer.writerows({**row, 'vehicle_id': vehicle_id} for row in rows)
    return output.getvalue()


def totals(owner, vehicle):
    return summarize_expenses([vehicle.id], owner.currency, {}, start=NEW_YEAR, end=NEW_YEAR)


@pytest.mark.parametrize('entry_type', sorted(MODELS_BY_TYPE))
@pytest.mark.parametrize('amount', [Decimal('75'), Decimal('0'), Decimal('-20')], ids=['charge', 'zero', 'credit'])
def test_an_amount_without_a_currency_stays_without_one_and_replays_exactly(app, user, destination, entry_type, amount):
    owner, vehicle = destination
    car = source_car(user)
    db.session.add(MODELS_BY_TYPE[entry_type](user_id=user.id, vehicle_id=car.id, date=NEW_YEAR, amount=amount,
                                              currency=null()))
    db.session.commit()
    text = exported_for(user, entry_type, vehicle.id)

    first = import_entries_csv(owner, entry_type, text)
    replay = import_entries_csv(owner, entry_type, text)

    imported = Entry.query.filter_by(user_id=owner.id).one()
    assert (first['created'], replay['created'], replay['exact_repeats']) == (1, 0, 1)
    assert (imported.currency, imported.amount) == (None, amount)


def test_the_destination_ledger_reports_the_six_amounts_as_unknown_currency(app, user, destination):
    owner, vehicle = destination
    car = source_car(user)
    for model in MODELS_BY_TYPE.values():
        db.session.add(model(user_id=user.id, vehicle_id=car.id, date=NEW_YEAR, amount=Decimal('75'), currency=null()))
    db.session.commit()
    before = totals(user, car)

    for entry_type in MODELS_BY_TYPE:
        import_entries_csv(owner, entry_type, exported_for(user, entry_type, vehicle.id))
    after = totals(owner, vehicle)

    assert {entry.currency for entry in Entry.query.filter_by(user_id=owner.id)} == {None}
    assert after['recorded_total'] == before['recorded_total'] == 0
    assert after['unconverted'] == before['unconverted'] == {UNKNOWN: 450.0}


def test_a_recorded_currency_is_kept(app, user, destination):
    owner, vehicle = destination
    car = source_car(user)
    db.session.add(ServiceEntry(user_id=user.id, vehicle_id=car.id, date=NEW_YEAR, amount=Decimal('75'), currency='EUR'))
    db.session.commit()

    import_entries_csv(owner, 'service', exported_for(user, 'service', vehicle.id))

    assert Entry.query.filter_by(user_id=owner.id).one().currency == 'EUR'


def test_a_file_that_has_no_currency_column_takes_the_accounts_currency(app, destination):
    owner, vehicle = destination

    import_entries_csv(owner, 'service', f'vehicle_id,date,amount\n{vehicle.id},2026-01-01,75\n')

    assert Entry.query.filter_by(user_id=owner.id).one().currency == DESTINATION_CURRENCY
