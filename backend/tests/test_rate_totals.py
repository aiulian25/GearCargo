"""P08-A — rate labels belong to the amounts that actually required conversion."""
from datetime import datetime, timedelta

import pytest
from sqlalchemy import null

from app import db
from app.models import FuelEntry, InsurancePolicy, TaxEntry, Vehicle
from app.routes import fuel, vehicles
from app.services import currency
from app.services.exchange_rates import RateSnapshot
from app.utils.timeutils import utc_today


@pytest.fixture
def car(user):
    user.currency = 'GBP'
    vehicle = Vehicle(user_id=user.id, name='Rates', monthly_budget=50)
    db.session.add(vehicle)
    db.session.commit()
    return vehicle


@pytest.fixture
def get(client, user, auth_headers, car):
    headers = auth_headers(user.id)

    def read(path):
        url = path if path.startswith('/') else f'/api/vehicles/{car.id}/{path}'
        response = client.get(url, headers=headers)
        assert response.status_code == 200, url
        return response.json

    return read


def use_rates(monkeypatch, snapshot):
    for module in (vehicles, fuel, currency):
        monkeypatch.setattr(module, 'get_rates_cached', lambda app: snapshot)


def fill(car, code, cost, price):
    return FuelEntry(vehicle_id=car.id, user_id=car.user_id, date=utc_today(), currency=code,
                     amount=cost, total_price=cost, price_per_liter=price)


def test_no_lookup_for_local_zero_or_unlabelled_entries(monkeypatch, car, get):
    class NoLookup:
        def __bool__(self):
            pytest.fail('Testing the lazy rate mapping for truthiness can trigger a refresh')

        def get(self, code):
            pytest.fail(f'Unnecessary rate lookup for {code}')

    use_rates(monkeypatch, NoLookup())
    legacy = fill(car, 'gbp', 30, 1.5)
    legacy.total_price = None
    db.session.add_all([legacy, fill(car, 'USD', 0, 0)])
    db.session.commit()
    for path in ('stats', 'expense-records', 'expenses-summary', 'cost-analytics',
                 '/api/vehicles/summary', '/api/fuel/stats', '/api/insurance/stats', 'forecast'):
        result = get(path)
        assert result['rate_status'] == 'not_needed' and result['rates_as_of'] is None, path
        assert result['converted'] and not result['fx_applied'], path

    db.session.add(fill(car, null(), 20, 2))
    db.session.commit()
    for path, key in [('stats', 'total_costs'), ('expense-records', 'page_total'),
                      ('/api/fuel/stats', 'total_cost')]:
        result = get(path)
        assert result[key] == 30 and result['unconverted'] == {'UNKNOWN': 20}
        assert not result['converted'] and result['rate_status'] == 'missing'


@pytest.mark.parametrize('status', ['fresh', 'stale', 'fallback'])
def test_mixed_amounts_keep_snapshot_labels_across_surfaces(monkeypatch, car, get, status):
    stamp = None if status == 'fallback' else 1700000000
    use_rates(monkeypatch, RateSnapshot(rates={'GBP': .8, 'USD': 2}, status=status, fetched_at=stamp))
    today = utc_today()
    db.session.add_all([
        fill(car, 'GBP', 10, 1.237), fill(car, 'USD', 20, 2.504), fill(car, 'USD', 20, 0),
        InsurancePolicy(vehicle_id=car.id, user_id=car.user_id, provider='Fixture', premium=120,
                        payment_frequency='annual', currency='USD', status='active',
                        start_date=today, end_date=today + timedelta(days=365)),
    ])
    db.session.commit()
    stats = get('stats')
    fuel_stats = get('/api/fuel/stats')
    insurance = get('/api/insurance/stats')
    health = get('health')['cost_efficiency']
    forecast = get('forecast')
    for data in (stats, fuel_stats, insurance, health, forecast, get('expenses-summary'),
                 get('expense-records'), get('/api/vehicles/summary'), get('cost-analytics')):
        assert data['rate_status'] == status and data['converted'] and data['fx_applied']
        if stamp is None:
            assert data['rates_as_of'] is None
        else:
            assert datetime.fromisoformat(data['rates_as_of']).timestamp() == stamp
    assert stats['insurance_annual_rate_status'] == insurance['ytd_rate_status'] == status
    assert fuel_stats['total_cost'] == health['monthly_costs'][today.strftime('%Y-%m')] == 26
    assert fuel_stats['avg_price_per_liter'] == pytest.approx(1.1193)
    assert insurance['active_annualized_premium'] == 48
    assert forecast['buckets'][0]['projected'] == 4
    assert stats['total_costs'] == health['total_costs'] == 74


def test_purchase_only_rate_does_not_label_operating_costs(monkeypatch, car, get):
    use_rates(monkeypatch, RateSnapshot(rates={'GBP': .8}, status='fallback', fetched_at=None))
    car.purchase_price, car.purchase_currency = 1000, 'EUR'
    db.session.add(fill(car, 'GBP', 30, 1.5))
    db.session.commit()
    analytics = get('cost-analytics')
    assert analytics['rate_status'] == 'not_needed'
    assert analytics['ownership']['rate_status'] == 'fallback'
    assert analytics['ownership']['total_with_purchase'] == 830
    car.purchase_currency = 'JPY'
    db.session.commit()
    ownership = get('cost-analytics')['ownership']
    assert ownership['rate_status'] == 'missing' and ownership['total_with_purchase'] is None


def test_historical_missing_rates_do_not_mark_current_spend_as_partial(monkeypatch, car, get):
    use_rates(monkeypatch, RateSnapshot(rates={'GBP': .8}, status='fallback'))
    old = fill(car, 'JPY', 5000, 100)
    old.date = utc_today().replace(month=1, day=1) - timedelta(days=1)
    db.session.add_all([old, fill(car, 'GBP', 30, 1.5)])
    db.session.commit()
    stats = get('stats')
    assert stats['rate_status'] == 'missing' and not stats['converted']
    assert stats['ytd_spent'] == 30 and stats['ytd_converted'] and not stats['ytd_fx_applied']
    assert stats['ytd_rate_status'] == 'not_needed' and stats['ytd_rates_as_of'] is None


def test_health_only_caches_costs_that_need_no_rate_label(monkeypatch, car, get):
    use_rates(monkeypatch, RateSnapshot(rates={'GBP': .8}, status='fallback'))
    car.distance_unit = 'km'
    first, second = fill(car, 'GBP', 10, 1), fill(car, 'GBP', 20, 2)
    first.odometer, second.odometer = 100, 200
    db.session.add_all([first, second])
    db.session.commit()
    assert get('health')['cost_efficiency']['cost_per_distance'] == car.cost_per_km == .3
    second.currency = 'EUR'
    db.session.commit()
    health = get('health')['cost_efficiency']
    assert health['cost_per_distance'] == .26 and health['rate_status'] == 'fallback'
    assert car.cost_per_km is None


def test_missing_amounts_excluded_and_affected_derived_values_unavailable(monkeypatch, car, get):
    use_rates(monkeypatch, RateSnapshot(rates={'GBP': .8}, status='fallback', fetched_at=None))
    today = utc_today()
    db.session.add_all([
        fill(car, 'GBP', 10, 1), fill(car, 'JPY', 5000, 100),
        TaxEntry(vehicle_id=car.id, user_id=car.user_id, date=today, amount=2000, currency='JPY',
                 recurring=True, recurrence_type='annual', next_due_date=today),
    ])
    db.session.commit()
    stats = get('/api/fuel/stats')
    assert stats['total_cost'] == 10 and stats['unconverted'] == {'JPY': 5000}
    assert stats['rate_status'] == 'missing' and stats['avg_price_per_liter'] is None
    health = get('health')['cost_efficiency']
    assert health['total_costs'] == 10 and health['rate_status'] == 'missing'
    assert health['monthly_costs'][today.strftime('%Y-%m')] is None
    forecast = get('forecast?months=2')
    assert forecast['rate_status'] == 'missing' and forecast['unconverted'] == {'JPY': 2000}
    first, second = forecast['buckets']
    assert first['projected'] is None and first['over_budget'] is None
    assert first['breakdown']['tax'] is None and first['breakdown']['insurance'] == 0
    assert second['projected'] == 0 and second['over_budget'] is False
