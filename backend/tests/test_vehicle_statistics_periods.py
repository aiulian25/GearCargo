"""P08-B: independently priced examples for the vehicle statistics response."""
from datetime import date, datetime

import pytest
from sqlalchemy import null

from app import db
from app.models import FuelEntry, InsurancePolicy, TaxEntry, User, Vehicle
from app.routes import vehicles
from app.services import expense_ledger


@pytest.fixture
def stats(client, user, auth_headers, monkeypatch):
    user.currency = 'GBP'
    user.timezone = 'America/Los_Angeles'
    headers = auth_headers(user.id)
    monkeypatch.setattr(vehicles, 'get_rates_cached', lambda app: {'GBP': .85})

    def read(car, today):
        for module in (vehicles, expense_ledger):
            monkeypatch.setattr(module, 'utc_today', lambda: today)
        response = client.get(f'/api/vehicles/{car.id}/stats', headers=headers)
        assert response.status_code == 200
        assert response.json['as_of'] == today.isoformat()
        return response.json

    return read


def test_leap_day_totals_and_active_premiums_have_different_bases(user, stats):
    today = date(2024, 2, 29)
    car = Vehicle(user_id=user.id, name='Leap day', archived=True)
    db.session.add(car)
    db.session.flush()
    owner = dict(user_id=user.id, vehicle_id=car.id)

    def policy(start, end, frequency, premium, currency='GBP', status='active'):
        return InsurancePolicy(**owner, provider='Test', start_date=start, end_date=end,
                               payment_frequency=frequency, premium=premium, currency=currency, status=status)

    db.session.add_all([
        TaxEntry(**owner, date=date(2023, 12, 31), amount=10.11, currency='GBP'),
        TaxEntry(**owner, date=date(2024, 1, 1), amount=2.22, currency='gbp'),
        TaxEntry(**owner, date=date(2024, 1, 31), amount=3.33, currency='GBP'),
        FuelEntry(**owner, date=date(2024, 2, 1), amount=999, total_price=.10, currency='EUR'),
        FuelEntry(**owner, date=today, amount=.10, total_price=None, currency='EUR'),
        FuelEntry(**owner, date=date(2024, 3, 1), amount=500, currency='JPY'),
        policy(date(2023, 12, 31), today, 'monthly', 10.03, 'EUR'),
        policy(date(2024, 1, 1), date(2024, 12, 31), 'quarterly', 4.99),
        policy(date(2024, 2, 1), date(2024, 2, 2), 'one_time', 3.01, status='cancelled'),
        policy(date(2023, 11, 30), date(2023, 12, 1), 'annual', 1.21, status='expired'),
        policy(date(2024, 3, 1), date(2025, 2, 28), 'monthly', 888, 'JPY'),
    ])
    db.session.commit()

    data = stats(car, today)
    # Each EUR fill rounds to £0.09. Grouping first would give £0.17.
    assert data['fuel_count'] == 2 and data['fuel_costs'] == data['ytd_fuel_costs'] == .18
    assert data['tax_costs'] == 5.55 and data['recorded_total'] == 15.84
    # Dec 31, Jan 31 and Feb 29 each contribute £8.53 to the scheduled estimates.
    assert data['insurance_estimate'] == 34.80
    assert data['insurance_costs'] == 25.06
    assert data['monthly_insurance_cost'] == 11.54
    assert (data['total_costs'], data['ytd_spent'], data['costs_this_month']) == (50.64, 30.79, 11.72)
    # Count all policies, but annualise only active coverage: £102.31 + £19.96.
    assert data['insurance_count'] == 5
    assert data['insurance_annual_cost'] == 122.27
    assert data['insurance_annual_converted'] and data['converted'] and data['ytd_converted']


@pytest.mark.parametrize('zone', ['America/Los_Angeles', 'Pacific/Auckland'])
def test_new_year_keeps_missing_rates_in_their_own_period(user, stats, zone):
    user.timezone = zone
    car = Vehicle(user_id=user.id, name='New year')
    db.session.add(car)
    db.session.flush()
    owner = dict(user_id=user.id, vehicle_id=car.id)
    db.session.add_all([
        InsurancePolicy(**owner, provider='Annual', start_date=date(2023, 12, 31),
                        end_date=date(2024, 12, 30), payment_frequency='annual',
                        premium=900, currency='JPY', status='active'),
        TaxEntry(**owner, date=date(2024, 1, 1), amount=8.05, currency='GBP',
                 created_at=datetime(2024, 1, 1, 0, 30)),
        TaxEntry(**owner, date=date(2024, 1, 2), amount=5, currency=null()),
    ])
    db.session.commit()

    first = stats(car, date(2024, 1, 1))
    assert first['unconverted'] == {'JPY': 900}
    assert first['rate_status'] == first['insurance_annual_rate_status'] == 'missing'
    assert not first['insurance_annual_converted']
    assert first['ytd_converted'] and first['ytd_rate_status'] == 'not_needed'
    assert first['total_costs'] == first['ytd_spent'] == first['costs_this_month'] == 8.05

    second = stats(car, date(2024, 1, 2))
    assert second['unconverted'] == {'JPY': 900, 'UNKNOWN': 5}
    assert not second['ytd_converted'] and second['ytd_rate_status'] == 'missing'
    assert second['ytd_spent'] == second['costs_this_month'] == 8.05


def test_empty_vehicle_excludes_sibling_and_other_account(client, user, auth_headers, stats):
    other = User(username='other', email='other@example.invalid', password_hash='unused')
    db.session.add(other)
    db.session.flush()
    empty = Vehicle(user_id=user.id, name='Empty')
    sibling = Vehicle(user_id=user.id, name='Sibling')
    foreign = Vehicle(user_id=other.id, name='Other')
    db.session.add_all([empty, sibling, foreign])
    db.session.flush()
    today = date(2024, 1, 1)
    for car in (sibling, foreign):
        db.session.add(TaxEntry(user_id=car.user_id, vehicle_id=car.id, date=today, amount=123, currency='GBP'))
        db.session.add(InsurancePolicy(user_id=car.user_id, vehicle_id=car.id, provider='Test',
                                       start_date=today, end_date=today, premium=77, currency='GBP'))
    db.session.commit()

    data = stats(empty, today)
    assert data['total_costs'] == data['ytd_spent'] == data['costs_this_month'] == 0
    assert data['insurance_count'] == data['insurance_annual_cost'] == 0
    assert data['rate_status'] == data['ytd_rate_status'] == 'not_needed'
    assert client.get(f'/api/vehicles/{foreign.id}/stats', headers=auth_headers(user.id)).status_code == 404


def test_failed_policy_read_cannot_look_like_zero_spending(app, user, client, auth_headers, monkeypatch):
    car = Vehicle(user_id=user.id, name='Retry')
    db.session.add(car)
    db.session.flush()
    db.session.add(TaxEntry(vehicle_id=car.id, user_id=user.id, date=date(2024, 1, 1),
                            currency='GBP', amount=42))
    db.session.commit()
    url = f'/api/vehicles/{car.id}/stats'
    headers = auth_headers(user.id)

    def unavailable(*_):
        raise RuntimeError('Policy read unavailable')

    with monkeypatch.context() as patch:
        patch.setitem(app.config, 'PROPAGATE_EXCEPTIONS', False)
        patch.setattr(expense_ledger, '_scheduled_expenses', unavailable)
        response = client.get(url, headers=headers)
        assert response.status_code == 500
        assert 'total_costs' not in response.json
    assert client.get(url, headers=headers).json['total_costs'] == 42
