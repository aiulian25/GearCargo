"""F05-C. Reports must reflect the stored expense once and disclose partial costs."""
from datetime import date, timedelta
from io import BytesIO
import re

from flask import render_template_string
from pypdf import PdfReader

from app import db
from app.models import ChargingEntry, FuelEntry, User, Vehicle
from app.services.charging_summary import charging_summaries
from app.services.email_service import (
    MONTHLY_REPORT_TEMPLATE, WEEKLY_REPORT_TEMPLATE, get_user_monthly_summary, get_user_weekly_summary,
)
from app.utils.timeutils import utc_today
from tests.benchmark_api import sql_meter
from tests.test_charging import create, edit, garage
from tests.test_mutation_retries import operation
from tests.test_report_shares import _create_share, public_pdf


def test_charging_report_uses_one_current_bill_per_session(client, garage, user, auth_headers, monkeypatch):
    monkeypatch.setattr('app.services.currency.get_rates_cached', lambda _: {'GBP': 0.5})
    headers, vehicle, url = garage
    other = Vehicle(user_id=user.id, name='Other car')
    db.session.add(other)
    db.session.commit()
    april = dict(period='custom', year=2025, month=4)
    may = dict(april, month=5)
    share = _create_share(client, user.id, auth_headers, **april)

    def preview(period):
        reply = client.post('/api/reports/preview', headers=headers, json=period)
        assert reply.status_code == 200
        return reply.json

    row = create(client, garage, date='2025-04-30', tariff_per_kwh='0.25', fixed_fee='1.50',
                 notes='PrivateNote', site_name='PrivateSite')
    assert preview(april)['totals']['charging'] == 6.50
    row = edit(client, garage, row, billed_total='6.20')
    create(client, garage, date='2025-05-01', billed_total=99)
    create(client, garage, date='2025-04-30', billed_total=0, currency='JPY')
    for _ in range(2):
        create(client, garage, date='2025-04-30', billed_total='0.01', currency='EUR')
    known = preview(april)
    assert known['totals']['charging'] == known['totals']['grand_total'] == 6.22
    assert known['cost_complete'] and known['charging_converted'] and known['unpriced_count'] == 0
    assert known['entry_counts']['charging'] == 4
    assert preview(may)['totals']['grand_total'] == 99
    assert preview(dict(period='year', year=2025))['totals']['grand_total'] == 105.22

    create(client, garage, date='2025-04-30', fixed_fee=1)
    partial = preview(april)
    assert partial['converted'] and not partial['cost_complete'] and partial['unconverted'] == {}
    create(client, garage, date='2025-04-30', billed_total=9, currency='JPY')
    summary = preview(april)
    public = client.get(f"/api/reports/shared/{share['token']}").json
    assert summary['unconverted'] == {'JPY': 9}
    assert 'unconverted' not in public and 'charging_summary' not in public
    for body in (summary, public):
        assert not body['cost_complete'] and not body['converted'] and not body['charging_converted']
        assert body['unpriced_count'] == 1
        assert body['entry_counts']['charging'] == body['entry_counts']['total'] == 6
        assert body['totals']['charging'] == body['totals']['grand_total'] == 6.22
    _, _, public_text = public_pdf(client, share['token'])
    pdf = client.post('/api/reports/generate', headers=headers, json=april)
    assert pdf.status_code == 200
    private = '\n'.join(page.extract_text() for page in PdfReader(BytesIO(pdf.data)).pages)
    for text in (private, public_text):
        assert 'Charging' in text and '6.22' in text
        assert 'unknown price' in text and 'unavailable exchange' in text
    assert 'Cost unknown' in private and 'Excluded (FX)' in private and '6.20' in private
    assert re.search(r'GRAND TOTAL\s+6\.22', private)
    for field in ('PrivateSite', 'PrivateNote', '6.20', 'JPY', 'energy_kwh'):
        assert field not in str(public) and field not in public_text
    assert client.delete(f"{url}/{row['id']}", headers=operation(headers, row['revision'])).status_code == 200
    assert preview(april)['totals']['grand_total'] == 0.02
    assert client.get(f"/api/reports/shared/{share['token']}").json['totals']['grand_total'] == 0.02


def test_charging_emails_round_once_and_disclose_unknown_costs(client, garage, user, monkeypatch):
    calls = []
    monkeypatch.setattr('app.services.currency.get_rates_cached', lambda app: calls.append(app) or {'GBP': 0.5})
    headers, vehicle, _ = garage
    today = utc_today()
    day = today.isoformat()
    free = Vehicle(user_id=user.id, name='Free EV')
    archived = Vehicle(user_id=user.id, name='Archived EV')
    db.session.add_all([free, archived])
    db.session.commit()
    for car, bill in ((free, 0), (archived, 100)):
        create(client, (headers, car, f'/api/vehicles/{car.id}/charging'), date=day, billed_total=bill)
    archived.archived = True
    db.session.add(FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=today,
                             total_price=20, amount=30, currency='GBP', liters=10))
    db.session.commit()
    create(client, garage, date=day, tariff_per_kwh='0.25', fixed_fee='1.50', billed_total='6.20')
    create(client, garage, date=day)
    for _ in range(2):
        create(client, garage, date=day, billed_total='0.01', currency='EUR')
    create(client, garage, date=(today + timedelta(days=1)).isoformat(), billed_total=500)
    monthly, cars = get_user_monthly_summary(user.id, today.month, today.year)
    weekly = get_user_weekly_summary(user.id)
    assert len(calls) == 2
    assert monthly['charging_total'] == weekly['charging_total'] == '6.22'
    assert monthly['fuel_total'] == weekly['fuel_spent'] == '20.00'
    assert monthly['grand_total'] == '26.22'
    assert {car['name']: car['total'] for car in cars} == {'Free EV': '0.00', vehicle.name: '26.22'}
    for template, data in ((MONTHLY_REPORT_TEMPLATE, monthly), (WEEKLY_REPORT_TEMPLATE, weekly)):
        html = render_template_string(template, summary=data, vehicles=cars)
        assert data['charging_entries'] == 5 and not data['cost_complete']
        assert 'Charging' in html and '£6.22' in html
        assert 'unknown price' in html and 'recent exchange rates' in html


def _private_pdf(client, headers, selection):
    response = client.post('/api/reports/generate', headers=headers, json=selection)
    assert response.status_code == 200
    return [' '.join(page.extract_text().split()) for page in PdfReader(BytesIO(response.data)).pages]


def test_energy_only_report_matches_filtered_preview_without_changing_shared_disclosure(
        client, garage, user, auth_headers, monkeypatch):
    monkeypatch.setattr('app.services.currency.get_rates_cached', lambda _: {'GBP': '0.50'})
    headers, ev, _ = garage
    ev.fuel_type = 'electric'
    ev.name = 'EV report'
    other = Vehicle(user_id=user.id, name='Other car', fuel_type='plugin_hybrid')
    db.session.add(other)
    db.session.commit()
    second = headers, other, f'/api/vehicles/{other.id}/charging'
    selected = dict(period='custom', year='2025', month='04', vehicle_ids=[ev.id])
    create(client, garage, date='2025-03-31', billed_total=555, energy_kwh='555')
    create(client, garage, date='2025-05-01', billed_total=666, energy_kwh='666')
    create(client, second, date='2025-04-15', billed_total=777, energy_kwh='777', measurement_point='charger')
    create(client, garage, date='2025-04-01', energy_kwh='20.125', measurement_point='charger',
           billed_total='6.20', tariff_per_kwh='0.234567', fixed_fee='1.50', location_type='public')
    create(client, garage, date='2025-04-28', energy_kwh='10.125', measurement_point='supply',
           tariff_per_kwh='0.25', fixed_fee='1.00', currency='EUR')
    create(client, garage, date='2025-04-29', energy_kwh='1.001', energy_basis='estimated',
           fixed_fee='0.50', billed_total='0')
    create(client, garage, date='2025-04-30', energy_kwh=None, energy_basis='unknown', billed_total='1.25')

    def preview(**values):
        response = client.post('/api/reports/preview', headers=headers, json=selected | values)
        assert response.status_code == 200
        return response.json

    summary = preview()
    assert summary['entry_counts']['total'] == summary['entry_counts']['charging'] == 4
    # Final bill replaces fee + tariff, and the EUR session goes through cents before conversion.
    assert summary['totals']['grand_total'] == summary['totals']['charging'] == 9.22
    assert summary['cost_complete'] and summary['currency'] == 'GBP'
    assert summary['charging_summary'] == {
        'metered_kwh': {'charger': '20.125', 'supply': '10.125'}, 'estimated_kwh': '1.001',
        'unknown_energy_count': 1, 'fixed_fees': [
            {'currency': 'EUR', 'amount': '1.00'}, {'currency': 'GBP', 'amount': '2.00'}]}
    assert 'charging_summary' not in preview(month=6)
    text = ' '.join(_private_pdf(client, headers, selected))
    for expected in ('April 2025', 'Charger output 20.125 kWh', 'Supply meter 10.125 kWh',
                     'Estimated 1.001 kWh', 'Sessions with unknown energy 1', 'Energy unknown',
                     '1.00 EUR, 2.00 GBP', 'Tariff 0.234567 GBP/kWh', 'Fixed fee 1.50 GBP',
                     'Billed 6.20 GBP', 'Billed 0.00 GBP', 'Calculated 3.53 EUR', 'Amount (GBP)',
                     'Subtotal: 9.22', 'Total for EV report: 9.22 GBP'):
        assert expected in text, text
    for outside in ('Fuel Entries', '555.000', '666.000', '777.000', 'Other car'):
        assert outside not in text
    fleet = preview(vehicle_ids='all')
    assert fleet['totals']['grand_total'] == 786.22
    assert fleet['charging_summary']['metered_kwh']['charger'] == '797.125'
    assert 'Charger output 797.125 kWh' in ' '.join(_private_pdf(client, headers, selected | {'vehicle_ids': 'all'}))
    other.archived = True
    db.session.commit()
    assert preview(vehicle_ids='all')['charging_summary'] == summary['charging_summary']
    assert preview(vehicle_ids=[other.id])['charging_summary']['metered_kwh'] == {'charger': '777.000'}

    share = _create_share(client, user.id, auth_headers, **selected)
    shared = client.get(f"/api/reports/shared/{share['token']}").json
    assert shared['totals'] == summary['totals'] and 'charging_summary' not in shared
    _, _, public = public_pdf(client, share['token'])
    assert '9.22' in public
    assert not any(detail in public for detail in ('kWh', 'Fixed fee', 'EUR', '20.125', '0.234567'))


def test_many_charges_with_same_day_across_months_keep_only_owner_rows_and_repeat_pdf_headers(
        client, garage, user):
    headers, ev, _ = garage
    foreign = User(username='elsewhere', email='elsewhere@example.invalid', password_hash='unused')
    db.session.add(foreign)
    db.session.flush()
    vid, uid = ev.id, user.id

    def session(day, owner=uid):
        return ChargingEntry(user_id=owner, vehicle_id=vid, date=day,
                             energy_basis='metered', energy_kwh='0.001', location_type='home',
                             measurement_point='unknown', currency='GBP', fixed_fee='0.01',
                             amount='0.03', billed_total='0.03', cost_basis='billed')

    db.session.add_all([session(date(2025, 3, 1)) for _ in range(260)])
    db.session.add_all([session(date(2025, 2, 28)), session(date(2025, 3, 1), foreign.id),
                        session(date(2025, 3, 31)), session(date(2025, 4, 1)),
                        session(utc_today() + timedelta(days=1))])
    db.session.commit()
    with sql_meter(db.engine) as measure, measure() as count:
        months = charging_summaries([vid], date(2025, 2, 28), date(2025, 3, 31))
    assert count.sql == 1
    assert list(months) == ['2025-02', '2025-03']
    assert months['2025-02']['metered_kwh'] == {'unknown': '0.001'}
    assert months['2025-03'] == dict(metered_kwh={'unknown': '0.261'}, estimated_kwh=None,
                                     unknown_energy_count=0, fixed_fees=[dict(currency='GBP', amount='2.61')])
    assert charging_summaries([vid], utc_today() + timedelta(days=1), date.max) == {}
    assert charging_summaries([], None, None) == {}
    pages = _private_pdf(client, headers, dict(period='custom', year=2025, month=3))
    assert len(pages) > 2
    assert sum(page.count('0.001 kWh') for page in pages) == 261
    assert all('Amount (GBP)' in page for page in pages if '0.001 kWh' in page)
    assert 'Subtotal: 7.83' in ' '.join(pages)


def test_invalid_custom_period_never_substitutes_the_current_month(client, garage):
    auth, _, _ = garage
    for endpoint in ('preview', 'generate', 'shares'):
        for payload in (dict(year=2025), dict(year='bad', month=3), dict(year=2025, month=13)):
            result = client.post('/api/reports/' + endpoint, headers=auth, json=dict(period='custom', **payload))
            assert result.status_code == 400


def test_long_historical_charge_and_credit_keep_source_precision_in_pdf(client, garage):
    headers, ev, _ = garage
    ev.distance_unit = 'miles'
    db.session.add(ChargingEntry(user_id=ev.user_id, vehicle_id=ev.id, date=date(2025, 2, 1),
                                 energy_basis='metered', energy_kwh='9999999.999', location_type='unknown',
                                 measurement_point='charger', currency='GBP', odometer=2147483647,
                                 fixed_fee='99999999.99', tariff_per_kwh='999999.999999',
                                 amount='-99999999.99', billed_total='-99999999.99', cost_basis='billed'))
    db.session.commit()
    text = ' '.join(_private_pdf(client, headers, dict(period='year', year=2025)))
    for expected in ('Location unknown', '9999999.999 kWh', 'Tariff 999999.999999 GBP/kWh',
                     'Fixed fee 99999999.99 GBP', 'Billed -99999999.99 GBP', '2,147,483,647 miles',
                     'Subtotal: -99,999,999.99'):
        assert expected in text, text
