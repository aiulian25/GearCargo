"""Regression tests for R4-02: the weekly and monthly e-mail summaries queried
columns that do not exist on the models, so every report e-mail has silently
failed since the feature shipped.

  * ``Vehicle.is_active``    -> the column is ``archived`` (models/vehicle.py)
  * ``FuelEntry.total_cost`` -> the column is ``total_price`` (models/fuel.py)
  * ``Entry.cost``           -> the column is ``amount``; ``cost`` exists only as
                               a ``to_dict`` alias (models/entry.py)

``send_weekly_reports`` / ``send_monthly_reports`` catch per user and log, so the
breakage was invisible in production. These tests call the summary builders
directly so a regression fails loudly.

Also pinned here:
  * totals are converted into the user's display currency before being summed
    (F1/F28), instead of adding EUR to GBP as if identical;
  * the monthly builder always returns a (summary, breakdown) TUPLE — its caller
    unpacks two values, so the "user vanished" path must not return a bare dict.
"""

from datetime import date, timedelta

import pytest
from flask import render_template_string
from sqlalchemy import null

from app import db
from app.models import FuelEntry, ServiceEntry, User, Vehicle
from app.services.email_service import (
    APPROXIMATE_TOTALS_NOTE,
    MONTHLY_REPORT_TEMPLATE,
    WEEKLY_REPORT_TEMPLATE,
    get_user_monthly_summary,
    get_user_weekly_summary,
)
from app.utils.timeutils import utc_today


def _make_user(email, currency='GBP'):
    user = User(username=email.split('@')[0], email=email, is_active=True,
                currency=currency, distance_unit='km')
    user.set_password('StrongPass123!')
    db.session.add(user)
    db.session.commit()
    return user


def _seed(user, entry_currency='GBP', entry_date=None):
    """One active vehicle (with a 40 fuel + 100 service entry) and one ARCHIVED
    vehicle that must be excluded from every figure."""
    active = Vehicle(user_id=user.id, name='Daily', make='VW', model='Golf')
    archived = Vehicle(user_id=user.id, name='Old', make='Ford', model='Focus',
                       archived=True)
    db.session.add_all([active, archived])
    db.session.commit()

    today = entry_date or utc_today()
    db.session.add_all([
        FuelEntry(user_id=user.id, vehicle_id=active.id, date=today,
                  amount=40, total_price=40, liters=30, currency=entry_currency),
        ServiceEntry(user_id=user.id, vehicle_id=active.id, date=today,
                     amount=100, service_type='oil_change', currency=entry_currency),
        # On the archived vehicle — must never reach a total.
        FuelEntry(user_id=user.id, vehicle_id=archived.id, date=today,
                  amount=999, total_price=999, liters=99, currency=entry_currency),
    ])
    db.session.commit()
    return active, archived


def test_weekly_summary_uses_real_columns(app):
    with app.app_context():
        user = _make_user('weekly@example.com')
        _seed(user)

        summary = get_user_weekly_summary(user.id)

        assert summary['total_vehicles'] == 1        # archived one excluded
        assert summary['fuel_entries'] == 1
        assert summary['fuel_spent'] == '40.00'      # total_price, not total_cost
        assert summary['services'] == 1
        assert summary['distance_unit'] == 'km'
        # The template renders "{{ currency }}{{ amount }}" — it needs the SYMBOL,
        # the way the monthly summary already provided it.
        assert summary['currency'] == '£'
        assert summary['totals_note'] == ''


def test_monthly_summary_uses_real_columns(app):
    with app.app_context():
        user = _make_user('monthly@example.com')
        _seed(user)
        today = utc_today()

        summary, vehicles = get_user_monthly_summary(user.id, today.month, today.year)

        assert summary['fuel_total'] == '40.00'
        assert summary['services_total'] == '100.00'
        assert summary['grand_total'] == '140.00'
        assert summary['currency'] == '£'

        assert len(vehicles) == 1                    # archived one excluded
        assert vehicles[0]['name'] == 'Daily'
        assert vehicles[0]['fuel'] == '40.00'
        assert vehicles[0]['service'] == '100.00'
        assert vehicles[0]['total'] == '140.00'


def test_monthly_summary_always_returns_a_tuple(app):
    """send_monthly_reports does `summary, vehicles = ...` — a bare dict on the
    missing-user path would raise ValueError inside the scheduled job."""
    with app.app_context():
        today = utc_today()
        summary, vehicles = get_user_monthly_summary(999999, today.month, today.year)
        assert summary == {}
        assert vehicles == []


def test_totals_are_converted_into_the_display_currency(app, monkeypatch):
    """F1/F28: amounts logged in another currency are converted before summing,
    not added as if identical."""
    import app.services.currency as currency_module

    # EUR is the pivot base, so 1 EUR = 0.5 GBP under these rates.
    monkeypatch.setattr(currency_module, 'get_rates_cached', lambda _app: {'GBP': 0.5})

    with app.app_context():
        user = _make_user('fx@example.com', currency='GBP')
        _seed(user, entry_currency='EUR')
        today = utc_today()

        weekly = get_user_weekly_summary(user.id)
        assert weekly['fuel_spent'] == '20.00'       # 40 EUR -> 20 GBP

        summary, vehicles = get_user_monthly_summary(user.id, today.month, today.year)
        assert summary['fuel_total'] == '20.00'
        assert summary['services_total'] == '50.00'  # 100 EUR -> 50 GBP
        assert summary['grand_total'] == '70.00'
        assert vehicles[0]['total'] == '70.00'


def test_an_amount_with_no_currency_is_left_out_and_the_report_says_so(app, monkeypatch):
    """A legacy restore stores no currency. Counted as euros, it was converted into the totals."""
    import app.services.currency as currency_module

    monkeypatch.setattr(currency_module, 'get_rates_cached', lambda _app: {'GBP': 0.5})

    with app.app_context():
        user = _make_user('unlabelled@example.com', currency='GBP')
        active, _archived = _seed(user)
        today = utc_today()
        # An explicit SQL NULL: a plain None would take the owner's currency from the column default.
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=active.id, date=today,
                                 amount=60, total_price=60, liters=45, currency=null()))
        db.session.commit()

        weekly = get_user_weekly_summary(user.id)
        monthly, _vehicles = get_user_monthly_summary(user.id, today.month, today.year)

        assert weekly['fuel_spent'] == '40.00'
        assert (monthly['fuel_total'], monthly['grand_total']) == ('40.00', '140.00')
        assert weekly['totals_note'] == monthly['totals_note'] == APPROXIMATE_TOTALS_NOTE
        assert APPROXIMATE_TOTALS_NOTE in render_template_string(WEEKLY_REPORT_TEMPLATE, summary=weekly)
        assert APPROXIMATE_TOTALS_NOTE in render_template_string(MONTHLY_REPORT_TEMPLATE, summary=monthly)


@pytest.mark.parametrize('status, phrase', [
    ('fresh', 'recent exchange rates'),
    ('stale', 'outdated exchange rates'),
    ('fallback', 'fallback exchange rates'),
])
def test_email_uses_one_labelled_snapshot_per_report(app, monkeypatch, status, phrase):
    from app.services.exchange_rates import RateSnapshot

    calls = []

    def rates_for(app):
        calls.append(app)
        return RateSnapshot(rates={'GBP': .5}, status=status,
                            fetched_at=None if status == 'fallback' else 1700000000)

    monkeypatch.setattr('app.services.currency.get_rates_cached', rates_for)
    with app.app_context():
        user = _make_user('snapshot@example.com')
        vehicle, _ = _seed(user, entry_currency='EUR')
        today = utc_today()
        # Two half-penny conversions must round per entry, just like the ledger.
        for _ in range(2):
            db.session.add(FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=today,
                                     amount=.01, total_price=.01, liters=1, currency='EUR'))
        db.session.commit()
        monthly, vehicles = get_user_monthly_summary(user.id, today.month, today.year)
        assert calls == [app]
        assert monthly['grand_total'] == vehicles[0]['total'] == '70.02'
        assert phrase in render_template_string(MONTHLY_REPORT_TEMPLATE, summary=monthly)
        weekly = get_user_weekly_summary(user.id)
        assert calls == [app, app]
        assert weekly['fuel_spent'] == '20.02'
        assert phrase in render_template_string(WEEKLY_REPORT_TEMPLATE, summary=weekly)


def test_unavailable_rate_excludes_amount_and_flags_whole_email(app, monkeypatch):
    monkeypatch.setattr('app.services.currency.get_rates_cached', lambda _: {'GBP': .5})
    with app.app_context():
        user = _make_user('missing@example.com')
        vehicle, _ = _seed(user, entry_currency='EUR')
        today = utc_today()
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=today,
                                 amount=7000, total_price=7000, liters=45, currency='JPY'))
        db.session.commit()
        weekly = get_user_weekly_summary(user.id)
        monthly, vehicles = get_user_monthly_summary(user.id, today.month, today.year)
        assert weekly['fuel_spent'] == monthly['fuel_total'] == '20.00'
        assert monthly['grand_total'] == vehicles[0]['total'] == '70.00'
        assert weekly['totals_note'] == monthly['totals_note']
        assert 'Partial totals' in weekly['totals_note']
        assert 'excluded' in monthly['totals_note']


def test_same_currency_skips_the_rate_lookup(app, monkeypatch):
    """The common single-currency case must not make the scheduled job reach for
    live FX rates (an outbound call it does not need)."""
    import app.services.currency as currency_module

    def _boom(_app):
        raise AssertionError('rates fetched for a single-currency summary')

    monkeypatch.setattr(currency_module, 'get_rates_cached', _boom)

    with app.app_context():
        user = _make_user('nofx@example.com', currency='GBP')
        vehicle, _ = _seed(user, entry_currency='GBP')
        today = utc_today()
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=today,
                                 amount=100, total_price=0, liters=20, currency='JPY'))
        db.session.commit()
        assert get_user_weekly_summary(user.id)['fuel_spent'] == '40.00'
        monthly, _ = get_user_monthly_summary(user.id, today.month, today.year)
        assert monthly['grand_total'] == '140.00'
        assert monthly['totals_note'] == ''


def test_unknown_currency_code_is_not_shown_as_pounds(app):
    """A code with no symbol in the table renders as the code, never as '£' —
    labelling a CHF total with a pound sign is worse than showing 'CHF'."""
    with app.app_context():
        user = _make_user('chf@example.com', currency='CHF')
        _seed(user, entry_currency='CHF')
        today = utc_today()

        assert get_user_weekly_summary(user.id)['currency'].strip() == 'CHF'
        summary, _ = get_user_monthly_summary(user.id, today.month, today.year)
        assert summary['currency'].strip() == 'CHF'


def test_monthly_report_job_renders_an_email_with_the_totals(app, monkeypatch):
    """End-to-end: the scheduled job unpacks the tuple, builds its insights and
    renders a report whose numbers and currency symbol reach the template.

    This is the user-visible failure — the job caught the exception per user and
    logged it, so no monthly report has ever been delivered.
    """
    from app.services import send_monthly_reports
    from app.services.email_service import EmailService

    sent = {}

    def _capture(to, subject, content_html, reply_to=None, unsubscribe_url=None, link_domain=None):
        sent['to'] = to
        sent['subject'] = subject
        sent['html'] = content_html
        return True

    monkeypatch.setattr(EmailService, 'send_email', staticmethod(_capture))

    with app.app_context():
        app.config['MAIL_ENABLED'] = True
        user = _make_user('report-job@example.com')
        user.monthly_report_enabled = True
        # The job always reports on the month that just ENDED, so seed there.
        last_month_day = utc_today().replace(day=1) - timedelta(days=1)
        _seed(user, entry_date=last_month_day)
        db.session.commit()

        send_monthly_reports(app)

    assert sent, 'the monthly report job produced no e-mail'
    assert sent['to'] == 'report-job@example.com'
    assert '£140.00' in sent['html']      # grand total, with the currency symbol
    assert 'Daily' in sent['html']        # the per-vehicle breakdown row
    assert 'Old' not in sent['html']      # the archived vehicle is excluded
    assert APPROXIMATE_TOTALS_NOTE not in sent['html']


# FIX-059: each vehicle's row sums the same costs as the grand total, so the ranking names the right vehicle.
def _monthly_report_html(app, monkeypatch, seed):
    from app.services import send_monthly_reports
    from app.services.email_service import EmailService
    from app.models import RepairEntry
    sent = {}
    monkeypatch.setattr(EmailService, 'send_email', staticmethod(
        lambda to, subject, content_html, reply_to=None, unsubscribe_url=None, link_domain=None: sent.setdefault('html', content_html) or True))
    with app.app_context():
        app.config['MAIL_ENABLED'] = True
        user = _make_user('ranking@example.com')
        user.monthly_report_enabled = True
        day = utc_today().replace(day=1) - timedelta(days=1)
        vehicles = {name: Vehicle(user_id=user.id, name=name, archived=name == 'Parked') for name in ('Alpha', 'Bravo', 'Parked')}
        db.session.add_all(vehicles.values()); db.session.commit()
        def fuel(name, amount):
            db.session.add(FuelEntry(user_id=user.id, vehicle_id=vehicles[name].id, date=day, amount=amount, total_price=amount, liters=10, currency='GBP'))
        def repair(name, amount):
            db.session.add(RepairEntry(user_id=user.id, vehicle_id=vehicles[name].id, date=day, amount=amount, description='Repair', currency='GBP'))
        def service(name, amount):
            db.session.add(ServiceEntry(user_id=user.id, vehicle_id=vehicles[name].id, date=day, amount=amount, service_type='oil_change', currency='GBP'))
        seed(fuel, repair, service)
        db.session.commit()
        send_monthly_reports(app)
    return sent['html']


def test_a_repair_counts_toward_its_vehicle_and_decides_the_ranking(app, monkeypatch):
    def seed(fuel, repair, service):
        fuel('Alpha', 100); fuel('Bravo', 10); repair('Bravo', 500); fuel('Parked', 800)

    html = _monthly_report_html(app, monkeypatch, seed)

    assert '£610.00' in html
    assert 'Bravo was your most expensive vehicle' in html
    assert '£510.00' in html and '£100.00' in html
    assert 'Parked' not in html


def test_a_vehicle_with_only_a_repair_is_listed_and_ranked(app, monkeypatch):
    def seed(fuel, repair, service):
        fuel('Alpha', 100); repair('Bravo', 500)

    html = _monthly_report_html(app, monkeypatch, seed)

    assert '£600.00' in html
    assert 'Bravo was your most expensive vehicle' in html


def test_a_credit_lowers_its_vehicle_and_the_rows_add_up_to_the_total(app, monkeypatch):
    def seed(fuel, repair, service):
        fuel('Alpha', 100); fuel('Bravo', 10); repair('Bravo', 500); service('Bravo', -150)

    html = _monthly_report_html(app, monkeypatch, seed)

    assert '£460.00' in html
    assert '£360.00' in html
    assert 'Bravo was your most expensive vehicle' in html


# FIX-060: the weekly summary ends on the day it is labelled with. FIX-196: distances in one unit.
def _weekly_account(unit='km'):
    user = _make_user(f'weekly-{unit}-{utc_today().isoformat()}@example.com')
    user.distance_unit = unit
    db.session.commit()
    return user


def _car(user, unit='km', name='Car'):
    vehicle = Vehicle(user_id=user.id, name=name, distance_unit=unit)
    db.session.add(vehicle); db.session.commit()
    return vehicle


def _fill(user, vehicle, days_from_today, odometer, price=None):
    db.session.add(FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today() + timedelta(days=days_from_today),
                             odometer=odometer, liters=10, amount=price, total_price=price, currency='GBP'))
    db.session.commit()


def test_a_fill_and_a_service_booked_after_today_are_left_out(app):
    with app.app_context():
        user = _weekly_account()
        car = _car(user)
        _fill(user, car, -8, 100)
        _fill(user, car, 0, 150, price=50)
        before = get_user_weekly_summary(user.id)
        _fill(user, car, 1, 210, price=60)
        db.session.add(ServiceEntry(user_id=user.id, vehicle_id=car.id, date=utc_today() + timedelta(days=1),
                                    amount=80, service_type='oil_change', currency='GBP'))
        db.session.commit()

        after = get_user_weekly_summary(user.id)

    assert (before['fuel_entries'], before['fuel_spent'], before['services'], before['distance']) == (1, '50.00', 0, '50')
    assert (after['fuel_entries'], after['fuel_spent'], after['services'], after['distance']) == (1, '50.00', 0, '50')


@pytest.mark.parametrize(('days_from_today', 'counted'), [(-8, False), (-7, True), (0, True), (1, False)])
def test_the_window_runs_from_seven_days_ago_to_today(app, days_from_today, counted):
    with app.app_context():
        user = _weekly_account()
        _fill(user, _car(user), days_from_today, None, price=10)

        assert get_user_weekly_summary(user.id)['fuel_entries'] == int(counted)


def test_the_highest_reading_of_a_day_is_the_latest(app):
    with app.app_context():
        user = _weekly_account()
        car = _car(user)
        _fill(user, car, -8, 100)
        _fill(user, car, 0, 150)
        _fill(user, car, 0, 125)

        assert get_user_weekly_summary(user.id)['distance'] == '50'


@pytest.mark.parametrize(('account_unit', 'expected'), [('km', '261'), ('miles', '162')])
def test_kilometres_and_miles_are_converted_before_adding(app, account_unit, expected):
    with app.app_context():
        user = _weekly_account(account_unit)
        for unit in ('km', 'miles'):
            car = _car(user, unit, name=unit)
            _fill(user, car, -8, 100)
            _fill(user, car, -1, 200)

        summary = get_user_weekly_summary(user.id)

    assert (summary['distance'], summary['distance_unit']) == (expected, account_unit)


def test_a_reading_of_zero_counts_as_the_start(app):
    with app.app_context():
        user = _weekly_account()
        car = _car(user)
        _fill(user, car, -8, 0)
        _fill(user, car, -1, 80)

        assert get_user_weekly_summary(user.id)['distance'] == '80'


def test_a_vehicle_without_a_reading_before_the_week_adds_nothing(app):
    with app.app_context():
        user = _weekly_account()
        car = _car(user)
        _fill(user, car, -3, 500)

        assert get_user_weekly_summary(user.id)['distance'] == '0'
