"""Opt-in B02 PostgreSQL benchmark. Run with scripts/benchmark-api.sh."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import asdict, dataclass
from datetime import timedelta
from importlib.metadata import version
import json
from math import ceil
import os
from pathlib import Path
import platform
import re
from statistics import median
import sys
from threading import Barrier
from time import perf_counter_ns

import pytest
from sqlalchemy import event

from app import db
from tests.performance_garages import EXPIRY_DAYS, PROFILES, SEED, TODAY, performance_garage


WARMUPS = 4
SAMPLES = 100
CLIENTS = (1, 2)


@dataclass
class Counts:
    sql: int = 0
    rows: int | None = 0


@contextmanager
def sql_meter(engine):
    """Attribute DBAPI work to the calling GET, even during overlapping reads."""
    current = ContextVar('request_counts', default=None)

    def before(conn, cursor, statement, params, context, many):
        counts = current.get()
        if counts is not None:
            counts.sql += 1

    def after(conn, cursor, statement, params, context, many):
        counts = current.get()
        if counts is not None and cursor.description is not None and counts.rows is not None:
            # psycopg2 supplies returned rows for buffered SELECTs. SQLite's -1
            # means unknown. Never fetch or consume the application's result.
            counts.rows = None if cursor.rowcount < 0 else counts.rows + cursor.rowcount

    @contextmanager
    def measure():
        counts = Counts()
        token = current.set(counts)
        try:
            yield counts
        finally:
            current.reset(token)

    event.listen(engine, 'before_cursor_execute', before)
    event.listen(engine, 'after_cursor_execute', after)
    try:
        yield measure
    finally:
        event.remove(engine, 'after_cursor_execute', after)
        event.remove(engine, 'before_cursor_execute', before)


@dataclass(frozen=True)
class Read:
    name: str
    path: str
    vehicle: int | None = None


def scenarios(garage):
    """A case is a tuple of sequential stages. Reads in one stage run together."""
    vid = garage.vehicle_ids[0]
    base = f'/vehicles/{vid}'
    detail = Read('vehicle', base, vid)
    header = Read('vehicle_header', base + '?view=header', vid)
    stats = tuple(Read('stats', f'/vehicles/{i}/stats', i) for i in garage.vehicle_ids)
    timeline = Read('timeline50', base + '/timeline?page=1&type=all&per_page=50', vid)
    timeline10 = Read('timeline10', base + '/timeline?page=1&type=all&per_page=10', vid)
    preview = Read('recent_activity', base + '/recent-activity', vid)
    cars = Read('garage', '/vehicles')
    active = Read('active', '/insurance/active')
    expiry = Read('expiring', '/insurance/expiring?days=30')
    badges = Read('insurance_badges', '/insurance/badges')
    recent = Read('recent', '/vehicles/recent-transactions?limit=5')
    due = Read('due', '/due')
    fuel = Read('fuel', '/fuel?page=1')
    stations = Read('stations', '/fuel/stations')
    seasonal = Read('seasonal', '/checklists')
    recommendations = Read('checklist_recommendations', '/checklists/recommendations')

    if garage.profile.startswith('fuel_'):
        isolated = [Read('fuel', f'/fuel?vehicle_id={vid}&page=1', vid)]
    elif garage.profile == 'timeline':
        timeline200 = Read('timeline200', base + '/timeline?page=1&type=all&per_page=200', vid)
        isolated = [timeline, timeline10, timeline200, preview]
    elif garage.profile == 'policies':
        isolated = [active, expiry]
    elif garage.profile == 'ledger':
        isolated = [stats[0]]
    else:
        isolated = [detail, header, stats[0], timeline, timeline10, preview, cars, active, expiry,
                    recent, due, fuel, stations, seasonal, recommendations]
    cases = {r.name: ((r,),) for r in isolated}
    if garage.profile in ('small', 'large', 'policies'):
        cases['insurance_lists'] = ((active, expiry),)
        cases['insurance_badges'] = ((badges,),)
    if garage.profile in ('small', 'large'):
        cases.update({
            'vehicle_page': ((detail, stats[0], timeline),),  # Original B02 reference
            'vehicle_page_compact': ((detail, stats[0], preview),),
            'dashboard': ((cars, active, expiry, recent, due),),  # Original B02 reference
            'dashboard_compact': ((cars, badges, recent, due),),
            'fuel_page': ((cars, fuel, stations),),
            'recommendations': tuple((r,) for r in (cars, *stats, seasonal)),  # Original B02 reference
            'recommendations_compact': ((seasonal, recommendations),),
        })
    return cases


def valid_data(read, body, garage):
    """Reject fast error envelopes, empty substitutes and wrong page sizes."""
    if not isinstance(body, dict):
        return False
    spec = PROFILES[garage.profile]
    name = read.name
    if name == 'vehicle':
        return (body['id'] == read.vehicle and not body['archived']
                and body['distance_unit_locked'] is True and body['stats']['fuel_entries_count'] > 0)
    if name == 'vehicle_header':
        # B01's first vehicle has a generated revision, a fallback full name
        # and a non-zero odometer. Reject unfiltered detail responses too.
        return body['revision'] > 0 and body == {
            'id': read.vehicle, 'revision': body['revision'], 'name': 'Car 01', 'full_name': 'Car 01',
            'make': None, 'model': None, 'year': None, 'license_plate': None,
            'archived': False, 'archived_at': None, 'distance_unit': 'km',
            'task_options_version': 1, 'fuel_type': 'petrol', 'charging_writes_enabled': True,
            'current_mileage': 1000 + 100 * (spec.rows_per_vehicle - 1),
        }
    if name == 'stats':
        return (body['vehicle_id'] == read.vehicle and body['as_of'] == TODAY.isoformat()
                and body['converted'] and body['recorded_total'] > 0)
    if name in ('timeline10', 'timeline50', 'timeline200'):
        size = int(name.removeprefix('timeline'))
        return (len(body['entries']) == size and len(body['insurance']) == int(bool(spec.policies))
                and all(row['vehicle_id'] == read.vehicle for row in body['entries']))
    if name == 'recent_activity':
        # B01 inserts the first vehicle's history in chronological order, starting at ID 1.
        end = spec.rows_per_vehicle
        return (set(body) == {'entries'}
                and [row['id'] for row in body['entries']] == list(range(end, end - 10, -1))
                and all(set(row) == {'id', 'date', 'type', 'description', 'cost', 'currency'}
                        for row in body['entries']))
    if name == 'garage':
        return tuple(v['id'] for v in body['vehicles']) == garage.vehicle_ids
    if name in ('active', 'expiring'):
        n = spec.vehicles if name == 'active' else min(6, spec.vehicles)
        return tuple(p['vehicle_id'] for p in body['policies']) == garage.vehicle_ids[:n]
    if name == 'insurance_badges':
        # These three garages have one active policy per car in expiry order.
        return body == {'badges': [
            {'vehicle_id': vid, 'active': True,
             'expires_on': (TODAY + timedelta(days=days)).isoformat() if days <= 30 else None}
            for vid, days in zip(garage.vehicle_ids, EXPIRY_DAYS)
        ]}
    if name == 'recent':
        return len(body['transactions']) == 5
    if name == 'due':
        return len(body['items']) == body['count'] and body['count'] > 0
    if name in ('fuel', 'stations'):
        total = spec.vehicles * (spec.rows_per_vehicle if spec.fuel_only
                                 else ceil(spec.rows_per_vehicle / 6))
        if name == 'stations':
            # FIX-023: the one station is a group per recorded currency; together they hold every fill.
            groups = body['stations']
            currencies = [group['currency'] for group in groups]
            return sum(group['fills'] for group in groups) == total and len(set(currencies)) == len(groups)
        return (body['total'] == total and len(body['entries']) == min(20, total)
                and all(row['measurement_status'] and row['vehicle_id'] in garage.vehicle_ids
                        for row in body['entries']))
    if name == 'seasonal':
        return body['success'] and bool(body['checklists'])
    if name == 'checklist_recommendations':
        # B01's last three expenses share today's date. The first is a
        # scheduled service, ahead of its seven-day next-due pointer.
        vehicles = body['vehicles']
        return (body['as_of'] == TODAY.isoformat()
                and tuple(v['id'] for v in vehicles) == garage.vehicle_ids
                and all(v['name'] == f'Car {i + 1:02}'
                        and v['distance_unit'] == ('miles' if i % 2 else 'km')
                        and v['next_service'] == TODAY.isoformat()
                        and v['next_service_days'] == 0
                        and v['next_service_ref'].startswith('service:')
                        and v['next_service_title'] == f'Expense {spec.rows_per_vehicle - 2}'
                        and v['fuel_economy_unit'] == 'L/100km' and v['avg_consumption'] > 0
                        and v['tax_due_date'] is None
                        and v['insurance_expiry'] == (
                            (TODAY + timedelta(days=days)).isoformat() if days <= 60 else None)
                        for i, (v, days) in enumerate(zip(vehicles, EXPIRY_DAYS))))
    raise ValueError(f'Unknown benchmark read {name}')


def request_once(app, read, headers, measure):
    # Flask creates and tears down one app context (and scoped ORM session)
    # per GET. Do not push an outer app context around the workload.
    client = app.test_client(use_cookies=False)
    with measure() as counts:
        try:
            with client.get('/api' + read.path, headers=headers) as response:
                data = response.get_data()
                error = None
                if response.status_code != 200:
                    error = f'HTTP {response.status_code}'
                elif not response.is_json or response.content_encoding not in (None, 'identity'):
                    error = 'unexpected content'
        except Exception as exc:
            # Persist only the exception class, never a request, token or body.
            data, error = b'', type(exc).__name__
    return read, counts, data, error


@dataclass(frozen=True)
class Sample:
    ms: float
    sql: int
    rows: int | None
    size: int
    failures: tuple[str, ...]


def run_case(app, garage, headers, stages, measure, requests, start_gate):
    results = []
    start_gate.wait(timeout=30)
    start = perf_counter_ns()
    for stage in stages:
        if len(stage) == 1:
            results.append(request_once(app, stage[0], headers, measure))
        else:
            pending = [requests.submit(request_once, app, r, headers, measure) for r in stage]
            results.extend(f.result() for f in pending)
    elapsed = (perf_counter_ns() - start) / 1_000_000
    # Validate after timing. Count a failed constituent GET against its group.
    failures = []
    sql = rows = size = 0
    for read, counts, data, error in results:
        sql += counts.sql
        rows = None if rows is None or counts.rows is None else rows + counts.rows
        size += len(data)
        if not error:
            try:
                if not valid_data(read, json.loads(data), garage):
                    error = 'unexpected data'
            except (KeyError, IndexError, TypeError, ValueError):
                error = 'invalid response'
        if error:
            failures.append(f'{read.name} {error}')
    return Sample(elapsed, sql, rows, size, tuple(failures))


def summarize(samples):
    ok = [s for s in samples if not s.failures]
    times = sorted(s.ms for s in ok)
    return {
        'attempts': len(samples), 'failed': len(samples) - len(ok),
        'errors': dict(Counter(reason for s in samples for reason in s.failures)),
        'median_ms': round(median(times), 3) if times else None,
        'p95_ms': round(times[ceil(0.95 * len(times)) - 1], 3) if times else None,
        'median_sql': median(s.sql for s in ok) if ok else None,
        'median_rows': median(s.rows for s in ok) if ok and all(s.rows is not None for s in ok) else None,
        'median_bytes': median(s.size for s in ok) if ok else None,
    }


def benchmark(app, engine, garage, identities, cases, *, warmups=WARMUPS, samples=SAMPLES):
    """Yield a separate cold wave and warm distribution per case and load."""
    clients = len(identities)
    if samples < clients or samples % clients or warmups < 1:
        raise ValueError('Use whole concurrent waves and at least one warm-up')
    with (sql_meter(engine) as measure, ThreadPoolExecutor(clients) as users,
          ThreadPoolExecutor(clients * 5) as requests):
        for name, stages in cases.items():
            def wave():
                gate = Barrier(clients)
                futures = [users.submit(run_case, app, garage, h, stages, measure, requests, gate)
                           for h in identities]
                return [future.result() for future in futures]

            engine.dispose()
            engine.clear_compiled_cache()
            cold = wave()
            priming = [s for _ in range(warmups) for s in wave()]
            warm = [s for _ in range(samples // clients) for s in wave()]
            yield {
                'profile': garage.profile, 'case': name, 'clients': clients,
                'stages': [[r.path for r in stage] for stage in stages],
                'cold': summarize(cold), 'warmup': summarize(priming), 'warm': summarize(warm),
                'samples': [asdict(s) for s in warm],
            }


def environment(engine):
    pins = {}
    root = Path(__file__).resolve().parents[1]
    for filename in ('requirements.txt', 'requirements-dev.txt'):
        pins.update(re.findall(r'^([\w.-]+)==([\w.-]+)', (root / filename).read_text(), re.M))
    assert sys.version_info[:2] == (3, 12)
    assert engine.dialect.name == 'postgresql' and engine.dialect.server_version_info[0] == 16
    assert not [p for p, v in pins.items() if p != 'pip-audit' and version(p) != v]
    return {
        'python': platform.python_version(), 'os': platform.system(), 'kernel': platform.release(),
        'cpu': next((line.partition(':')[2].strip() for line in Path('/proc/cpuinfo').read_text().splitlines()
                     if line.startswith(('model name', 'Hardware', 'Processor'))), platform.machine()),
        'logical_cpus': len(os.sched_getaffinity(0)),
        'memory_kib': int(Path('/proc/meminfo').read_text().splitlines()[0].split()[1]),
        'postgres': '.'.join(map(str, engine.dialect.server_version_info)),
        'versions': {p: version(p) for p in ('SQLAlchemy', 'Flask', 'psycopg2-binary', 'pytest')},
        'date': TODAY.isoformat(), 'seed': SEED, 'warmup_waves': WARMUPS,
    }


@pytest.fixture(autouse=True)
def _isolate_redis(monkeypatch):
    # Use the test app's filesystem sessions and durable DB checks even on a
    # developer machine with a local Redis service.
    from app.routes import auth
    import redis

    def no_redis(*args, **kwargs):
        raise redis.ConnectionError('B02 uses no Redis')

    monkeypatch.setattr(redis, 'from_url', no_redis)
    monkeypatch.setattr(auth, 'redis_client', None)


# Explicit opt-in. Normal pytest discovery runs only the lightweight tests.
@pytest.mark.skipif(not os.environ.get('B02_RESULTS'), reason='Use scripts/benchmark-api.sh')
@pytest.mark.parametrize('performance_garage',
                         ['small', 'large', 'timeline', 'policies', 'ledger',
                          'fuel_frequent', 'fuel_distant'], indirect=True)
def test_record_baseline(app, auth_headers, performance_garage):
    garage = performance_garage
    folder = Path(os.environ['B02_RESULTS'])
    with app.app_context():
        engine = db.engine
        metadata = environment(engine)
        with engine.begin() as conn:
            conn.exec_driver_sql('ANALYZE')
    identities = [{**auth_headers(garage.owner_id), 'Accept-Encoding': 'identity'}
                  for _ in range(max(CLIENTS))]
    failed = []
    with (folder / f'{garage.profile}.jsonl').open('x') as output:
        for concurrency in CLIENTS:
            for report in benchmark(app, engine, garage, identities[:concurrency], scenarios(garage)):
                report['environment'] = metadata
                print(json.dumps(report), file=output, flush=True)
                print(garage.profile, concurrency, report['case'], report['warm'], flush=True)
                if any(report[p]['failed'] for p in ('cold', 'warmup', 'warm')):
                    failed.append((concurrency, report['case']))
                assert report['warm']['median_rows'] is not None
    assert not failed, failed
