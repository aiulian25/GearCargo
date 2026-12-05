"""L-1: recurring tax and parking payments keep their day of the month (Jan 31 -> Feb 28 -> Mar 31)."""
from datetime import date

import pytest

import app.services as services
from app import db
from app.models import ParkingEntry, TaxEntry, Vehicle
from app.routes import taxes

TAXES_URL = '/api/taxes'
DAY_OF_THE_RUN = date(2026, 12, 3)
THE_31ST = date(2026, 1, 31)
MONTH_ENDS_AFTER_THE_31ST = [
    date(2026, 2, 28), date(2026, 3, 31), date(2026, 4, 30), date(2026, 5, 31), date(2026, 6, 30),
    date(2026, 7, 31), date(2026, 8, 31), date(2026, 9, 30), date(2026, 10, 31), date(2026, 11, 30),
]
MONTHLY_ROAD_TAX = {'title': 'Road tax', 'tax_type': 'road_tax', 'recurrence_type': 'monthly'}


def add_vehicle(app, user):
    with app.app_context():
        vehicle = Vehicle(user_id=user.id, name='Recurring car')
        db.session.add(vehicle)
        db.session.commit()
        return vehicle.id


def add_series(app, user, model, recurring=True, **fields):
    vehicle_id = add_vehicle(app, user)
    with app.app_context():
        series = model(user_id=user.id, vehicle_id=vehicle_id, amount=30, currency='GBP', recurring=recurring, **fields)
        db.session.add(series)
        db.session.commit()
        return series.id


def run(app, monkeypatch, generator, day):
    monkeypatch.setattr(services, 'utc_today', lambda: day)
    generator(app)


def booked(app, model, series_id, column='date'):
    """One column of the payments the series booked, in date order, and the series' next due date."""
    with app.app_context():
        series = db.session.get(model, series_id)
        rows = model.query.filter(model.vehicle_id == series.vehicle_id, model.id != series_id).order_by(model.date)
        return [getattr(row, column) for row in rows], series.next_due_date


def test_a_monthly_tax_on_the_31st_keeps_its_day(app, user, monkeypatch):
    series_id = add_series(app, user, TaxEntry, date=THE_31ST, **MONTHLY_ROAD_TAX)

    run(app, monkeypatch, services.process_recurring_tax_entries, DAY_OF_THE_RUN)

    assert booked(app, TaxEntry, series_id) == (MONTH_ENDS_AFTER_THE_31ST, date(2026, 12, 31))


def test_the_daily_job_keeps_the_day_from_one_payment_to_the_next(app, user, monkeypatch):
    """The job runs every day and books each payment on its due date, so the day must survive the stored date."""
    series_id = add_series(app, user, TaxEntry, date=THE_31ST, next_due_date=date(2026, 2, 28), **MONTHLY_ROAD_TAX)

    for _ in range(4):
        run(app, monkeypatch, services.process_recurring_tax_entries, booked(app, TaxEntry, series_id)[1])

    assert booked(app, TaxEntry, series_id) == (MONTH_ENDS_AFTER_THE_31ST[:4], date(2026, 6, 30))


def test_a_monthly_parking_permit_keeps_its_day(app, user, monkeypatch):
    series_id = add_series(app, user, ParkingEntry, date=date(2026, 1, 1), permit_expires=THE_31ST,
                           parking_type='permit', title='City permit', recurrence_type='monthly',
                           next_due_date=date(2026, 2, 28))

    run(app, monkeypatch, services.process_recurring_parking_entries, date(2026, 6, 1))

    assert booked(app, ParkingEntry, series_id) == (MONTH_ENDS_AFTER_THE_31ST[:4], date(2026, 6, 30))
    assert booked(app, ParkingEntry, series_id, 'permit_expires')[0] == MONTH_ENDS_AFTER_THE_31ST[1:5]


@pytest.mark.parametrize('start, recurrence_type, day, payments, next_due', [
    (date(2024, 2, 29), 'annual', date(2028, 3, 1),
     [date(2025, 2, 28), date(2026, 2, 28), date(2027, 2, 28), date(2028, 2, 29)], date(2029, 2, 28)),
    (date(2025, 11, 30), 'quarterly', DAY_OF_THE_RUN,
     [date(2026, 2, 28), date(2026, 5, 30), date(2026, 8, 30), date(2026, 11, 30)], date(2027, 2, 28)),
], ids=['annual-from-february-29', 'quarterly-from-november-30'])
def test_longer_frequencies_keep_their_day(app, user, monkeypatch, start, recurrence_type, day, payments, next_due):
    series_id = add_series(app, user, TaxEntry, date=start, title='Road tax', tax_type='road_tax',
                           recurrence_type=recurrence_type)

    run(app, monkeypatch, services.process_recurring_tax_entries, day)

    assert booked(app, TaxEntry, series_id) == (payments, next_due)


def test_a_series_that_already_drifted_returns_to_its_day(app, user, monkeypatch):
    """Stored before the fix: the next due date had already slipped from the 31st to the 28th."""
    series_id = add_series(app, user, TaxEntry, date=THE_31ST, next_due_date=date(2026, 11, 28), **MONTHLY_ROAD_TAX)

    run(app, monkeypatch, services.process_recurring_tax_entries, date(2026, 11, 28))
    assert booked(app, TaxEntry, series_id) == ([], date(2026, 11, 30))

    run(app, monkeypatch, services.process_recurring_tax_entries, date(2026, 11, 30))
    assert booked(app, TaxEntry, series_id) == ([date(2026, 11, 30)], date(2026, 12, 31))


def test_an_explicit_next_due_date_keeps_its_own_day(app, user, monkeypatch):
    series_id = add_series(app, user, TaxEntry, date=THE_31ST, next_due_date=date(2026, 3, 15), **MONTHLY_ROAD_TAX)

    run(app, monkeypatch, services.process_recurring_tax_entries, date(2026, 6, 20))

    assert booked(app, TaxEntry, series_id) == (
        [date(2026, 3, 15), date(2026, 4, 15), date(2026, 5, 15), date(2026, 6, 15)], date(2026, 7, 15))


def test_creating_a_monthly_tax_on_the_31st_schedules_the_31st(app, client, user, auth_headers, monkeypatch):
    monkeypatch.setattr(taxes, 'utc_today', lambda: DAY_OF_THE_RUN)

    response = client.post(TAXES_URL, json={
        'vehicle_id': add_vehicle(app, user), 'tax_type': 'road_tax', 'amount': 30,
        'date': THE_31ST.isoformat(), 'recurring': True, 'recurrence_type': 'monthly',
    }, headers=auth_headers(user.id))

    assert response.status_code == 201, response.data[:200]
    assert response.get_json()['entry']['next_due_date'] == date(2026, 12, 31).isoformat()


def test_turning_a_tax_on_the_31st_into_a_monthly_series_schedules_the_31st(app, client, user, auth_headers,
                                                                            monkeypatch):
    monkeypatch.setattr(services, 'utc_today', lambda: DAY_OF_THE_RUN)
    series_id = add_series(app, user, TaxEntry, recurring=False, date=THE_31ST, title='Road tax', tax_type='road_tax')

    response = client.put(f'{TAXES_URL}/{series_id}', json={'recurring': True, 'recurrence_type': 'monthly'},
                          headers=auth_headers(user.id))

    assert response.status_code == 200, response.data[:200]
    assert response.get_json()['entry']['next_due_date'] == date(2026, 12, 31).isoformat()
