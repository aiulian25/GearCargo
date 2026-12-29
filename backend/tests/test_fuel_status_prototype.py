"""P04-C. A stored status must agree with the full walk after every transaction."""
import pytest

from app import db
from app.models import FuelEntry
from app.services import fuel_efficiency
from tests.fuel_status_prototype import stored_status
from tests.fuel_status_reference import full_statuses
from tests.test_electric_review import CHARGE, FUEL, UNDO, decide, garage, purchase
from tests.test_fuel_measurement_status import HISTORY_START, add_fills, km_vehicle, post_fill


def _parity(store, owner, *vehicles):
    db.session.expire_all()
    expected = full_statuses(owner, *vehicles)
    entries = FuelEntry.query.filter(FuelEntry.user_id == owner, FuelEntry.vehicle_id.in_(vehicles)).all()
    # These fixtures include all fills. A join to FuelEntry alone would hide
    # orphaned rows after a delete or conversion to a charge.
    assert set(db.session.scalars(db.select(store.table.c.id))) == set(expected)
    assert store.read(owner, entries) == expected
    assert fuel_efficiency.measurement_statuses(owner, entries) == expected
    return expected


def test_backdated_move_changes_both_windows_then_delete(client, user, auth_headers, stored_status, monkeypatch):
    vehicle = km_vehicle(user)
    rows = add_fills(user, vehicle, [(100 * i, 10, True) for i in range(6)])
    ids = [row.id for row in rows]
    owner, vid = user.id, vehicle.id
    stored_status.backfill()
    db.session.commit()
    headers = auth_headers(owner)
    before = _parity(stored_status, owner, vid)

    # Same-day ID order puts this fill after the 400 reading.
    new = post_fill(client, headers, vehicle, 4, 900)['entry']
    url = f"/api/fuel/{new['id']}"
    added = _parity(stored_status, owner, vid)
    assert added[new['id']] == new['measurement_status'] == 'measured'
    assert added[ids[5]] == 'odometer_regression'

    def interrupt_save():
        db.session.flush()
        changed = stored_status.read(owner, rows)
        assert changed[ids[5]] == 'measured' and changed[ids[1]] == 'odometer_regression'
        raise RuntimeError('interrupted move')

    move = {'date': HISTORY_START.isoformat()}
    with monkeypatch.context() as patch, pytest.raises(RuntimeError, match='interrupted move'):
        patch.setattr('app.routes.fuel.commit_mutation', interrupt_save)
        client.put(url, headers=headers, json=move)
    assert _parity(stored_status, owner, vid) == added
    start = len(stored_status.writes)
    response = client.put(url, headers=headers, json=move)
    assert response.status_code == 200, response.json
    moved = _parity(stored_status, owner, vid)
    assert moved[ids[5]] == 'measured' and moved[ids[1]] == 'odometer_regression'
    assert dict(stored_status.writes[start:]) == {ids[1]: 'odometer_regression', ids[5]: 'measured'}

    assert client.delete(url, headers=headers).status_code == 200
    assert _parity(stored_status, owner, vid) == before


def test_backfill_handles_unknown_units_and_resets(user, stored_status):
    car, old = km_vehicle(user), km_vehicle(user, 'Legacy')
    old.distance_unit = 'unknown'
    add_fills(user, car, [(0, 0, True), (1, 1, False), (None, 1, True), (3, 2, True),
                         (2, 1, True), (4, None, False), (5, 0, True), (-1, 1, True), (6, 1, True)])
    add_fills(user, old, [(10, 1, True), (20, 1, True)])
    stored_status.backfill()
    db.session.commit()
    assert list(_parity(stored_status, user.id, car.id, old.id).values()) == [
        'first_full_fill', 'partial', 'odometer_missing', 'measured', 'odometer_regression',
        'volume_invalid', 'first_full_fill', 'odometer_invalid', 'first_full_fill',
        'first_full_fill', 'distance_unit_unknown',
    ]


def test_reader_scopes_requested_ids_to_the_owner(user, stored_status):
    from tests.test_backup_full_roundtrip import make_target

    other = make_target()
    mine = add_fills(user, km_vehicle(user), [(50, 5, True), (75, 5, False), (100, 5, True)])
    theirs, = add_fills(other, km_vehicle(other), [(20, 2, True)])
    stored_status.backfill()
    db.session.commit()
    assert stored_status.read(user.id, []) == {}
    requested = [theirs, mine[2], mine[0]]
    for owner in (user, other):
        assert stored_status.read(owner.id, requested) == fuel_efficiency.measurement_statuses(owner.id, requested)
    assert stored_status.read(user.id, requested) == {mine[0].id: 'first_full_fill', mine[2].id: 'measured'}


def test_splitting_then_merging_a_chain_preserves_distances(client, user, auth_headers, stored_status):
    car = km_vehicle(user)
    first, middle, last = add_fills(user, car, [(100, 5, True), (150, 2, False), (200, 3, True)])
    owner, vid = user.id, car.id
    stored_status.backfill()
    db.session.commit()
    before = _parity(stored_status, owner, vid)
    assert (last.trip_distance, last.fuel_efficiency) == (100, 5)
    headers = auth_headers(owner)
    for full in (True, False):
        response = client.put(f'/api/fuel/{middle.id}', headers=headers, json={'full_tank': full})
        assert response.status_code == 200
        expected = _parity(stored_status, owner, vid)
        assert expected == ({**before, middle.id: 'measured'} if full else before)
        assert (middle.trip_distance, middle.fuel_efficiency) == ((50, 4) if full else (None, None))
        assert (last.trip_distance, last.fuel_efficiency) == ((50, 6) if full else (100, 5))
    assert client.delete(f'/api/fuel/{first.id}', headers=headers).status_code == 200
    assert _parity(stored_status, owner, vid) == {middle.id: 'partial', last.id: 'first_full_fill'}
    assert last.trip_distance is last.fuel_efficiency is None


def test_reclassification_and_undo_reuse_original_id(client, user, garage, stored_status):
    purchase(user, garage, fuel_type='diesel', odometer=1000)
    key = purchase(user, garage)
    closing = purchase(user, garage, fuel_type='diesel', odometer=1100)
    stored_status.backfill()
    db.session.commit()
    before = _parity(stored_status, user.id, garage[1])
    assert before[key] == 'pending_electric' and before[closing] == 'first_full_fill'
    for decision in (CHARGE, FUEL):
        decide(client, garage, key, decision)
        after = _parity(stored_status, user.id, garage[1])
        assert after[closing] == 'measured'
        if decision == CHARGE:
            assert key not in after
        else:
            assert after[key] == 'partial'
        decide(client, garage, key, UNDO)
        assert _parity(stored_status, user.id, garage[1]) == before


def test_interruption_after_flushed_batch_rolls_back_source_and_status(user, stored_status, monkeypatch):
    car = km_vehicle(user)
    size = fuel_efficiency.BATCH_SIZE
    rows = add_fills(user, car, [(i, 1, True) for i in range(size + 2)])
    owner, vid = user.id, car.id
    stored_status.backfill()
    db.session.commit()
    before = _parity(stored_status, owner, vid)
    assert before[rows[1].id] == 'measured'
    original = fuel_efficiency._batched_entries

    def interrupted(query):
        for count, row in enumerate(original(query)):
            if count == size:
                raise RuntimeError('interrupted rebuild')
            yield row

    with monkeypatch.context() as patch:
        patch.setattr(fuel_efficiency, '_batched_entries', interrupted)
        for row in rows:
            row.full_tank = False
        with pytest.raises(RuntimeError, match='interrupted rebuild'):
            stored_status.rebuild(vid, owner)
        # The first page really changed, but only inside this transaction.
        partial = stored_status.read(owner, rows)
        assert partial[rows[1].id] == 'partial' and partial[rows[-1].id] == 'measured'
        db.session.rollback()
    assert _parity(stored_status, owner, vid) == before
    assert rows[1].full_tank and rows[1].trip_distance == 1
    for row in rows:
        row.full_tank = False
    stored_status.rebuild(vid, owner)
    db.session.commit()
    assert set(_parity(stored_status, owner, vid).values()) == {'partial'}


def test_status_only_gap_needs_explicit_repair(app, user, stored_status, tmp_path):
    """A writer unaware of the prototype can leave metrics correct but status absent."""
    from app.services.unit_rebuild import create_rebuild_app

    car = km_vehicle(user)
    owner, vid = user.id, car.id
    first, = add_fills(user, car, [(100, 10, True)])
    stored_status.backfill()
    db.session.commit()
    # Simulate an older writer during an upgrade. This partial has no
    # derived distance or efficiency, so a metric repair sees no mismatch.
    partial, = add_fills(user, car, [(150, 3, False)])
    db.session.commit()
    records = [first, partial]
    expected = {first.id: 'first_full_fill', partial.id: 'partial'}
    assert fuel_efficiency.measurement_statuses(owner, records) == expected
    assert stored_status.read(owner, records) == {first.id: 'first_full_fill'}
    db.session.rollback()

    cli = create_rebuild_app(app.config['SQLALCHEMY_DATABASE_URI']).test_cli_runner()
    preview = tmp_path / 'preview.json'
    assert cli.invoke(args=['rebuild-unit-metrics', '--output', str(preview)]).exit_code == 0
    result = cli.invoke(args=['rebuild-unit-metrics', '--apply', '--preview', str(preview),
                              '--output', str(tmp_path / 'applied.json')])
    assert result.exit_code == 0, result.output
    assert stored_status.read(owner, records) == {first.id: 'first_full_fill'}
    stored_status.rebuild(vid, owner)
    db.session.commit()
    assert _parity(stored_status, owner, vid) == expected
