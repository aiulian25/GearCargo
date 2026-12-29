"""F05-C. Verify charging costs and bounded history against the actual session API."""
from datetime import date, timedelta
from decimal import Decimal

import pytest

from app import db
from app.models import ChargingEntry, FuelEntry, User, Vehicle
from app.routes import vehicles
from app.services import currency, expense_ledger, expense_views
from app.utils.timeutils import utc_today
from tests.test_list_query_count import statement_counter
from tests.test_mutation_retries import operation


@pytest.fixture
def garage(client, user, auth_headers, monkeypatch):
    user.currency = 'GBP'
    for module in (currency, vehicles):
        monkeypatch.setattr(module, 'get_rates_cached', lambda app: {'GBP': '0.50'})
    car = Vehicle(user_id=user.id, name='Hybrid', fuel_type='plugin_hybrid', distance_unit='miles')
    db.session.add(car)
    db.session.commit()
    auth = auth_headers(user.id)
    base = f'/api/vehicles/{car.id}'

    def read(path):
        response = client.get(path if path.startswith('/') else f'{base}/{path}', headers=auth)
        assert response.status_code == 200, response.json
        return response.json

    return car, base, auth, read


def test_billing_edit_and_delete_flow_through_dashboard_history_and_report(client, garage, monkeypatch):
    car, base, auth, read = garage
    today = date(2025, 3, 31)
    for module in (expense_ledger, expense_views, vehicles):
        monkeypatch.setattr(module, 'utc_today', lambda: today)
    db.session.add(FuelEntry(vehicle_id=car.id, user_id=car.user_id, date=date(2025, 2, 28),
                             amount=10, total_price=10, liters=5, currency='GBP'))
    db.session.commit()
    url = base + '/charging'

    def check(total, amount, count):
        stats = read('stats')
        fleet = read('/api/vehicles/summary')
        year = read('expenses-summary?year=2025')
        analytics = read('cost-analytics')
        report = client.post('/api/reports/preview', headers=auth, json={
            'vehicle_ids': [car.id], 'period': 'year', 'year': 2025})
        assert report.status_code == 200, report.json
        assert stats['total_costs'] == stats['ytd_spent'] == fleet['total_cost'] == analytics['total_cost'] == total
        assert year['totals'] == stats['totals'] == fleet['totals'] == report.json['totals']
        assert year['totals']['grand_total'] == total
        assert year['entry_counts']['charging'] == stats.get('charging_count', 0) == count
        assert stats['fuel_costs'] == 10 and stats['fuel_count'] == 1 and fleet['total_fuel_volume'] == 5
        assert stats['costs_this_month'] == stats.get('ytd_charging_costs', 0) == stats.get('charging_costs', 0) == amount
        assert [row['cost'] for row in analytics['series'][-2:]] == [10, amount]
        timeline = read('timeline')
        assert timeline.get('charging_count', 0) == count
        assert read('timeline?type=charging')['total'] == count
        for rows in (timeline['entries'], read('recent-activity')['entries'],
                     read('/api/vehicles/recent-transactions?limit=20')['transactions']):
            sessions = [row for row in rows if row['type'] == 'charging']
            assert len(sessions) == count
            if sessions:
                assert sessions[0]['cost'] == f'{amount:.2f}' and sessions[0]['currency'] == 'GBP'

    check(10, 0, 0)
    first = client.post(url, headers=operation(auth), json={
        'date': today.isoformat(), 'energy_kwh': '20', 'energy_basis': 'metered',
        'tariff_per_kwh': '0.25', 'fixed_fee': '1.50', 'location_type': 'public'})
    assert first.status_code == 201
    check(16.50, 6.50, 1)
    for path in ('recent-activity', 'timeline', 'timeline?type=charging',
                 'expense-records?year=2025&category=charging', '/api/vehicles/recent-transactions'):
        response = client.get(path if path.startswith('/') else f'{base}/{path}', headers=auth)
        assert response.status_code == 200
        assert response.headers['X-GearCargo-Online-Only'] == '1'
        assert response.cache_control.private and response.cache_control.no_store
    assert 'X-GearCargo-Online-Only' not in client.get(f'{base}/timeline?type=fuel', headers=auth).headers
    session = first.json['entry']
    item = f"{url}/{session['id']}"
    for bill, cost in [('6.20', 6.20), ('0.00', 0)]:
        edited = client.put(item, headers=operation(auth, session['revision']), json={'billed_total': bill})
        assert edited.status_code == 200
        session = edited.json['entry']
        check(10 + cost, cost, 1)
    assert client.delete(item, headers=operation(auth, session['revision'])).status_code == 200
    check(10, 0, 0)


def test_unknown_and_foreign_charging_costs_do_not_invent_rates_or_distance_costs(client, garage):
    car, base, auth, read = garage
    car.purchase_price, car.purchase_currency = 1000, 'GBP'
    db.session.commit()
    today = utc_today()
    for i, cost in enumerate(('0.01', '0.01', '0.00', None)):
        result = client.post(base + '/charging', headers=operation(auth), json={
            'date': today.isoformat(), 'energy_kwh': '2', 'energy_basis': 'metered',
            'location_type': 'home', 'currency': 'EUR' if i < 2 else 'JPY',
            'billed_total': cost, 'odometer': i * 100 + 100})
        assert result.status_code == 201
    stats = read('stats')
    assert stats['charging_costs'] == stats['costs_this_month'] == 0.02
    assert stats['month_unpriced_count'] == stats['ytd_unpriced_count'] == 1
    assert not stats['month_cost_complete'] and not stats['ytd_cost_complete']
    analytics = read('cost-analytics')
    health = read('health')['cost_efficiency']
    for data in (stats, analytics, health, read('/api/vehicles/summary')):
        assert data['unpriced_count'] == 1 and not data['cost_complete']
        assert data['converted'] and not data['unconverted'] and data['rate_status'] == 'fresh'
    assert analytics['ownership']['total_with_purchase'] is analytics['forecast'] is None
    assert analytics['ownership']['rate_status'] == 'fresh'
    assert analytics['cost_per_distance_lifetime'] is health['cost_per_distance'] is None
    assert health['monthly_costs'][today.strftime('%Y-%m')] is None
    assert analytics['series'][-1]['unpriced_count'] == 1
    for rows in (read('timeline')['entries'], read('recent-activity')['entries'],
                 read('/api/vehicles/recent-transactions')['transactions']):
        assert [row['cost'] for row in rows] == [None, '0.00', '0.01', '0.01']
    latest = result.json['entry']
    changed = client.put(f"{base}/charging/{latest['id']}", headers=operation(auth, latest['revision']),
                         json={'billed_total': 0})
    assert changed.status_code == 200
    completed = read('health')['cost_efficiency']
    assert completed['monthly_costs'][today.strftime('%Y-%m')] == 0.02
    assert completed['cost_complete'] and completed['unpriced_count'] == 0


def test_charging_batches_projection_filters_owner_and_archive(client, garage, auth_headers, statement_counter):
    car, base, auth, read = garage
    vid, uid = car.id, car.user_id
    other = User(username='elsewhere', email='other@example.invalid', password_hash='unused')
    db.session.add(other)
    db.session.flush()
    other_id = other.id
    today = utc_today()

    def charge(owner, day):
        return ChargingEntry(vehicle_id=vid, user_id=owner, date=day, location_type='public',
                             energy_kwh=Decimal('12.345'), energy_basis='metered', notes='Private',
                             billed_total=5, amount=5, cost_basis='billed', currency='GBP')

    db.session.add_all([charge(uid, today) for _ in range(200)])
    db.session.add(charge(uid, today + timedelta(days=1)))
    db.session.add(charge(other_id, today))
    car.archived = True
    db.session.commit()
    assert read('/api/vehicles/summary')['total_cost'] == 0
    assert read('stats')['charging_count'] == 200
    outside = auth_headers(other_id)
    for path in ('timeline?type=charging', 'recent-activity', 'stats'):
        assert client.get(f'{base}/{path}', headers=outside).status_code == 404
    assert client.get('/api/vehicles/recent-transactions', headers=outside).json['transactions'] == []

    def fetch(path):
        db.session.remove()
        statement_counter.clear()
        data = read(path)
        queries = [' '.join(sql.lower().split()) for sql in statement_counter]
        return data, [sql for sql in queries if ' from entries ' in sql]

    preview, queries = fetch('recent-activity')
    assert len(queries) == 1 and ' join ' not in queries[0] and 'notes' not in queries[0]
    assert len(preview['entries']) == 10 and all(row['cost'] == '5.00' for row in preview['entries'])
    recent, queries = fetch('/api/vehicles/recent-transactions?limit=20')
    assert len(queries) == 1 and ' join ' not in queries[0] and 'notes' not in queries[0]
    assert len(recent['transactions']) == 20 and all(row['date'] == today.isoformat() for row in recent['transactions'])
    assert preview['entries'][0]['date'] != recent['transactions'][0]['date']
    for size in (10, 200):
        timeline, queries = fetch(f'timeline?type=charging&per_page={size}')
        assert len(queries) == 3 and sum('join charging_entries' in sql for sql in queries) == 1
        assert timeline['total'] == 201 and len(timeline['entries']) == size
        assert all(row['energy_kwh'] == '12.345' for row in timeline['entries'])
        assert [{k: row[k] for k in preview['entries'][0]} for row in timeline['entries'][:10]] == preview['entries']


def test_free_charging_keeps_a_zero_vehicle_cost_cache(client, garage):
    car, base, auth, read = garage
    for reading in (100, 200):
        response = client.post(base + '/charging', headers=operation(auth), json={
            'date': utc_today().isoformat(), 'energy_kwh': 3, 'energy_basis': 'metered',
            'location_type': 'public', 'odometer': reading, 'billed_total': 0})
        assert response.status_code == 201
    health = read('health')['cost_efficiency']
    assert health['cost_complete'] and health['cost_per_distance'] == 0
    assert car.cost_per_km == 0
