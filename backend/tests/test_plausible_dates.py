"""L-3: records take dates from 1900-01-01 to 50 years ahead, and statistics never walk the instalments
of a stored policy from year 1."""
from datetime import date, timedelta

import pytest
from dateutil.relativedelta import relativedelta

import app.services.expense_ledger as expense_ledger
import app.utils.entryparse as entryparse
from app import db
from app.models import InsurancePolicy, TaxEntry, Vehicle
from app.services.domain_validation import validate_field

TODAY = date(2026, 12, 3)
LATEST = TODAY + relativedelta(years=50)
INVALID_DATE_KEY = 'validation.invalidDate'
TAXES_URL = '/api/taxes'
INSURANCE_URL = '/api/insurance'
PARKING_URL = '/api/parking'
MONTHLY_PREMIUM = 10
MONTHS_SINCE_1900 = (TODAY.year - 1900 + 1) * 12


@pytest.fixture(autouse=True)
def pinned_today(monkeypatch):
    monkeypatch.setattr(entryparse, 'utc_today', lambda: TODAY)
    monkeypatch.setattr(expense_ledger, 'utc_today', lambda: TODAY)


def add_vehicle(app, user):
    with app.app_context():
        vehicle = Vehicle(user_id=user.id, name='Dated car')
        db.session.add(vehicle)
        db.session.commit()
        return vehicle.id


def post_tax(client, user, auth_headers, vehicle_id, day):
    return client.post(TAXES_URL, headers=auth_headers(user.id),
                       json={'vehicle_id': vehicle_id, 'tax_type': 'road_tax', 'amount': 1, 'date': day})


@pytest.mark.parametrize('day', ['0001-01-01', '1899-12-31', (LATEST + timedelta(days=1)).isoformat(), '9999-12-31'])
def test_an_expense_dated_outside_the_range_is_refused(app, client, user, auth_headers, day):
    response = post_tax(client, user, auth_headers, add_vehicle(app, user), day)

    assert response.status_code == 400, response.get_json()
    assert response.get_json()['message_key'] == INVALID_DATE_KEY
    assert response.get_json()['field'] == 'date'


def test_a_date_the_route_stores_under_another_name_is_checked_before_saving(app, client, user, auth_headers):
    response = client.post(TAXES_URL, headers=auth_headers(user.id), json={
        'vehicle_id': add_vehicle(app, user), 'tax_type': 'road_tax', 'amount': 1, 'date': '2026-03-01',
        'valid_until': '0001-01-01'})

    assert response.status_code == 400, response.get_json()
    assert response.get_json()['field'] == 'due_date'


@pytest.mark.parametrize('day', ['1900-01-01', LATEST.isoformat()])
def test_the_first_and_last_plausible_dates_are_accepted(app, client, user, auth_headers, day):
    assert post_tax(client, user, auth_headers, add_vehicle(app, user), day).status_code == 201


@pytest.mark.parametrize('start_date, end_date, field', [
    ('0001-01-01', '2026-12-31', 'start_date'),
    ('2026-01-01', '9999-12-31', 'end_date'),
])
def test_an_insurance_policy_from_year_one_or_to_9999_is_refused(app, client, user, auth_headers,
                                                                 start_date, end_date, field):
    response = client.post(INSURANCE_URL, headers=auth_headers(user.id), json={
        'vehicle_id': add_vehicle(app, user), 'provider': 'Old insurer', 'premium': MONTHLY_PREMIUM,
        'payment_frequency': 'monthly', 'start_date': start_date, 'end_date': end_date})

    assert response.status_code == 400, response.get_json()
    assert response.get_json()['field'] == field


@pytest.mark.parametrize('start_time, status', [('0001-01-01T10:00:00', 400), ('2026-03-01T10:00:00Z', 201)],
                         ids=['year-one', 'with-time-zone'])
def test_a_parking_time_is_checked_by_its_date(app, client, user, auth_headers, start_time, status):
    response = client.post(PARKING_URL, headers=auth_headers(user.id), json={
        'vehicle_id': add_vehicle(app, user), 'date': '2026-03-01', 'amount': 5, 'parking_type': 'hourly',
        'location': 'Centre', 'start_time': start_time})

    assert response.status_code == status, response.get_json()


def test_backups_and_the_repair_scan_keep_historical_dates():
    assert validate_field(TaxEntry, 'date', '0001-01-01', exact=True) == date(1, 1, 1)


def test_statistics_count_no_instalment_before_1900(app, user):
    """Policies stored before the check, or restored from a backup, start in year 1."""
    vehicle_id = add_vehicle(app, user)
    with app.app_context():
        db.session.add_all(InsurancePolicy(
            user_id=user.id, vehicle_id=vehicle_id, provider=f'Old insurer {index}', premium=MONTHLY_PREMIUM,
            currency='GBP', payment_frequency='monthly', start_date=date(1, 1, 1), end_date=date(9999, 12, 31))
            for index in range(3))
        db.session.commit()

        summary = expense_ledger.summarize_expenses([vehicle_id], 'GBP', {})

    assert summary['entry_counts']['insurance'] == 3 * MONTHS_SINCE_1900
    assert summary['insurance_estimate'] == 3 * MONTHS_SINCE_1900 * MONTHLY_PREMIUM
