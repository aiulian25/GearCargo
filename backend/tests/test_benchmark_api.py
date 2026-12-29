"""Short B02 instrumentation checks. The 100-sample runs are opt-in."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from sqlalchemy import event, text
from sqlalchemy.orm import Session

from app import db
from app.models import Entry
from tests.benchmark_api import (Read, Sample, _isolate_redis, benchmark, scenarios,
                                 sql_meter, summarize)
from tests.performance_garages import performance_garage


def test_counts_detect_per_entry_sql_and_exclude_setup(app, performance_garage):
    with app.app_context():
        engine = db.engine
        with sql_meter(engine) as measure:
            ids = db.session.scalars(db.select(Entry.id).limit(10)).all()
            assert len(ids) == 10
            with measure() as batch:
                assert len(db.session.scalars(db.select(Entry.title).filter(Entry.id.in_(ids))).all()) == 10
            with measure() as individual:
                for entry_id in ids:
                    assert db.session.scalar(db.select(Entry.title).filter_by(id=entry_id))
            assert (batch.sql, individual.sql) == (1, 10)
            assert batch.rows == individual.rows == (10 if engine.dialect.name == 'postgresql' else None)


def test_concurrent_meters_and_cleanup(app):
    with app.app_context():
        engine = db.engine
    gate = Barrier(2)
    with sql_meter(engine) as measure:
        def overlap(n):
            with engine.connect() as conn, measure() as counts:
                gate.wait(timeout=10)
                for _ in range(n):
                    conn.execute(text('SELECT 1')).all()
                gate.wait(timeout=10)
                return counts.sql

        with ThreadPoolExecutor(2) as pool:
            assert list(pool.map(overlap, [2, 5])) == [2, 5]
    with measure() as detached, engine.connect() as conn:
        conn.execute(text('SELECT 1'))
    assert detached.sql == 0


@pytest.mark.parametrize('preview, group', [
    ('timeline50', 'vehicle_page'),
    ('recent_activity', 'vehicle_page_compact'),
])
def test_group_totals_and_distinct_sessions(app, performance_garage, auth_headers, preview, group):
    garage = performance_garage
    cases = scenarios(garage)
    assert [len(stage) for stage in cases['dashboard']] == [5]
    assert [len(stage) for stage in cases['recommendations']] == [1, 1, 1]
    headers = [auth_headers(garage.owner_id) for _ in range(2)]
    with app.app_context():
        engine = db.engine
    sessions = set()

    def remember(session, transaction, connection):
        sessions.add(session)

    event.listen(Session, 'after_begin', remember)
    try:
        selection = {key: cases[key] for key in ('vehicle', 'stats', preview, group)}
        reports = list(benchmark(app, engine, garage, headers, selection, warmups=1, samples=2))
    finally:
        event.remove(Session, 'after_begin', remember)
    # 3 individual reads and a three-GET group, two clients, three waves.
    assert len(sessions) == 6 * 2 * 3
    for report in reports:
        assert [report[k]['attempts'] for k in ('cold', 'warmup', 'warm')] == [2, 2, 2]
        assert all(report[k]['failed'] == 0 for k in ('cold', 'warmup', 'warm'))
    for field in ('median_sql', 'median_bytes'):
        assert reports[-1]['warm'][field] == sum(r['warm'][field] for r in reports[:-1])


def test_smoke_all_routes_and_failure_reporting(app, performance_garage, auth_headers):
    garage = performance_garage
    with app.app_context():
        engine = db.engine
    cases = scenarios(garage)
    cases['missing'] = ((Read('vehicle', '/vehicles/999999', 999999),),)
    cases['wrong_shape'] = ((Read('garage', '/vehicles/1'),),)
    reports = list(benchmark(app, engine, garage, [auth_headers(garage.owner_id)], cases,
                             warmups=1, samples=1))
    assert len(reports) == len(cases)
    for report in reports[:-2]:
        for phase in ('cold', 'warmup', 'warm'):
            assert not report[phase]['errors'], report
            assert report[phase]['median_sql'] > 0
            assert report[phase]['median_bytes'] > 0
    by_case = {report['case']: report for report in reports}
    header = by_case['vehicle_header']
    assert header['stages'] == [[f'/vehicles/{garage.vehicle_ids[0]}?view=header']]
    for field in ('median_sql', 'median_bytes'):
        assert header['warm'][field] < by_case['vehicle']['warm'][field]
    compact = by_case['dashboard_compact']
    assert compact['stages'] == [[
        '/vehicles', '/insurance/badges', '/vehicles/recent-transactions?limit=5', '/due',
    ]]
    assert compact['warm']['median_bytes'] < by_case['dashboard']['warm']['median_bytes']
    grouped = by_case['recommendations_compact']
    assert grouped['stages'] == [['/checklists', '/checklists/recommendations']]
    for field in ('median_sql', 'median_bytes'):
        assert grouped['warm'][field] == sum(by_case[key]['warm'][field]
                                              for key in ('seasonal', 'checklist_recommendations'))
        assert grouped['warm'][field] < by_case['recommendations']['warm'][field]
    for report in reports[-2:]:
        assert report['warm']['failed'] == 1
        assert report['warm']['median_ms'] is None
    assert reports[-2]['warm']['errors'] == {'vehicle HTTP 404': 1}
    assert reports[-1]['warm']['errors'] == {'garage invalid response': 1}


def test_percentiles_and_failures():
    samples = [Sample(t, 3, 10, 50, ()) for t in range(100, 0, -1)]
    result = summarize(samples + [Sample(0, 0, 0, 0, ('HTTP 500',))])
    assert result['median_ms'] == 50.5
    assert result['p95_ms'] == 95
    assert result['attempts'] == 101 and result['failed'] == 1
    assert result['errors'] == {'HTTP 500': 1}
