"""A recurring tax paid by instalments is next due one period after the payment, not after its validity.

Every series used to be counted from "valid until". A monthly road tax paid on 2 September 2026 and
valid until 2 August 2027 was given 2 September 2027 as its next payment: nothing was booked for a
year, and nothing reached the monthly expenses.
"""
from datetime import date

import pytest

import app.services as services
from app.models import TaxEntry
from app.routes import taxes
from tests.test_recurrence_day_of_month import MONTHLY_ROAD_TAX, TAXES_URL, add_series, add_vehicle, booked, run

PAYMENT_DAY = date(2026, 9, 2)
VALID_UNTIL = date(2027, 8, 2)
DATE_THE_OLD_RULE_GAVE = date(2027, 9, 2)
FIRST_INSTALMENT_AFTER_THE_PAYMENT = date(2026, 10, 2)
THREE_MONTHS_LATER = date(2026, 12, 8)
INSTALMENTS_MISSED_BY_THEN = [FIRST_INSTALMENT_AFTER_THE_PAYMENT, date(2026, 11, 2), date(2026, 12, 2)]
NEXT_INSTALMENT_BY_THEN = date(2027, 1, 2)
ROAD_TAX = {'title': 'Road tax', 'tax_type': 'road_tax'}
CREATED = 201


def _record_monthly_tax(app, client, user, auth_headers, valid_until):
    return client.post(TAXES_URL, headers=auth_headers(user.id), json={
        'vehicle_id': add_vehicle(app, user), 'tax_type': 'road_tax', 'amount': 24.09,
        'date': PAYMENT_DAY.isoformat(), 'valid_until': valid_until.isoformat(),
        'recurring': True, 'recurrence_type': 'monthly',
    })


@pytest.mark.parametrize('recorded_on, next_due', [
    pytest.param(PAYMENT_DAY, FIRST_INSTALMENT_AFTER_THE_PAYMENT, id='recorded on the day it was paid'),
    pytest.param(THREE_MONTHS_LATER, NEXT_INSTALMENT_BY_THEN, id='recorded three months later'),
])
def test_a_monthly_tax_valid_for_a_year_is_next_due_a_month_after_a_payment(
        app, client, user, auth_headers, monkeypatch, recorded_on, next_due):
    monkeypatch.setattr(taxes, 'utc_today', lambda: recorded_on)

    response = _record_monthly_tax(app, client, user, auth_headers, VALID_UNTIL)

    assert response.status_code == CREATED, response.data[:200]
    assert response.get_json()['entry']['next_due_date'] == next_due.isoformat()


def test_making_a_tax_recurring_counts_its_instalments_from_the_payment(app, client, user, auth_headers, monkeypatch):
    tax_id = add_series(app, user, TaxEntry, recurring=False, date=PAYMENT_DAY, due_date=VALID_UNTIL, **ROAD_TAX)
    monkeypatch.setattr(services, 'utc_today', lambda: THREE_MONTHS_LATER)

    response = client.put(f'{TAXES_URL}/{tax_id}', headers=auth_headers(user.id),
                          json={'recurring': True, 'recurrence_type': 'monthly'})

    assert response.get_json()['entry']['next_due_date'] == NEXT_INSTALMENT_BY_THEN.isoformat()


def test_an_instalment_series_on_the_31st_keeps_its_day(app, user, monkeypatch):
    series_id = add_series(app, user, TaxEntry, date=date(2026, 1, 31), due_date=date(2026, 12, 15),
                           next_due_date=date(2026, 2, 28), **MONTHLY_ROAD_TAX)

    run(app, monkeypatch, services.process_recurring_tax_entries, date(2026, 5, 1))

    assert booked(app, TaxEntry, series_id) == (
        [date(2026, 2, 28), date(2026, 3, 31), date(2026, 4, 30)], date(2026, 5, 31))


def test_a_series_the_old_rule_left_waiting_books_the_instalments_it_missed(app, user, monkeypatch):
    series_id = add_series(app, user, TaxEntry, date=PAYMENT_DAY, due_date=VALID_UNTIL,
                           next_due_date=DATE_THE_OLD_RULE_GAVE, **MONTHLY_ROAD_TAX)

    run(app, monkeypatch, services.process_recurring_tax_entries, THREE_MONTHS_LATER)
    after_the_first_run = booked(app, TaxEntry, series_id)
    run(app, monkeypatch, services.process_recurring_tax_entries, THREE_MONTHS_LATER)

    assert after_the_first_run == (INSTALMENTS_MISSED_BY_THEN, NEXT_INSTALMENT_BY_THEN)
    assert booked(app, TaxEntry, series_id) == after_the_first_run
    series_amount = 30  # add_series
    assert booked(app, TaxEntry, series_id, 'amount')[0] == [series_amount] * len(INSTALMENTS_MISSED_BY_THEN)


@pytest.mark.parametrize('payment_day, valid_until, recurrence_type, next_due, day_of_the_run', [
    pytest.param(date(2025, 9, 2), date(2026, 8, 2), 'monthly', date(2026, 9, 2), date(2026, 8, 15),
                 id='running past a validity that has ended'),
    pytest.param(PAYMENT_DAY, date(2027, 9, 2), 'annual', date(2028, 9, 2), THREE_MONTHS_LATER,
                 id='valid for one period and not recorded as paid'),
    pytest.param(PAYMENT_DAY, VALID_UNTIL, 'monthly', date(2027, 3, 15), THREE_MONTHS_LATER,
                 id='given a next date of its own'),
])
def test_a_series_the_old_rule_did_not_leave_waiting_keeps_its_next_date(
        app, user, monkeypatch, payment_day, valid_until, recurrence_type, next_due, day_of_the_run):
    series_id = add_series(app, user, TaxEntry, date=payment_day, due_date=valid_until,
                           next_due_date=next_due, recurrence_type=recurrence_type, **ROAD_TAX)

    run(app, monkeypatch, services.process_recurring_tax_entries, day_of_the_run)

    assert booked(app, TaxEntry, series_id) == ([], next_due)
