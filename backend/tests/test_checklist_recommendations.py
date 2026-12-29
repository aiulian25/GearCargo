"""P02-B. Garage signals for the checklist must survive the dashboard feed cap."""
from datetime import date, timedelta

import pytest
from sqlalchemy import event

from app import db
from app.models import (DueDismissal, FuelEntry, InsurancePolicy, Reminder,
                        ServiceEntry, TaxEntry, User, Vehicle)
from app.routes import checklists, vehicles
from app.services import due
from tests.benchmark_api import sql_meter


URL = '/api/checklists/recommendations'
TODAY = date(2026, 12, 15)


@pytest.fixture(autouse=True)
def fixed_inputs(monkeypatch):
    for module in (checklists, vehicles, due):
        monkeypatch.setattr(module, 'utc_today', lambda: TODAY)
    monkeypatch.setattr(vehicles, 'get_rates_cached', lambda app: {'GBP': 0.8})


def _day(offset):
    return TODAY + timedelta(days=offset)


def _car(owner, name, **kwargs):
    car = Vehicle(user_id=owner.id, name=name, **kwargs)
    db.session.add(car)
    db.session.flush()
    return car.id


def _policy(owner, vid, days, status='active'):
    return InsurancePolicy(user_id=owner.id, vehicle_id=vid, provider='Insurer', premium=42,
                           start_date=_day(-30), end_date=_day(days), status=status)


def _read(client, headers):
    response = client.get(URL, headers=headers)
    assert response.status_code == 200
    assert set(response.json) == {'vehicles', 'as_of'}
    assert response.json['as_of'] == TODAY.isoformat()
    return response.json['vehicles']


def test_empty_and_scoped_garage(client, user, auth_headers):
    assert client.get(URL).status_code == 401
    headers = auth_headers(user.id)
    assert _read(client, headers) == []

    other = User(username='other', email='other@example.invalid', password_hash='unused', is_active=True)
    db.session.add(other)
    db.session.flush()
    _car(other, 'Foreign')
    _car(user, 'Archived', archived=True)
    vid = _car(user, 'Own')
    # Even inconsistent legacy rows must belong to both the owner and the car.
    foreign = dict(user_id=other.id, vehicle_id=vid)
    db.session.add_all([
        Reminder(**foreign, title='Other', due_date=TODAY),
        ServiceEntry(**foreign, date=TODAY, next_due_date=_day(1)),
        FuelEntry(**foreign, date=TODAY, trip_distance=50, fuel_efficiency=20),
        TaxEntry(**foreign, date=TODAY, status='pending', due_date=_day(1)),
        _policy(other, vid, 1),
    ])
    db.session.commit()
    assert _read(client, headers) == [{
        'id': vid, 'name': 'Own', 'distance_unit': 'km', 'fuel_economy_unit': 'L/100km',
        'avg_consumption': None, 'next_service': None, 'next_service_days': None,
        'next_service_title': None, 'next_service_ref': None, 'tax_due_date': None, 'insurance_expiry': None,
    }]


def test_service_priority_and_weighted_consumption_match_stats(client, user, auth_headers):
    headers = auth_headers(user.id)
    vid = _car(user, 'Miles', distance_unit='miles')
    car = dict(user_id=user.id, vehicle_id=vid)
    first = Reminder(**car, title='Keep_underscores', due_date=TODAY)
    second = Reminder(**car, title='Second', due_date=TODAY)
    scheduled = ServiceEntry(**car, date=TODAY, service_type='oil_change')
    pointer = ServiceEntry(**car, date=_day(-3), title='Brake_service', next_due_date=TODAY)
    untitled = ServiceEntry(**car, date=_day(-8), next_due_date=_day(90))
    db.session.add_all([
        first, second, scheduled, pointer,
        Reminder(**car, title='Past', due_date=_day(-1)),
        Reminder(**car, title='Done', due_date=_day(1), completed=True),
        Reminder(**car, title='Dismissed', due_date=_day(2), dismissed=True),
        untitled,
        FuelEntry(**car, date=TODAY, trip_distance=100, fuel_efficiency=8),
        FuelEntry(**car, date=TODAY, trip_distance=300, fuel_efficiency=16),
        FuelEntry(**car, date=TODAY, trip_distance=999, fuel_efficiency=None),
        FuelEntry(**car, date=TODAY, trip_distance=0, fuel_efficiency=80),
    ])
    db.session.flush()

    def check(days, title, source):
        db.session.commit()
        row, = _read(client, headers)
        stats = client.get(f'/api/vehicles/{vid}/stats', headers=headers).json
        assert 'next_service_ref' not in stats
        assert row['next_service_ref'] == source
        expected = dict(next_service=_day(days).isoformat(), next_service_days=days,
                        next_service_title=title, distance_unit='miles',
                        fuel_economy_unit='L/100km', avg_consumption=pytest.approx(14))
        for key, value in expected.items():
            assert row[key] == value
            assert stats[key] == value

    check(0, 'Keep_underscores', f'reminder:{first.id}')
    first.completed = second.dismissed = True
    check(0, 'oil change', f'service:{scheduled.id}')
    scheduled.date = _day(-1)
    check(0, 'Brake service', f'next_due:{pointer.id}')
    # Only expiries use the 60-day window. A pointer without a label remains valid.
    pointer.next_due_date = _day(-1)
    scheduled.date = _day(100)
    check(90, None, f'next_due:{untitled.id}')


def test_expiries_exclude_today_and_include_day_sixty(client, user, auth_headers):
    cars = {days: _car(user, f'Car {days}') for days in (-1, 0, 1, 60, 61)}
    for days, vid in cars.items():
        db.session.add_all([
            TaxEntry(user_id=user.id, vehicle_id=vid, date=TODAY, status='pending', due_date=_day(days)),
            _policy(user, vid, days),
        ])
    db.session.commit()
    rows = {row['id']: row for row in _read(client, auth_headers(user.id))}
    for days, vid in cars.items():
        expected = _day(days).isoformat() if days in (1, 60) else None
        assert rows[vid]['tax_due_date'] == rows[vid]['insurance_expiry'] == expected


def test_nearest_actionable_occurrences_after_dismissal(client, user, auth_headers):
    vid = _car(user, 'Renewals')
    car = dict(user_id=user.id, vehicle_id=vid, date=TODAY)
    recurring = TaxEntry(**car, due_date=_day(1), recurring=True, status='paid', next_due_date=_day(10))
    policy = _policy(user, vid, 8)
    db.session.add_all([
        recurring, policy, _policy(user, vid, 1, 'cancelled'), _policy(user, vid, 30),
        TaxEntry(**car, status='paid', due_date=_day(2)),
        TaxEntry(**car, status='cancelled', due_date=_day(3)),
        TaxEntry(**car, status='pending', due_date=_day(20)),
    ])
    db.session.flush()
    db.session.add_all([
        DueDismissal(user_id=user.id, kind='tax', ref_id=recurring.id, due_date=_day(10)),
        DueDismissal(user_id=user.id, kind='insurance', ref_id=policy.id, due_date=_day(8)),
    ])
    db.session.commit()
    headers = auth_headers(user.id)
    row, = _read(client, headers)
    assert row['tax_due_date'] == _day(20).isoformat()
    assert row['insurance_expiry'] == _day(30).isoformat()
    recurring.next_due_date, policy.end_date = _day(11), _day(9)
    db.session.commit()
    row, = _read(client, headers)
    assert row['tax_due_date'] == _day(11).isoformat()
    assert row['insurance_expiry'] == _day(9).isoformat()


def test_constant_queries_and_no_dashboard_limit(client, user, auth_headers):
    headers = auth_headers(user.id)
    ids = []

    def add_car(i):
        vid = _car(user, f'Car {i}', display_order=10 - i)
        ids.append(vid)
        car = dict(user_id=user.id, vehicle_id=vid)
        db.session.add_all([
            Reminder(**car, title=f'Service {i}', due_date=_day(i)),
            FuelEntry(**car, date=TODAY, trip_distance=100, fuel_efficiency=i),
            TaxEntry(**car, date=TODAY, status='pending', due_date=_day(i)),
            _policy(user, vid, i),
        ])

    def read_count():
        db.session.commit()
        db.session.expire_all()
        with sql_meter(db.engine) as measure, measure() as counts:
            rows = _read(client, headers)
        assert [row['id'] for row in rows] == ids[::-1]
        for i, row in enumerate(reversed(rows), 1):
            assert row['next_service_title'] == f'Service {i}'
            assert row['tax_due_date'] == row['insurance_expiry'] == _day(i).isoformat()
            assert row['avg_consumption'] == i
        return counts.sql

    add_car(1)
    one = read_count()
    for i in range(2, 11):
        add_car(i)
    db.session.add_all(Reminder(user_id=user.id, vehicle_id=ids[0], title=f'Overdue {i}',
                                due_date=_day(-1)) for i in range(due.MAX_ITEMS + 1))
    db.session.commit()
    feed = client.get('/api/due?days=60', headers=headers).json['items']
    assert len(feed) == due.MAX_ITEMS
    assert {item['vehicle_id'] for item in feed} == {ids[0]}
    assert read_count() == one <= 10


def test_failed_read_does_not_report_empty_garage(app, client, user, auth_headers, monkeypatch):
    _car(user, 'Car')
    db.session.commit()
    headers = auth_headers(user.id)
    monkeypatch.setitem(app.config, 'PROPAGATE_EXCEPTIONS', False)

    def fail_read(conn, cursor, statement, parameters, context, executemany):
        if 'fuel_entries' in statement:
            raise RuntimeError('Fuel unavailable')

    event.listen(db.engine, 'before_cursor_execute', fail_read)
    try:
        response = client.get(URL, headers=headers)
    finally:
        event.remove(db.engine, 'before_cursor_execute', fail_read)
    assert response.status_code == 500
    assert 'vehicles' not in response.json
