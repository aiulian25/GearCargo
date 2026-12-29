"""Charging is one dated expense, with independent price and conversion gaps."""
from datetime import date, timedelta
from decimal import Decimal

from app import db
from app.models import Attachment, ChargingEntry, FuelEntry, User, Vehicle
from app.services.expense_ledger import (
    aggregate, lifetime_cost_per_distance, load_expenses, summarize_expenses, summarize_vehicle_statistics,
)
from app.services.expense_views import available_years, detail_page
from app.utils.timeutils import utc_today
from tests.benchmark_api import sql_meter


def vehicle(user):
    user.currency = 'GBP'
    car = Vehicle(user_id=user.id, name='Hybrid', fuel_type='plugin_hybrid')
    db.session.add(car)
    db.session.flush()
    return car


def session(car, day, amount, currency='GBP', **extra):
    cost = Decimal(amount) if amount is not None else None
    row = ChargingEntry(vehicle_id=car.id, user_id=car.user_id, date=day,
                        location_type='home', energy_basis='metered', energy_kwh=20, currency=currency,
                        billed_total=cost, amount=cost, cost_basis='billed' if cost is not None else 'unknown',
                        **extra)
    db.session.add(row)
    return row


def test_prices_and_gaps_reconcile_per_month_across_both_paths(user, monkeypatch):
    car = vehicle(user)
    today = date(2025, 2, 2)
    monkeypatch.setattr('app.services.expense_ledger.utc_today', lambda: today)
    prior = date(2025, 1, 31)
    session(car, prior, '6.20', fixed_fee=Decimal('1.50'), tariff_per_kwh=Decimal('0.25'), odometer=100)
    session(car, prior, None, fixed_fee=3)
    session(car, prior, None)
    session(car, prior, '0', 'JPY')
    session(car, today, '0.01', 'EUR')
    session(car, today, '0.01', 'EUR')
    session(car, today, '-0.50')
    session(car, today, '25', 'JPY', odometer=200)
    session(car, today + timedelta(days=1), '100')
    session(car, date(2024, 12, 31), None, 'JPY')
    db.session.add(FuelEntry(vehicle_id=car.id, user_id=user.id, date=prior, amount=50,
                            total_price=5, currency='GBP', fuel_type='electric'))
    db.session.commit()
    rates = {'GBP': '0.50'}
    rows = load_expenses([car.id], prior, today)
    assert sum(row.amount is None for row in rows) == 2
    assert len(rows) == 9
    summary = summarize_expenses([car.id], 'GBP', rates, prior, today)
    assert summary == aggregate(rows, 'GBP', rates, prior, today)
    assert summary['entry_counts']['charging'] == 8 and summary['entry_counts']['total'] == 9
    assert summary['totals']['fuel'] == 5
    assert summary['totals']['charging'] == 5.72  # 6.20 + 0.01 + 0.01 - 0.50
    assert summary['recorded_total'] == summary['totals']['grand_total'] == 10.72
    assert not summary['cost_complete'] and summary['unpriced_count'] == 2
    assert not summary['converted'] and summary['unconverted'] == {'JPY': 25}
    january, february = summary['monthly']
    assert january['total'] == 11.20 and january['unpriced_count'] == 2 and not january['cost_complete']
    assert february['total'] == -0.48 and february['unpriced_count'] == 0 and not february['cost_complete']
    jan = summarize_expenses([car.id], 'GBP', {}, prior, prior)
    assert jan['converted'] and not jan['cost_complete'] and jan['rate_status'] == 'not_needed'
    december = summarize_expenses([car.id], 'GBP', {}, date(2024, 12, 1), date(2024, 12, 31))
    assert december['unpriced_count'] == 1 and not december['cost_complete']
    assert december['converted'] and not december['fx_applied'] and not december['unconverted']

    with sql_meter(db.engine) as measure, measure() as counts:
        lifetime, ytd, current, _, _ = summarize_vehicle_statistics(car.id, 'GBP', rates, today)
    assert counts.sql == 3
    assert [data['unpriced_count'] for data in (lifetime, ytd, current)] == [3, 2, 0]
    for result, start in ((lifetime, None), (ytd, date(2025, 1, 1)), (current, date(2025, 2, 1))):
        assert result == {**summarize_expenses([car.id], 'GBP', rates, start, today), 'monthly': []}


def test_unknown_price_is_visible_and_suppresses_distance_until_billed(user):
    car = vehicle(user)
    day = date(2023, 6, 30)
    free = session(car, day, '0', 'JPY', odometer=100)
    unpriced = session(car, day, None, odometer=200)
    session(car, utc_today() + timedelta(days=1), '99', odometer=999)
    db.session.commit()
    assert available_years(car.id) == [utc_today().year, 2023]
    ledger, span, per_distance = lifetime_cost_per_distance(car.id, 'GBP', {}, utc_today())
    assert ledger['entry_counts']['total'] == 2 and span == 100
    assert ledger['converted'] and ledger['unpriced_count'] == 1 and per_distance is None
    page = detail_page(car, user, 'charging', day, day)
    assert page['converted'] and page['unpriced_count'] == 1 and not page['cost_complete']
    assert page['page_total'] == 0
    first, second = page['records']
    assert first['id'] == unpriced.id and first['period_amount'] is first['amount'] is first['cost'] is None
    assert second['id'] == free.id and second['period_amount'] == 0 and second['amount'] == '0.00'
    unpriced.billed_total = unpriced.amount = Decimal('6.20')
    unpriced.cost_basis = 'billed'
    db.session.commit()
    ledger, span, per_distance = lifetime_cost_per_distance(car.id, 'GBP', {}, utc_today())
    assert ledger['cost_complete'] and ledger['unpriced_count'] == 0 and per_distance == 0.062
    assert ledger['monthly'][0]['cost_complete']


def test_legacy_inconsistent_owner_never_contributes_to_charge_history(user):
    car = vehicle(user)
    other = User(username='other-charges', email='other-charges@example.invalid')
    other.set_password('TestOnlyPassword123!')
    db.session.add(other)
    db.session.flush()
    day = date(2022, 5, 31)
    wrong_owner = session(car, day, '50', odometer=100)
    wrong_owner.user_id = other.id
    session(car, utc_today(), '10', odometer=200)
    db.session.commit()
    assert detail_page(car, user, 'charging', day, day)['records'] == []
    assert available_years(car.id) == [utc_today().year]
    assert load_expenses([car.id], day, day) == []
    ledger, span, rate = lifetime_cost_per_distance(car.id, 'GBP', {}, utc_today())
    assert ledger['totals']['grand_total'] == 10 and span == 0 and rate is None


def test_large_charging_detail_keeps_receipts_batched_and_same_day_rows_distinct(user):
    car = vehicle(user)
    day = date(2025, 1, 31)
    charges = [session(car, day, '0.01', 'EUR') for _ in range(101)]
    db.session.flush()
    for index, row in enumerate(charges):
        db.session.add(Attachment(user_id=user.id, vehicle_id=car.id, entry_id=row.id,
                                  filename=f'{index}.jpg', filepath=f'/unused/charging/{index}.jpg'))
    ids = [row.id for row in charges]
    db.session.commit()
    counts = []
    for size in (1, 100):
        db.session.expire_all()
        _ = car.id, user.id
        with sql_meter(db.engine) as measure, measure() as count:
            page = detail_page(car, user, 'charging', day, day, per_page=size, rates={'GBP': '0.50'})
        counts.append(count.sql)
        assert len(page['records']) == size and page['total'] == 101
        assert [row['id'] for row in page['records']] == ids[::-1][:size]
        assert all(len(row['attachments']) == 1 and row['period_amount'] == 0.01 for row in page['records'])
        assert page['page_total'] == size / 100 and page['cost_complete']
    assert counts == [3, 3]
    assert summarize_expenses([car.id], 'GBP', {'GBP': '0.50'}, day, day)['totals']['charging'] == 1.01


def test_free_charging_and_missing_conversion_are_category_specific(user):
    car = vehicle(user)
    day = date(2025, 2, 28)
    session(car, day, '0', 'JPY')
    db.session.add(FuelEntry(vehicle_id=car.id, user_id=user.id, date=day, amount=5,
                             total_price=5, currency='JPY', liters=2))
    db.session.commit()
    for expected in (True, False):
        summary = summarize_expenses([car.id], 'GBP', {}, day, day)
        assert summary == aggregate(load_expenses([car.id], day, day), 'GBP', {}, day, day)
        assert not summary['converted'] and summary['totals']['charging'] == 0
        assert summary['charging_converted'] is expected
        assert summary['monthly'][0]['charging_converted'] is expected
        assert summary['monthly'][0]['charging_count'] == (1 if expected else 2)
        if expected:
            session(car, day, '20', 'JPY')
            db.session.commit()
