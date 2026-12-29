"""Charging migrations preserve historical fuel and never assume electric distance."""
from datetime import date
from decimal import Decimal

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import inspect, select
from sqlalchemy.exc import IntegrityError

from app import db
from app.models import ChargingEntry, Entry, FuelEntry, Vehicle
from tests.test_backup_inspections import _migration


def test_charging_upgrade_keeps_unverified_fuel_and_guards_rollback(user):
    migration = _migration('f05b_charging')
    electric = _migration('f05g_electric_odometer')
    car = Vehicle(name='Before charging', user_id=user.id, distance_unit='miles', fuel_type='electric')
    db.session.add(car)
    db.session.flush()
    legacy = FuelEntry(user_id=user.id, vehicle_id=car.id, date=date(2025, 4, 30), currency='GBP',
                       amount=Decimal('4.99'), total_price=Decimal('5.00'), fuel_type='electric',
                       liters=Decimal('75.71'), price_per_liter=Decimal('0.066'), odometer=0)
    db.session.add(legacy)
    db.session.commit()
    uid, vid, old_id = user.id, car.id, legacy.id
    db.session.remove()
    table = ChargingEntry.__table__
    with db.engine.begin() as connection:
        if connection.dialect.name == 'sqlite':
            connection.exec_driver_sql('PRAGMA foreign_keys=ON')
        migration.op = electric.op = Operations(MigrationContext.configure(connection))
        migration.downgrade()
        assert not inspect(connection).has_table(table.name)
        migration.upgrade()
        electric.upgrade()
        schema = inspect(connection)
        columns = {col['name']: col for col in schema.get_columns(table.name)}
        assert columns.keys() == set(table.columns.keys())
        for col in table.columns:
            assert columns[col.name]['nullable'] == col.nullable
            assert str(columns[col.name]['type']) == str(col.type)
        fk, = schema.get_foreign_keys(table.name)
        assert (fk['constrained_columns'], fk['referred_table'], fk['referred_columns']) == (['id'], 'entries', ['id'])
        assert not connection.execute(select(table)).first()

        parent = connection.execute(Entry.__table__.insert().values(
            user_id=uid, vehicle_id=vid, date=date(2025, 5, 1), currency='GBP',
            type='charging', amount=0)).inserted_primary_key[0]
        with pytest.raises(RuntimeError, match='backup'):
            migration.downgrade()
        charge = dict(id=parent, location_type='public', energy_basis='metered', energy_kwh=Decimal('12.345'),
                      tariff_per_kwh=Decimal('0.234567'), billed_total=0, cost_basis='billed',
                      measurement_point='charger', charger_type='dc')
        for invalid in (
            dict(energy_kwh=0), dict(energy_basis='unknown'), dict(tariff_per_kwh=-1),
            dict(fixed_fee=-1), dict(billed_total=None), dict(cost_basis='calculated'),
            dict(energy_kwh=None, energy_basis='unknown', measurement_point='unknown', billed_total=None,
                 cost_basis='calculated'), dict(energy_basis='estimated'), dict(measurement_point='battery'),
            dict(location_type='station'), dict(charger_type='other'), dict(end_charge_percent=101),
            dict(session_order=0), dict(electric_odometer=-1),
        ):
            with pytest.raises(IntegrityError), connection.begin_nested():
                connection.execute(table.insert().values(**(charge | invalid)))
        connection.execute(table.insert().values(**charge))
        with pytest.raises(RuntimeError, match='backup'):
            migration.downgrade()

    stored = db.session.get(ChargingEntry, parent)
    assert stored.fixed_fee == stored.amount == stored.billed_total == 0
    assert stored.energy_kwh == Decimal('12.345') and stored.tariff_per_kwh == Decimal('0.234567')
    original = db.session.get(FuelEntry, old_id)
    assert original.fuel_type == 'electric' and original.odometer == 0
    assert original.liters == Decimal('75.71') and original.price_per_liter == Decimal('0.066')
    assert original.amount == Decimal('4.99') and original.total_price == Decimal('5.00')


def test_electric_upgrade_keeps_old_readings_unknown_and_protects_zero(user):
    migration = _migration('f05g_electric_odometer')
    assert migration.down_revision == 'f05d_electric_review'
    vehicle = Vehicle(name='Before electric readings', user_id=user.id, distance_unit='miles', fuel_type='plugin_hybrid')
    db.session.add(vehicle)
    db.session.flush()
    session = ChargingEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2025, 4, 30), currency='GBP',
                            amount=5, billed_total=5, cost_basis='billed', odometer=1234, location_type='unknown',
                            energy_basis='metered', energy_kwh=20, measurement_point='charger', end_charge_percent=80)
    db.session.add(session)
    db.session.commit()
    entry_id, revision = session.id, session.revision
    db.session.remove()
    table = ChargingEntry.__table__
    with db.engine.begin() as connection:
        if connection.dialect.name == 'sqlite':
            connection.exec_driver_sql('PRAGMA foreign_keys=ON')
        migration.op = Operations(MigrationContext.configure(connection))
        migration.downgrade()
        assert 'electric_odometer' not in {col['name'] for col in inspect(connection).get_columns(table.name)}
        migration.upgrade()
        assert connection.execute(select(table.c.electric_odometer)).one() == (None,)
        connection.execute(table.update().where(table.c.id == entry_id).values(electric_odometer=0))
        with pytest.raises(RuntimeError, match='backup'):
            migration.downgrade()
    stored = db.session.get(ChargingEntry, entry_id)
    assert stored.revision == revision and stored.odometer == 1234 and stored.electric_odometer == 0
    assert stored.energy_kwh == 20 and stored.end_charge_percent == 80 and stored.amount == 5
    assert stored.location_type == 'unknown' and stored.measurement_point == 'charger'
