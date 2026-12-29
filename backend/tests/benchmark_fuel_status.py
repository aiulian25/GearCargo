"""P04-C. Opt-in comparison on B01 garages. Run scripts/benchmark-api.sh --fuel-status."""
import json
import os
from pathlib import Path
from statistics import median
from time import perf_counter_ns
from unittest.mock import patch

import pytest
from sqlalchemy import event

from app import db
from app.models import FuelEntry
from app.routes import fuel
from app.services import expense_views
from app.services.fuel_efficiency import measurement_statuses, recalculate_efficiencies
from tests.benchmark_api import _isolate_redis, benchmark, environment, scenarios, sql_meter
from tests.fuel_status_prototype import stored_status
from tests.fuel_status_reference import assert_statuses, full_statuses
from tests.performance_garages import performance_garage


def _elapsed(start):
    return round((perf_counter_ns() - start) / 1_000_000, 3)


def _responses(client, garage, headers, expected):
    vid, = garage.vehicle_ids
    ids = list(expected)
    result = {}
    for name, path, field, keys in [
        ('first', f'/api/fuel?vehicle_id={vid}&page=1', 'entries', ids[-20:]),
        ('middle', f'/api/fuel?vehicle_id={vid}&page=251', 'entries', ids[4980:5000]),
        ('single', f'/api/fuel/{ids[-1]}', None, ids[-1:]),
        ('expenses', f'/api/vehicles/{vid}/expense-records?category=fuel&year=2026&page=3', 'records', ids[-60:-40]),
    ]:
        response = client.get(path, headers=headers)
        assert response.status_code == 200
        body = response.json
        assert_statuses(body[field] if field else [body], expected, keys)
        result[name] = body
    return result


def _plan(engine, client, path, headers):
    """Capture actual driver rows and replay only the status SELECT outside timing."""
    queries = []

    def capture(conn, cursor, statement, params, ctx, many):
        if 'WITH bounds' in statement or 'p04c_status' in statement:
            queries.append((statement, params, cursor.rowcount))

    event.listen(engine, 'after_cursor_execute', capture)
    try:
        assert client.get(path, headers=headers).status_code == 200
    finally:
        event.remove(engine, 'after_cursor_execute', capture)
    (sql, params, rows), = queries
    with engine.connect() as conn:
        plan = conn.exec_driver_sql('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, params).scalar_one()[0]
    assert rows == plan['Plan']['Actual Rows']
    return {'status_rows': rows, 'plan': plan}


def _timed_writes(app, garage, store, headers, expected):
    """Alternate matched edit pairs. Restore the same source state before switching writers."""
    vid, = garage.vehicle_ids
    owner = garage.owner_id
    key = next(reversed(expected))
    with app.app_context():
        engine = db.engine
        original = db.session.get(FuelEntry, key).odometer
    client = app.test_client(use_cookies=False)
    observations = {'window': [], 'stored': []}
    with sql_meter(engine) as measure:
        for repeat in range(6):
            modes = ('window', 'stored') if repeat % 2 == 0 else ('stored', 'window')
            for mode in modes:
                # The production recalculator never writes the side table.
                writer = store.rebuild if mode == 'stored' else recalculate_efficiencies
                with patch.object(fuel, 'recalculate_efficiencies', writer):
                    for odometer, status in [(0, 'odometer_regression'), (original, 'measured')]:
                        prior = len(store.writes)
                        with measure() as counts:
                            start = perf_counter_ns()
                            response = client.put(f'/api/fuel/{key}', headers=headers, json={'odometer': odometer})
                            elapsed = _elapsed(start)
                        assert response.status_code == 200
                        assert response.json['entry']['measurement_status'] == status
                        changes = store.writes[prior:]
                        assert changes == ([(key, status)] if mode == 'stored' else [])
                        with app.app_context():
                            oracle = full_statuses(owner, vid)
                            assert oracle == {**expected, key: status}
                            if mode == 'stored':
                                ids = db.session.query(FuelEntry.id).filter_by(vehicle_id=vid).all()
                                assert store.read(owner, ids) == oracle
                        if repeat:
                            observations[mode].append({'ms': elapsed, 'sql': counts.sql, 'changes': len(changes)})
    return observations


@pytest.mark.skipif(not os.environ.get('P04C_RESULTS'), reason='Use scripts/benchmark-api.sh --fuel-status')
@pytest.mark.parametrize('performance_garage', ['fuel_frequent', 'fuel_distant'], indirect=True)
def test_status_costs(app, client, auth_headers, performance_garage, stored_status):
    garage = performance_garage
    vid, = garage.vehicle_ids
    owner = garage.owner_id
    out = Path(os.environ['P04C_RESULTS']) / garage.profile
    out.mkdir()
    headers = [{**auth_headers(owner), 'Accept-Encoding': 'identity'} for _ in range(2)]
    with app.app_context():
        engine = db.engine
        meta = environment(engine)
        expected = full_statuses(owner, vid)
        assert len(expected) == 10_000
        db.session.remove()
        with sql_meter(engine) as measure, measure() as counts:
            start = perf_counter_ns()
            stored_status.backfill()
            db.session.commit()
            meta.update(backfill_ms=_elapsed(start), backfill_sql=counts.sql)
        assert dict(stored_status.writes) == expected
        with engine.begin() as conn:
            conn.exec_driver_sql('ANALYZE')
            meta['table_bytes'], meta['index_bytes'], meta['total_bytes'] = conn.exec_driver_sql(
                "SELECT pg_table_size('p04c_status'), pg_indexes_size('p04c_status'), "
                "pg_total_relation_size('p04c_status')").one()
        assert meta['total_bytes'] == meta['table_bytes'] + meta['index_bytes']

    baseline = _responses(client, garage, headers[0], expected)
    cases = scenarios(garage)
    path = '/api' + cases['fuel'][0][0].path
    for clients, modes in [(1, ['window', 'stored']), (2, ['stored', 'window'])]:
        for mode in modes:
            reader = stored_status.read if mode == 'stored' else measurement_statuses
            with (patch.object(fuel, 'measurement_statuses', reader),
                  patch.object(expense_views, 'measurement_statuses', reader)):
                assert _responses(client, garage, headers[0], expected) == baseline
                result, = benchmark(app, engine, garage, headers[:clients], cases)
                assert not any(result[phase]['failed'] for phase in ('cold', 'warmup', 'warm')), result['warm']
                result.update(_plan(engine, client, path, headers[0]))
                assert result['status_rows'] == (20 if mode == 'stored' else
                                                  21 if garage.profile == 'fuel_frequent' else 10_000)
                (out / f'{mode}-{clients}.json').write_text(json.dumps(result, indent=2))
                print('P04C', garage.profile, mode, clients, result['warm'], flush=True)

    meta['edits'] = _timed_writes(app, garage, stored_status, headers[0], expected)
    with app.app_context():
        for mode, writer in [('window', recalculate_efficiencies), ('stored', stored_status.rebuild)]:
            name = mode + '_rebuild'
            prior = len(stored_status.writes)
            with sql_meter(engine) as measure, measure() as counts:
                start = perf_counter_ns()
                writer(vid, owner)
                db.session.commit()
                meta[name] = {'ms': _elapsed(start), 'sql': counts.sql}
            assert len(stored_status.writes) == prior
            ids = db.session.query(FuelEntry.id).filter_by(vehicle_id=vid).all()
            assert stored_status.read(owner, ids) == full_statuses(owner, vid) == expected
            db.session.remove()
    (out / 'costs.json').write_text(json.dumps(meta, indent=2))
    for mode, edits in meta['edits'].items():
        print('P04C', garage.profile, mode, 'edit ms', median(e['ms'] for e in edits),
              'rebuild', meta[mode + '_rebuild'], 'bytes', meta['total_bytes'], flush=True)
