"""A paid recurring tax is due again the day its validity ends, not one period after that day.

A road tax paid on 2 September 2026, valid until 2 September 2027 and recurring yearly was given
2 September 2028 as its next payment, so the 2027 renewal was never booked and never reminded.
On an unpaid tax the same field is the day that payment itself is due, and the next one stays a
period after it.
"""
from datetime import date

import pytest

import app.services as services
from app.models import TaxEntry
from app.routes import taxes
from tests.test_recurrence_day_of_month import TAXES_URL, add_series, add_vehicle, booked, run

PAYMENT_DAY = date(2026, 9, 2)
A_YEAR_AFTER_THE_PAYMENT = date(2027, 9, 2)
DATE_THE_OLD_RULE_GAVE = date(2028, 9, 2)
THREE_MONTHS_LATER = date(2026, 12, 8)
YEARLY_ROAD_TAX = {'title': 'Road tax', 'tax_type': 'road_tax', 'recurrence_type': 'annual'}
CREATED = 201


def _record_tax(app, client, user, auth_headers, **fields):
    return client.post(TAXES_URL, headers=auth_headers(user.id), json={
        'vehicle_id': add_vehicle(app, user), 'tax_type': 'road_tax', 'amount': 195,
        'date': PAYMENT_DAY.isoformat(), 'recurring': True, **fields,
    })


@pytest.mark.parametrize('recurrence_type, valid_until', [
    pytest.param('annual', A_YEAR_AFTER_THE_PAYMENT, id='yearly, valid for a year'),
    pytest.param('annual', date(2027, 8, 31), id='yearly, valid for a little less'),
    pytest.param('monthly', date(2026, 10, 2), id='monthly, valid for a month'),
])
def test_a_paid_tax_is_next_due_the_day_its_validity_ends(
        app, client, user, auth_headers, monkeypatch, recurrence_type, valid_until):
    monkeypatch.setattr(taxes, 'utc_today', lambda: PAYMENT_DAY)

    response = _record_tax(app, client, user, auth_headers,
                           recurrence_type=recurrence_type, valid_until=valid_until.isoformat())

    assert response.status_code == CREATED, response.data[:200]
    assert response.get_json()['entry']['next_due_date'] == valid_until.isoformat()


def test_an_unpaid_tax_is_next_due_one_period_after_its_own_due_date(app, client, user, auth_headers, monkeypatch):
    monkeypatch.setattr(taxes, 'utc_today', lambda: PAYMENT_DAY)
    due_in_two_weeks = date(2026, 9, 16)

    response = _record_tax(app, client, user, auth_headers, status='pending',
                           recurrence_type='monthly', valid_until=due_in_two_weeks.isoformat())

    assert response.status_code == CREATED, response.data[:200]
    assert response.get_json()['entry']['next_due_date'] == date(2026, 10, 16).isoformat()


def test_a_validity_that_has_already_ended_schedules_the_first_payment_still_to_come(
        app, client, user, auth_headers, monkeypatch):
    monkeypatch.setattr(taxes, 'utc_today', lambda: date(2027, 12, 8))

    response = _record_tax(app, client, user, auth_headers,
                           recurrence_type='annual', valid_until=A_YEAR_AFTER_THE_PAYMENT.isoformat())

    assert response.status_code == CREATED, response.data[:200]
    assert response.get_json()['entry']['next_due_date'] == DATE_THE_OLD_RULE_GAVE.isoformat()


def test_making_a_paid_tax_recurring_makes_it_due_the_day_its_validity_ends(
        app, client, user, auth_headers, monkeypatch):
    tax_id = add_series(app, user, TaxEntry, recurring=False, date=PAYMENT_DAY, status='paid',
                        due_date=A_YEAR_AFTER_THE_PAYMENT, title='Road tax', tax_type='road_tax')
    monkeypatch.setattr(services, 'utc_today', lambda: THREE_MONTHS_LATER)

    response = client.put(f'{TAXES_URL}/{tax_id}', headers=auth_headers(user.id),
                          json={'recurring': True, 'recurrence_type': 'annual'})

    assert response.get_json()['entry']['next_due_date'] == A_YEAR_AFTER_THE_PAYMENT.isoformat()


def test_the_renewal_is_booked_on_the_day_the_validity_ends_and_the_series_keeps_that_day(app, user, monkeypatch):
    validity_ends = date(2027, 8, 31)
    series_id = add_series(app, user, TaxEntry, date=PAYMENT_DAY, due_date=validity_ends,
                           next_due_date=validity_ends, **YEARLY_ROAD_TAX)

    run(app, monkeypatch, services.process_recurring_tax_entries, validity_ends)

    assert booked(app, TaxEntry, series_id) == ([validity_ends], date(2028, 8, 31))


def test_a_tax_recorded_as_paid_and_left_a_period_late_is_due_when_its_validity_ends(app, user, monkeypatch):
    series_id = add_series(app, user, TaxEntry, date=PAYMENT_DAY, paid_date=PAYMENT_DAY, status='paid',
                           due_date=A_YEAR_AFTER_THE_PAYMENT, next_due_date=DATE_THE_OLD_RULE_GAVE,
                           **YEARLY_ROAD_TAX)

    run(app, monkeypatch, services.process_recurring_tax_entries, THREE_MONTHS_LATER)

    assert booked(app, TaxEntry, series_id) == ([], A_YEAR_AFTER_THE_PAYMENT)


@pytest.mark.parametrize('status, paid_date', [
    pytest.param('paid', date(2026, 9, 5), id='marked paid on a later day'),
    pytest.param('pending', None, id='still unpaid'),
])
def test_a_tax_whose_date_may_be_its_own_due_date_keeps_its_next_date(app, user, monkeypatch, status, paid_date):
    series_id = add_series(app, user, TaxEntry, date=PAYMENT_DAY, paid_date=paid_date, status=status,
                           due_date=A_YEAR_AFTER_THE_PAYMENT, next_due_date=DATE_THE_OLD_RULE_GAVE,
                           **YEARLY_ROAD_TAX)

    run(app, monkeypatch, services.process_recurring_tax_entries, THREE_MONTHS_LATER)

    assert booked(app, TaxEntry, series_id) == ([], DATE_THE_OLD_RULE_GAVE)
