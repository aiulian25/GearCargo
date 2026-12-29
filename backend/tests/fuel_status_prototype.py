"""P04-C, test databases only. Keep the candidate out of application metadata.

A side table lets the experiment reuse real mutation paths without changing
entry revisions or portable backups. Its FK follows the fuel subtype when a
legacy electric purchase becomes a charge. No fallback masks missing rows.
"""
from unittest.mock import patch

import pytest
from sqlalchemy import Column, ForeignKey, Integer, MetaData, String, Table, event, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app import db
from app.models import FuelEntry, Vehicle
from app.services import fuel_efficiency as fuel


class StoredStatus:
    table = Table('p04c_status', MetaData(),
                  Column('id', Integer, ForeignKey(FuelEntry.__table__.c.id, ondelete='CASCADE'),
                         primary_key=True, autoincrement=False),
                  Column('status', String(32), nullable=False))

    def __init__(self):
        self.writes = []

    def read(self, user_id, entries):
        ids = {entry.id for entry in entries}
        if not ids:
            return {}
        t = self.table.c
        statement = (select(t.id, t.status).select_from(FuelEntry)
                     .join(Vehicle, Vehicle.id == FuelEntry.vehicle_id)
                     .join(self.table, t.id == FuelEntry.id)
                     .where(FuelEntry.user_id == user_id, Vehicle.user_id == user_id, t.id.in_(ids)))
        return dict(db.session.execute(statement).all())

    def _save(self, rows):
        insert = pg_insert if db.engine.dialect.name == 'postgresql' else sqlite_insert
        add = insert(self.table).values(rows)
        t = self.table.c
        changed = add.on_conflict_do_update(
            index_elements=[t.id], set_={'status': add.excluded.status},
            where=t.status != add.excluded.status,
        ).returning(t.id, t.status)
        self.writes.extend(db.session.execute(changed).all())

    def rebuild(self, vehicle_id, user_id, *, positions=None):
        """Instrument just the real recalc walk, once per affected window.

        This single-writer test harness deliberately leaves API reads and
        the full-history oracle unpatched. A backdated move can revisit a
        window, so store each window separately inside the same transaction.
        """
        targets = sorted(set(positions)) if positions is not None else None
        windows = iter(targets if targets is not None else [None])
        walk = fuel.measure_fills

        def capture(entries, unit):
            position = next(windows)
            pending = []
            for i, (entry, result) in enumerate(walk(entries, unit)):
                yield entry, result
                # The first earlier fill is only a seed. Its own status
                # depends on history outside this recalculation window.
                if i == 0 and position and (entry.date, entry.id) < position:
                    continue
                pending.append({'id': entry.id, 'status': result.status})
                if len(pending) == fuel.BATCH_SIZE:
                    self._save(pending)
                    pending = []
            if pending:
                self._save(pending)

        with patch.object(fuel, 'measure_fills', capture):
            return _recalculate(vehicle_id, user_id, positions=targets)

    def backfill(self):
        for vehicle_id, user_id in db.session.query(Vehicle.id, Vehicle.user_id).order_by(Vehicle.id):
            self.rebuild(vehicle_id, user_id)


_recalculate = fuel.recalculate_efficiencies


@pytest.fixture
def stored_status(app, monkeypatch):
    """Create and drop the experimental table only on the disposable test engine."""
    from app.routes import fuel as routes
    from app.services import electric_review

    assert app.testing
    store = StoredStatus()

    def enable_fk(connection, *_):
        connection.execute('PRAGMA foreign_keys=ON')

    with app.app_context():
        engine = db.engine
        if engine.dialect.name == 'sqlite':
            event.listen(engine, 'checkout', enable_fk)
        store.table.create(engine)
    try:
        with monkeypatch.context() as patcher:
            for module in (fuel, routes, electric_review):
                patcher.setattr(module, 'recalculate_efficiencies', store.rebuild)
            yield store
    finally:
        # A user fixture may still own a transaction that read the candidate.
        from flask import has_app_context
        if has_app_context():
            db.session.remove()
        with app.app_context():
            if engine.dialect.name == 'sqlite':
                event.remove(engine, 'checkout', enable_fk)
            store.table.drop(engine)
