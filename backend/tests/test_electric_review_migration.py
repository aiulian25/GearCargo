"""Upgrade a populated F05-B schema, preserving bills and protecting rollback."""
from datetime import date
from decimal import Decimal

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import inspect, select

from app import db
from app.models import ChargingEntry, ElectricReview, Entry, FuelEntry, Vehicle
from tests.test_backup_inspections import _migration


def test_review_upgrade_retains_existing_charges_and_pending_source(user):
    migration = _migration('f05d_electric_review')
    car = Vehicle(user_id=user.id, name='Mixed history', health_score=80)
    db.session.add(car)
    db.session.flush()
    common = dict(user_id=user.id, vehicle_id=car.id, date=date(2025, 4, 30), currency='GBP')
    old = FuelEntry(**common, amount=Decimal('4.99'), total_price=5, fuel_type='electric',
                    price_per_liter=Decimal('0.066'), liters=Decimal('75.71'), odometer=100,
                    fuel_efficiency=75.71, trip_distance=100)
    charge = ChargingEntry(**common, energy_kwh=20, energy_basis='metered', amount=2,
                           cost_basis='billed', billed_total=2, location_type='home')
    db.session.add_all([old, charge])
    db.session.commit()
    key, charge_id, revision = old.id, charge.id, old.revision
    db.session.remove()
    table = ElectricReview.__table__
    with db.engine.begin() as connection:
        if connection.dialect.name == 'sqlite':
            connection.exec_driver_sql('PRAGMA foreign_keys=ON')
        migration.op = Operations(MigrationContext.configure(connection))
        migration.downgrade()
        assert not inspect(connection).has_table('electric_reviews')
        migration.upgrade()
        assert {c['name'] for c in inspect(connection).get_columns('electric_reviews')} == set(table.columns.keys())
        assert not connection.execute(select(table)).first()
        assert connection.scalar(select(Entry.revision).where(Entry.id == key)) == revision + 1
        connection.execute(ChargingEntry.__table__.update().values(location_type='unknown'))
        with pytest.raises(RuntimeError, match='backup'):
            migration.downgrade()
        connection.execute(ChargingEntry.__table__.update().values(location_type='home'))
        connection.execute(table.insert().values(id=key, original={}, events=[{'action': 'undo'}]))
        with pytest.raises(RuntimeError, match='backup'):
            migration.downgrade()

    pending = db.session.get(FuelEntry, key)
    assert pending.fuel_efficiency is pending.trip_distance is None and pending.pending_electric
    assert pending.liters == Decimal('75.71') and pending.price_per_liter == Decimal('0.066')
    assert pending.total_price == 5 and pending.amount == Decimal('4.99')
    assert db.session.get(Vehicle, pending.vehicle_id).health_score is None
    active = db.session.get(ChargingEntry, charge_id)
    assert active.energy_kwh == 20 and active.amount == 2 and active.location_type == 'home'
