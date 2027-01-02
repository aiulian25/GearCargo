"""Tests for F11 — 12-month forward cost forecast."""

import calendar
from datetime import date, timedelta

import pytest
from dateutil.relativedelta import relativedelta

from app import db
from app.models import FuelEntry, ParkingEntry, RepairEntry, TaxEntry, User, Vehicle
from app.models.insurance import InsurancePolicy
from app.routes.vehicles import _build_forecast
from app.utils.timeutils import utc_today


def _first_of_this_month():
    return utc_today().replace(day=1)


def _mk_vehicle(user_id, name='Focus', budget=None):
    v = Vehicle(user_id=user_id, name=name, make='Ford', model='Focus',
                monthly_budget=budget)
    db.session.add(v)
    db.session.commit()
    db.session.refresh(v)
    return v


def _mk_recurring_tax(user_id, vehicle_id, amount, currency='GBP', recurrence_type='monthly', next_due_date=None):
    first = _first_of_this_month()
    t = TaxEntry(user_id=user_id, vehicle_id=vehicle_id, date=first, amount=amount,
                 currency=currency, tax_type='road_tax', recurring=True,
                 recurrence_type=recurrence_type, next_due_date=next_due_date or first)
    db.session.add(t)
    db.session.commit()
    return t


def test_requires_auth(client):
    assert client.get('/api/vehicles/1/forecast').status_code == 401


def test_twelve_buckets_in_user_currency(app, client, user, auth_headers):
    with app.app_context():
        v = _mk_vehicle(user.id)
        vid = v.id
    body = client.get(f'/api/vehicles/{vid}/forecast', headers=auth_headers(user.id)).get_json()
    assert len(body['buckets']) == 12
    assert body['months'] == 12
    assert body['currency'] == (user.currency or 'GBP')
    # First bucket is the current month.
    assert body['buckets'][0]['month'] == _first_of_this_month().strftime('%Y-%m')


def test_monthly_recurring_tax_appears_every_month(app, client, user, auth_headers):
    with app.app_context():
        v = _mk_vehicle(user.id)
        _mk_recurring_tax(user.id, v.id, 50, currency=user.currency or 'GBP')
        vid = v.id
    body = client.get(f'/api/vehicles/{vid}/forecast', headers=auth_headers(user.id)).get_json()
    for b in body['buckets']:
        assert b['breakdown']['tax'] == 50.0
        assert b['projected'] == 50.0


def test_annual_insurance_spread_to_monthly(app, client, user, auth_headers):
    with app.app_context():
        v = _mk_vehicle(user.id)
        db.session.add(InsurancePolicy(
            user_id=user.id, vehicle_id=v.id, provider='Aviva', premium=1200,
            payment_frequency='annual', currency=user.currency or 'GBP', status='active',
            start_date=_first_of_this_month() - relativedelta(months=1),
            end_date=_first_of_this_month() + relativedelta(months=18)))
        db.session.commit()
        vid = v.id
    body = client.get(f'/api/vehicles/{vid}/forecast', headers=auth_headers(user.id)).get_json()
    # €1,200/yr → €100/month in every active month.
    for b in body['buckets']:
        assert b['breakdown']['insurance'] == 100.0


def test_over_budget_flagged(app, client, user, auth_headers):
    with app.app_context():
        v = _mk_vehicle(user.id, budget=10)   # tiny budget
        _mk_recurring_tax(user.id, v.id, 50, currency=user.currency or 'GBP')
        vid = v.id
    body = client.get(f'/api/vehicles/{vid}/forecast', headers=auth_headers(user.id)).get_json()
    assert body['monthly_budget'] == 10.0
    assert all(b['over_budget'] for b in body['buckets'])


def test_ownership_isolation(app, client, user, auth_headers):
    with app.app_context():
        other = User(email='o11@example.com', username='o11', is_active=True)
        other.set_password('Str0ng!Passw0rd')
        db.session.add(other)
        db.session.commit()
        ov = _mk_vehicle(other.id, 'Theirs')
        vid = ov.id
    # Requesting another user's vehicle forecast is a 404.
    assert client.get(f'/api/vehicles/{vid}/forecast',
                      headers=auth_headers(user.id)).status_code == 404


def test_fleet_forecast_sums_vehicles(app, client, user, auth_headers):
    with app.app_context():
        v1 = _mk_vehicle(user.id, 'A')
        v2 = _mk_vehicle(user.id, 'B')
        _mk_recurring_tax(user.id, v1.id, 30, currency=user.currency or 'GBP')
        _mk_recurring_tax(user.id, v2.id, 20, currency=user.currency or 'GBP')
    body = client.get('/api/forecast', headers=auth_headers(user.id)).get_json()
    assert len(body['buckets']) == 12
    # Both vehicles' monthly taxes summed into each month.
    assert body['buckets'][0]['breakdown']['tax'] == 50.0


# Audit C-03: each recurring cost stopped after 500 steps counted from its due date. A daily cost
# has up to 731 dates in a 24-month forecast, so the later months showed too little or nothing, and
# a daily cost more than 500 days overdue never reached the forecast at all.

LONGEST_FORECAST_MONTHS = 24
DEFAULT_FORECAST_MONTHS = 12
VEHICLE_FORECAST_URL = '/api/vehicles/{vehicle_id}/forecast?months={months}'
FLEET_FORECAST_URL = '/api/forecast?months={months}'
PERMIT_CHARGE = 2
DAYS_BETWEEN_CHARGES = {'daily': 1, 'weekly': 7}
AUDITED_DAY = date(2026, 12, 6)
AUDITED_FIRST_DUE = date(2026, 12, 1)
AUDITED_DAILY_DATES = 731
AUDITED_LAST_MONTH = '2028-11'
DAYS_IN_NOVEMBER = 30
QUARTERLY_TAX = 90
MONTHS_OVERDUE = 14


def _fleet_buckets(client, user, auth_headers):
    response = client.get(FLEET_FORECAST_URL.format(months=12), headers=auth_headers(user.id))
    assert response.status_code == 200
    body = response.get_json()
    first = _first_of_this_month()
    assert body['months'] == 12
    assert body['display_currency'] == user.currency
    assert [b['month'] for b in body['buckets']] == [
        (first + relativedelta(months=i)).strftime('%Y-%m') for i in range(12)
    ]
    return body


@pytest.mark.parametrize('with_vehicle', [False, True], ids=['empty garage', 'no recurring charges'])
def test_fleet_has_twelve_zero_months_without_recurring_costs(client, user, auth_headers, with_vehicle):
    if with_vehicle:
        vehicle = _mk_vehicle(user.id)
        entry = dict(user_id=user.id, vehicle_id=vehicle.id, date=_first_of_this_month(), amount=55)
        db.session.add_all([
            FuelEntry(**entry, total_price=55, fuel_type='petrol'),
            RepairEntry(**entry, title='Puncture'),
            ParkingEntry(**entry, recurring=False, next_due_date=entry['date']),
            TaxEntry(**entry, recurring=False, next_due_date=entry['date']),
        ])
        db.session.commit()
    body = _fleet_buckets(client, user, auth_headers)
    assert body['monthly_budget'] is None
    assert body['converted'] is True and body['unconverted'] == {}
    for bucket in body['buckets']:
        assert bucket['projected'] == 0 and bucket['over_budget'] is False
        assert bucket['breakdown'] == {'tax': 0, 'parking': 0, 'insurance': 0}


def test_fleet_uses_active_owned_vehicles_and_compares_each_month_with_their_budget(
        client, user, auth_headers, monkeypatch):
    monkeypatch.setattr('app.routes.vehicles.get_rates_cached', lambda app: {'GBP': .8})
    user.currency = 'GBP'
    first = _first_of_this_month()
    car = _mk_vehicle(user.id, 'Car', budget=30)
    van = _mk_vehicle(user.id, 'Van', budget=20)
    old = _mk_vehicle(user.id, 'Archived', budget=1000)
    old.archived = True
    other = User(email='other@example.invalid', username='other', is_active=True)
    other.set_password('Str0ng!Passw0rd')
    db.session.add(other)
    db.session.flush()
    foreign = _mk_vehicle(other.id, 'Another owner', budget=700)
    _mk_recurring_tax(user.id, old.id, 1000)
    _mk_recurring_tax(other.id, foreign.id, 700)
    _mk_recurring_tax(user.id, car.id, 50, currency='EUR')  # GBP 40 each month
    db.session.add_all([
        ParkingEntry(user_id=user.id, vehicle_id=van.id, date=first, currency='GBP', amount=12,
                     recurring=True, recurrence_type='quarterly', next_due_date=first),
        InsurancePolicy(user_id=user.id, vehicle_id=car.id, provider='Example', premium=120,
                        payment_frequency='annual', currency='GBP', status='active',
                        start_date=first, end_date=first + relativedelta(months=6, days=-1)),
    ])
    db.session.commit()
    body = _fleet_buckets(client, user, auth_headers)
    assert body['monthly_budget'] == 50
    assert body['converted'] is True and body['fx_applied'] is True
    for i, bucket in enumerate(body['buckets']):
        assert bucket['breakdown'] == {
            'tax': 40, 'parking': 12 if i % 3 == 0 else 0, 'insurance': 10 if i < 6 else 0,
        }
    assert [b['projected'] for b in body['buckets']] == [62, 50, 50] * 2 + [52, 40, 40] * 2
    assert [b['over_budget'] for b in body['buckets']] == [True, False, False] * 4


def test_fleet_without_budget_never_marks_positive_months_over_budget(client, user, auth_headers):
    vehicle = _mk_vehicle(user.id)
    _mk_recurring_tax(user.id, vehicle.id, 30, currency=user.currency)
    body = _fleet_buckets(client, user, auth_headers)
    assert body['monthly_budget'] is None
    assert all(b['projected'] == 30 and b['over_budget'] is False for b in body['buckets'])


def test_incomplete_fleet_forecast_reports_missing_month_and_remaining_known_months(
        client, user, auth_headers, monkeypatch):
    monkeypatch.setattr('app.routes.vehicles.get_rates_cached', lambda app: {})
    user.currency = 'GBP'
    car = _mk_vehicle(user.id, budget=10)
    van = _mk_vehicle(user.id, 'Van')
    _mk_recurring_tax(user.id, car.id, 30)
    _mk_recurring_tax(user.id, van.id, 5000, currency='JPY', recurrence_type='annual')
    body = _fleet_buckets(client, user, auth_headers)
    assert body['converted'] is False and body['rate_status'] == 'missing'
    assert body['unconverted'] == {'JPY': 5000}
    first, *known = body['buckets']
    assert first['projected'] is None and first['over_budget'] is None
    assert first['breakdown'] == {'tax': None, 'insurance': 0, 'parking': 0}
    # A client cannot count these flags as a complete annual comparison.
    assert all(b['projected'] == 30 and b['over_budget'] is True for b in known)


def _mk_recurring_permit(user, vehicle_id, next_due_date, recurrence_type='daily'):
    db.session.add(ParkingEntry(
        user_id=user.id, vehicle_id=vehicle_id, date=next_due_date, amount=PERMIT_CHARGE,
        currency=user.currency or 'GBP', parking_type='permit', recurring=True,
        recurrence_type=recurrence_type, next_due_date=next_due_date))
    db.session.commit()


def _vehicle_with_permit(app, user, next_due_date, recurrence_type='daily'):
    with app.app_context():
        vehicle = _mk_vehicle(user.id)
        _mk_recurring_permit(user, vehicle.id, next_due_date, recurrence_type)
        return vehicle.id


def _parking_by_month(forecast):
    return {bucket['month']: bucket['breakdown']['parking'] for bucket in forecast['buckets']}


def _charges_in(month, first_due, recurrence_type):
    """Permit charges in *month* ('YYYY-MM'): one on each date of the series that starts on *first_due*."""
    year, month_number = (int(part) for part in month.split('-'))
    days_in_month = calendar.monthrange(year, month_number)[1]
    days_since_first_due = [(date(year, month_number, day) - first_due).days for day in range(1, days_in_month + 1)]
    return sum(days >= 0 and days % DAYS_BETWEEN_CHARGES[recurrence_type] == 0 for days in days_since_first_due)


def _expected_parking(forecast, first_due, recurrence_type='daily'):
    return {bucket['month']: PERMIT_CHARGE * _charges_in(bucket['month'], first_due, recurrence_type)
            for bucket in forecast['buckets']}


@pytest.mark.parametrize('url', [VEHICLE_FORECAST_URL, FLEET_FORECAST_URL], ids=['one vehicle', 'fleet'])
def test_a_daily_cost_is_counted_on_every_day_of_the_longest_forecast(app, client, user, auth_headers, url):
    first_due = _first_of_this_month()
    vehicle_id = _vehicle_with_permit(app, user, first_due)

    forecast = client.get(url.format(vehicle_id=vehicle_id, months=LONGEST_FORECAST_MONTHS),
                          headers=auth_headers(user.id)).get_json()

    assert len(forecast['buckets']) == LONGEST_FORECAST_MONTHS
    assert _parking_by_month(forecast) == _expected_parking(forecast, first_due)   # was: nothing after the 500th day


def test_the_audited_window_holds_all_731_daily_charges(app, user):
    with app.app_context():
        vehicle = _mk_vehicle(user.id)
        _mk_recurring_permit(user, vehicle.id, AUDITED_FIRST_DUE)
        forecast = _build_forecast(user, [vehicle], LONGEST_FORECAST_MONTHS, today=AUDITED_DAY)

    parking = _parking_by_month(forecast)
    assert sum(parking.values()) == PERMIT_CHARGE * AUDITED_DAILY_DATES      # was: 500 charges
    assert list(parking)[-1] == AUDITED_LAST_MONTH
    assert parking[AUDITED_LAST_MONTH] == PERMIT_CHARGE * DAYS_IN_NOVEMBER   # was: 0


@pytest.mark.parametrize('recurrence_type, days_overdue', [('daily', 600), ('weekly', 45)])
def test_an_overdue_cost_keeps_its_dates_and_is_forecast_from_this_month(
        app, client, user, auth_headers, recurrence_type, days_overdue):
    first_due = _first_of_this_month() - timedelta(days=days_overdue)
    vehicle_id = _vehicle_with_permit(app, user, first_due, recurrence_type)

    forecast = client.get(VEHICLE_FORECAST_URL.format(vehicle_id=vehicle_id, months=DEFAULT_FORECAST_MONTHS),
                          headers=auth_headers(user.id)).get_json()

    # was, for the daily cost 600 days overdue: 0 in every month
    assert _parking_by_month(forecast) == _expected_parking(forecast, first_due, recurrence_type)


@pytest.mark.parametrize('until_first_due', [
    relativedelta(months=2, days=9),
    relativedelta(months=DEFAULT_FORECAST_MONTHS, days=-1),
    relativedelta(months=DEFAULT_FORECAST_MONTHS),
], ids=['part-way through', 'on its last day', 'the day after it ends'])
def test_a_daily_cost_is_counted_from_its_first_due_date_to_the_end_of_the_forecast(
        app, client, user, auth_headers, until_first_due):
    first_due = _first_of_this_month() + until_first_due
    vehicle_id = _vehicle_with_permit(app, user, first_due)

    forecast = client.get(VEHICLE_FORECAST_URL.format(vehicle_id=vehicle_id, months=DEFAULT_FORECAST_MONTHS),
                          headers=auth_headers(user.id)).get_json()

    assert _parking_by_month(forecast) == _expected_parking(forecast, first_due)


def test_an_overdue_quarterly_cost_falls_in_every_third_month(app, client, user, auth_headers):
    with app.app_context():
        vehicle = _mk_vehicle(user.id)
        _mk_recurring_tax(user.id, vehicle.id, QUARTERLY_TAX, currency=user.currency or 'GBP',
                          recurrence_type='quarterly',
                          next_due_date=_first_of_this_month() - relativedelta(months=MONTHS_OVERDUE))
        vehicle_id = vehicle.id

    forecast = client.get(VEHICLE_FORECAST_URL.format(vehicle_id=vehicle_id, months=DEFAULT_FORECAST_MONTHS),
                          headers=auth_headers(user.id)).get_json()

    # Fourteen months overdue: the fifth quarter after it falls next month.
    taxed_months = [index for index, bucket in enumerate(forecast['buckets']) if bucket['breakdown']['tax']]
    assert taxed_months == [1, 4, 7, 10]
    assert {forecast['buckets'][index]['breakdown']['tax'] for index in taxed_months} == {QUARTERLY_TAX}


def test_a_monthly_cost_due_on_the_31st_is_forecast_in_every_month(app, client, user, auth_headers):
    with app.app_context():
        vehicle = _mk_vehicle(user.id)
        _mk_recurring_tax(user.id, vehicle.id, QUARTERLY_TAX, currency=user.currency or 'GBP',
                          next_due_date=date(2024, 1, 31))
        vehicle_id = vehicle.id

    forecast = client.get(VEHICLE_FORECAST_URL.format(vehicle_id=vehicle_id, months=DEFAULT_FORECAST_MONTHS),
                          headers=auth_headers(user.id)).get_json()

    assert [bucket['breakdown']['tax'] for bucket in forecast['buckets']] == [QUARTERLY_TAX] * DEFAULT_FORECAST_MONTHS


# FIX-177: a premium whose monthly share ends in exactly half a penny rounds up.
def _policy_on(user, vehicle, premium, currency='GBP'):
    db.session.add(InsurancePolicy(
        user_id=user.id, vehicle_id=vehicle.id, provider='Insurer', premium=premium, payment_frequency='annual',
        currency=currency, status='active', start_date=_first_of_this_month() - relativedelta(months=1),
        end_date=_first_of_this_month() + relativedelta(months=18)))
    db.session.commit()


@pytest.mark.parametrize(('premium', 'monthly'), [('100.01', 8.33), ('100.02', 8.34), ('100.03', 8.34)])
def test_a_half_penny_monthly_premium_rounds_up(app, client, user, auth_headers, premium, monthly):
    with app.app_context():
        user.currency = 'GBP'
        vehicle = _mk_vehicle(user.id)
        _policy_on(user, vehicle, premium)
        vehicle_id = vehicle.id

    body = client.get(f'/api/vehicles/{vehicle_id}/forecast', headers=auth_headers(user.id)).get_json()

    assert {bucket['breakdown']['insurance'] for bucket in body['buckets']} == {monthly}


def test_two_such_premiums_go_over_two_budgets_in_every_month(app, client, user, auth_headers):
    with app.app_context():
        user.currency = 'GBP'
        for name in ('A', 'B'):
            _policy_on(user, _mk_vehicle(user.id, name, budget=8.33), '100.02')

    body = client.get('/api/forecast', headers=auth_headers(user.id)).get_json()

    assert {bucket['breakdown']['insurance'] for bucket in body['buckets']} == {16.68}
    assert body['monthly_budget'] == 16.66
    assert all(bucket['over_budget'] for bucket in body['buckets'])
