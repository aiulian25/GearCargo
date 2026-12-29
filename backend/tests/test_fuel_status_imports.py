"""P04-C. Imports rebuild derived status in the same transaction as the source."""
from io import BytesIO

import pytest

from app import db
from app.models import FuelEntry
from app.routes.backup import create_backup_zip, restore_from_zip
from app.services import restore_transaction
from app.services.csv_io import export_entries_csv, import_entries_csv
from app.services.fuel_efficiency import measurement_statuses
from tests.fuel_status_prototype import stored_status
from tests.fuel_status_reference import full_statuses
from tests.test_backup_full_roundtrip import make_target
from tests.test_fuel_measurement_status import add_fills, km_vehicle


def _check(store, owner):
    db.session.expire_all()
    rows = (FuelEntry.query.filter_by(user_id=owner.id)
            .order_by(FuelEntry.vehicle_id, FuelEntry.date, FuelEntry.id).all())
    expected = full_statuses(owner.id, *{row.vehicle_id for row in rows})
    assert store.read(owner.id, rows) == measurement_statuses(owner.id, rows) == expected
    # A join to surviving fuel rows alone could hide orphaned statuses after rollback.
    assert set(db.session.scalars(db.select(store.table.c.id))) == set(db.session.scalars(db.select(FuelEntry.id)))
    return {row.id: expected[row.id] for row in rows}


def test_csv_backfill_changes_existing_anchor_and_replays_cleanly(user, stored_status, monkeypatch):
    car = km_vehicle(user)
    first, last = add_fills(user, car, [(500, 10, True), (700, 8, True)])
    stored_status.backfill()
    db.session.commit()
    before = _check(stored_status, user)
    assert before == {first.id: 'first_full_fill', last.id: 'measured'}

    # Same-day ID order, an earlier anchor and an intervening partial fill.
    csv = ('vehicle_id,date,odometer,liters,full_tank\n'
           f'{car.id},2023-12-31,200,10,true\n'
           f'{car.id},2024-01-01,510,4,false\n'
           f'{car.id},2024-01-01,750,8,true\n')
    assert import_entries_csv(user, 'fuel', csv, preview=True)['preview']['new_records'] == 3
    assert _check(stored_status, user) == before

    def interrupt():
        db.session.flush()
        assert _check(stored_status, user)[last.id] == 'odometer_regression'
        raise OSError('Interrupted CSV import')

    with monkeypatch.context() as patch:
        patch.setattr(db.session, 'commit', interrupt)
        with pytest.raises(OSError, match='Interrupted CSV import'):
            import_entries_csv(user, 'fuel', csv)
    db.session.rollback()
    assert _check(stored_status, user) == before
    assert import_entries_csv(user, 'fuel', csv)['created'] == 3
    after = _check(stored_status, user)
    assert list(after.values()) == ['first_full_fill', 'measured', 'partial', 'measured', 'odometer_regression']
    assert after[first.id] == 'measured' and after[last.id] == 'odometer_regression'
    n = len(stored_status.writes)
    for source, count in [(csv, 3), (export_entries_csv(user, 'fuel'), 5)]:
        assert import_entries_csv(user, 'fuel', source)['skipped'] == count
        assert _check(stored_status, user) == after
    assert len(stored_status.writes) == n


@pytest.mark.parametrize('mode', ['merge', 'replace'])
def test_zip_statuses_rollback_retry_and_replay(app, user, stored_status, monkeypatch, mode):
    car = km_vehicle(user)
    fills = add_fills(user, car, [(0, 5, True), (50, 2, False), (100, 5, True), (300, 6, True)])
    fills[1].fuel_type = 'electric'
    target = make_target()
    add_fills(target, km_vehicle(target, 'Existing'), [(100, 5, True)])
    stored_status.backfill()
    db.session.commit()
    original = _check(stored_status, user)
    assert list(original.values()) == ['first_full_fill', 'pending_electric', 'first_full_fill', 'measured']
    prior = _check(stored_status, target)
    archive, payload = create_backup_zip(user)
    assert all('measurement_status' not in row for row in payload['vehicles'][0]['fuel_entries'])

    def restore():
        with app.test_request_context():
            return restore_from_zip(target, BytesIO(archive.getvalue()), mode)

    staged = {}

    def interrupt(name, journal):
        if name == 'before_commit':
            staged.update(_check(stored_status, target))
            raise OSError('Interrupted during personal restore')

    with monkeypatch.context() as patch:
        patch.setattr(restore_transaction, 'checkpoint', interrupt)
        response, code = restore()
    assert code == 500 and response.json['recovery']['state'] == 'rolled_back'
    assert len(staged) == len(prior) + len(original)
    assert _check(stored_status, target) == prior
    assert restore().json['imported']['fuel_entries'] == len(original)
    after = _check(stored_status, target)
    assert list(after.values()) == list(prior.values()) + list(original.values())
    n = len(stored_status.writes)
    assert restore().json['imported']['new_records'] == 0
    assert _check(stored_status, target) == after
    assert _check(stored_status, user) == original
    assert len(stored_status.writes) == n
