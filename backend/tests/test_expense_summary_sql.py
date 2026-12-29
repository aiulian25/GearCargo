"""M-10: expense statistics are summed by the database instead of loading every entry — to the same cent."""
from datetime import timedelta
from decimal import Decimal

import pytest
from sqlalchemy import event

from app import db
from app.models import (ConsumableEntry, Entry, FuelEntry, InsurancePolicy, ParkingEntry, RepairEntry, ServiceEntry,
                        TaxEntry, User, Vehicle)
from app.services.expense_ledger import aggregate, load_expenses, summarize_vehicle_statistics
from app.utils.timeutils import utc_today
from tests.benchmark_api import sql_meter

RATES = {'GBP': '0.85', 'USD': '1.10'}
DISPLAY_CURRENCIES = ['GBP', 'EUR', 'XYZ']
HISTORY_FILLS = 150
FILL_AMOUNT = Decimal('51.37')
LOADED_ENTRIES_ALLOWED = 0


def money(text):
    return Decimal(text)


@pytest.fixture
def history(app, user):
    """Two vehicles of the account, with every kind of row the totals treat differently, and another account's car."""
    today = utc_today()
    car, van = Vehicle(user_id=user.id, name='Car'), Vehicle(user_id=user.id, name='Van')
    stranger = User(username='stranger', email='stranger@example.invalid', is_active=True)
    stranger.set_password('TestOnlyPassword123!')
    db.session.add_all([car, van, stranger])
    db.session.flush()
    elsewhere = Vehicle(user_id=stranger.id, name='Elsewhere')
    db.session.add(elsewhere)
    db.session.flush()

    def on(vehicle, model, days_ago, amount, currency, **fields):
        return model(user_id=vehicle.user_id, vehicle_id=vehicle.id, date=today - timedelta(days=days_ago),
                     amount=amount, currency=currency, **fields)

    db.session.add_all([
        on(car, FuelEntry, 0, money('40.10'), 'GBP', total_price=money('41.25')),
        on(car, FuelEntry, (today - today.replace(day=1)).days, money('38.40'), 'GBP', total_price=None),
        on(car, FuelEntry, (today - today.replace(month=1, day=1)).days, money('55.55'), 'gbp',
           total_price=money('55.55')),
        on(car, FuelEntry, 400, money('60.01'), 'EUR', total_price=money('60.01')),
        on(car, ServiceEntry, 35, money('199.99'), 'EUR'),
        on(car, ServiceEntry, 36, money('0.01'), 'EUR'),
        on(car, RepairEntry, 70, money('80.00'), 'XYZ'),
        on(car, TaxEntry, 730, money('120.00'), None),
        on(car, ParkingEntry, 3, money('0'), 'XYZ'),
        on(car, ParkingEntry, 3, money('-2.50'), 'GBP'),
        on(car, ParkingEntry, 4, money('0'), 'GBP'),
        on(car, FuelEntry, -5, money('45.00'), 'GBP', total_price=money('45.00')),
        on(van, ConsumableEntry, 10, money('33.33'), 'USD'),
        on(van, FuelEntry, 800, money('70.00'), 'GBP', total_price=money('70.00')),
        on(elsewhere, FuelEntry, 1, money('999.00'), 'GBP', total_price=money('999.00')),
        InsurancePolicy(user_id=user.id, vehicle_id=car.id, provider='Monthly', premium=money('31.17'),
                        payment_frequency='monthly', currency='GBP', status='active',
                        start_date=today - timedelta(days=500), end_date=today + timedelta(days=200)),
        InsurancePolicy(user_id=user.id, vehicle_id=van.id, provider='Annual', premium=money('412.40'),
                        payment_frequency='annual', currency='EUR', status='active',
                        start_date=today - timedelta(days=900), end_date=today + timedelta(days=100)),
    ])
    db.session.commit()
    return [car.id, van.id]


def periods():
    today = utc_today()
    return [
        (None, None),
        (today.replace(month=1, day=1), today),
        (today.replace(day=1), today),
        (today - timedelta(days=800), today - timedelta(days=30)),
        (today - timedelta(days=10), today - timedelta(days=20)),
        (today + timedelta(days=1), None),
    ]


@pytest.mark.parametrize('currency', DISPLAY_CURRENCIES)
def test_the_database_totals_equal_the_totals_of_every_loaded_row(history, currency):
    from app.services.expense_ledger import summarize_expenses
    for vehicle_ids in (history, history[:1], []):
        for start, end in periods():
            expected = aggregate(load_expenses(vehicle_ids, start, end), currency, RATES, start, end)

            assert summarize_expenses(vehicle_ids, currency, RATES, start, end) == expected, (vehicle_ids, start, end)


@pytest.fixture
def long_history(app, user):
    today = utc_today()
    vehicle = Vehicle(user_id=user.id, name='Long history')
    db.session.add(vehicle)
    db.session.flush()
    db.session.add_all(FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=today - timedelta(days=index),
                                 amount=FILL_AMOUNT, total_price=FILL_AMOUNT, currency='GBP')
                       for index in range(HISTORY_FILLS))
    db.session.commit()
    return vehicle.id


@pytest.fixture
def loaded_entries():
    loaded = []

    def count(target, context):
        loaded.append(target)

    event.listen(Entry, 'load', count, propagate=True)
    yield loaded
    event.remove(Entry, 'load', count)


@pytest.mark.parametrize('path', ['/api/vehicles/{vehicle_id}/stats', '/api/vehicles/summary'])
def test_statistics_do_not_load_each_entry(app, client, user, auth_headers, long_history, loaded_entries, path):
    user.currency = 'GBP'
    db.session.commit()
    headers = auth_headers(user.id)

    response = client.get(path.format(vehicle_id=long_history), headers=headers)

    assert response.status_code == 200, response.json
    totals = response.json['totals']
    assert totals['fuel'] == float(FILL_AMOUNT * HISTORY_FILLS)
    assert len(loaded_entries) == LOADED_ENTRIES_ALLOWED


@pytest.mark.parametrize('currency', DISPLAY_CURRENCIES)
def test_statistics_match_independent_periods_in_three_reads(history, currency, loaded_entries):
    today = utc_today()
    car = history[0]
    # Count SQL across all periods and annualisation, including any deferred
    # policy attributes the calculation might accidentally load per policy.
    with sql_meter(db.engine) as measure, measure() as counts:
        lifetime, year, month, annual, policy_count = summarize_vehicle_statistics(
            car, currency, RATES, today)

    assert counts.sql == 3
    assert not loaded_entries
    assert policy_count == 1
    assert annual['insurance_estimate'] == {'GBP': 374.04, 'EUR': 440.05, 'XYZ': 0}[currency]
    assert annual['converted'] == (currency != 'XYZ')

    for actual, start in [(lifetime, None), (year, today.replace(month=1, day=1)),
                          (month, today.replace(day=1))]:
        expected = aggregate(load_expenses([car], start, today), currency, RATES, start, today)
        # The stats route consumes the totals, never the per-month chart series.
        expected['monthly'] = []
        assert actual == expected
