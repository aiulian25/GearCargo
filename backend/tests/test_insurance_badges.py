"""The badge read must match the two policy lists as shown in the active garage."""
from datetime import date, timedelta

import pytest
from sqlalchemy import event

from app import db
from app.models import InsurancePolicy, User, Vehicle
from app.models import insurance
from app.routes import insurance as insurance_routes


TODAY = date(2026, 6, 15)
BADGES = '/api/insurance/badges'


@pytest.fixture(autouse=True)
def fixed_today(monkeypatch):
    for module in (insurance_routes, insurance):
        monkeypatch.setattr(module, 'utc_today', lambda: TODAY)


def _day(offset):
    return TODAY + timedelta(days=offset)


def _car(owner, name, archived=False):
    car = Vehicle(user_id=owner.id, name=name, archived=archived)
    db.session.add(car)
    db.session.flush()
    return car.id


def _policy(owner, vehicle_id, start, end, status='active'):
    db.session.add(InsurancePolicy(
        user_id=owner.id, vehicle_id=vehicle_id, provider='Insurer', premium=42,
        start_date=_day(start), end_date=_day(end), status=status,
    ))


def _badges(client, headers):
    response = client.get(BADGES, headers=headers)
    assert response.status_code == 200
    assert set(response.json) == {'badges'}
    assert all(isinstance(row['active'], bool) for row in response.json['badges'])
    return response.json['badges']


def _dashboard_badges(client, headers):
    """Dashboard.jsx merges policies by vehicle, then renders only visible cars."""
    def read(url, key):
        response = client.get(url, headers=headers)
        assert response.status_code == 200
        return response.json[key]

    garage = read('/api/vehicles', 'vehicles')
    active = {p['vehicle_id'] for p in read('/api/insurance/active', 'policies')}
    expiring = read('/api/insurance/expiring?days=30', 'policies')
    rows = []
    for vid in sorted(car['id'] for car in garage):
        expiry = min((p['end_date'] for p in expiring if p['vehicle_id'] == vid), default=None)
        if vid in active or expiry:
            rows.append({'vehicle_id': vid, 'active': vid in active, 'expires_on': expiry})
    return rows


def test_badges_match_the_dashboard_at_both_date_boundaries(client, user, auth_headers):
    headers = auth_headers(user.id)
    _car(user, 'Uninsured')
    db.session.commit()
    assert _dashboard_badges(client, headers) == _badges(client, headers) == []

    today = _car(user, 'Ends today')
    _policy(user, today, -10, 0)
    future = _car(user, 'Starts tomorrow, ends on day 30')
    _policy(user, future, 1, 30)
    long = _car(user, 'Starts today, ends on day 31')
    _policy(user, long, 0, 31)
    mixed = _car(user, 'Several policies')
    _policy(user, mixed, -5, 50)
    _policy(user, mixed, 1, 20)
    _policy(user, mixed, 2, 10)
    _policy(user, mixed, -5, 1, 'cancelled')
    _policy(user, mixed, -5, -1)
    _policy(user, _car(user, 'Cancelled'), -5, 5, 'cancelled')
    _policy(user, _car(user, 'Expired yesterday'), -5, -1)
    _policy(user, _car(user, 'Future, outside window'), 1, 31)
    _policy(user, _car(user, 'Archived', archived=True), -5, 5)
    db.session.commit()

    expected = [
        {'vehicle_id': today, 'active': True, 'expires_on': TODAY.isoformat()},
        {'vehicle_id': future, 'active': False, 'expires_on': _day(30).isoformat()},
        {'vehicle_id': long, 'active': True, 'expires_on': None},
        {'vehicle_id': mixed, 'active': True, 'expires_on': _day(10).isoformat()},
    ]
    assert _dashboard_badges(client, headers) == expected
    assert _badges(client, headers) == expected


def test_badges_require_both_policy_and_vehicle_ownership(client, user, auth_headers):
    other = User(username='other', email='other@example.invalid', password_hash='unused', is_active=True)
    db.session.add(other)
    db.session.flush()
    own = _car(user, 'Own')
    foreign = _car(other, 'Foreign')
    _policy(other, foreign, -5, 8)
    # Even inconsistent legacy rows should belong to neither garage's badges.
    _policy(other, own, -5, 1)
    _policy(user, foreign, -5, 2)
    db.session.commit()

    assert client.get(BADGES).status_code == 401
    assert _badges(client, auth_headers(user.id)) == []
    assert _badges(client, auth_headers(other.id)) == [
        {'vehicle_id': foreign, 'active': True, 'expires_on': _day(8).isoformat()},
    ]


def test_badge_read_failure_is_not_an_empty_success(app, client, user, auth_headers, monkeypatch):
    headers = auth_headers(user.id)
    monkeypatch.setitem(app.config, 'PROPAGATE_EXCEPTIONS', False)

    def fail_read(conn, cursor, statement, parameters, context, executemany):
        if 'insurance_policies' in statement:
            raise RuntimeError('Policy read unavailable')

    event.listen(db.engine, 'before_cursor_execute', fail_read)
    try:
        response = client.get(BADGES, headers=headers)
    finally:
        event.remove(db.engine, 'before_cursor_execute', fail_read)
    assert response.status_code == 500
    assert 'badges' not in response.json
