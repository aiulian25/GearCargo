"""F05-H. Chart and import boundaries, independent of chart or document rendering."""
from datetime import date, timedelta
from decimal import Decimal
from io import BytesIO
import json

from app import db
from app.models import ChargingEntry, FuelEntry, User, Vehicle
from app.services.expense_ledger import summarize_expenses
from tests.test_charging import create, garage
from tests.test_electric_review import CHARGE, decide
from tests.test_lubelog_import import VEHICLE_ONE, _lubelog_zip
from tests.test_list_query_count import statement_counter


def test_chart_matches_report_and_fees_are_informational(client, garage, user, auth_headers):
    auth, car, base = garage
    url = base.removesuffix('charging') + 'expenses-summary?year=2025'
    create(client, garage, date='2025-02-28', location_type='public', fixed_fee='1.50',
           billed_total='6.20', tariff_per_kwh='0.25', measurement_point='charger', site_name='Private site')
    create(client, garage, date='2025-02-01', energy_kwh='3.123', measurement_point='supply', billed_total='0')
    create(client, garage, date='2025-02-13', energy_kwh='1.001', billed_total='0', fixed_fee='0.01', currency='EUR')
    create(client, garage, date='2025-02-12', energy_kwh='2.302', energy_basis='estimated', billed_total='0')
    create(client, garage, date='2025-02-14', energy_kwh=None, energy_basis='unknown', billed_total='1.00')
    create(client, garage, date='2025-03-01', fixed_fee='0.75')
    create(client, garage, date='2024-12-31', billed_total='999.99')
    other = User(username='outside', email='outside@example.invalid', password_hash='unused')
    db.session.add(other)
    db.session.flush()
    db.session.add(ChargingEntry(user_id=other.id, vehicle_id=car.id, date=date(2025, 2, 28),
                                 amount=101, billed_total=101, cost_basis='billed', energy_kwh=999,
                                 energy_basis='metered', location_type='home', currency='GBP'))
    db.session.add(Vehicle(name='No charges', user_id=user.id))
    db.session.commit()
    assert client.get(url + '&charging_summary=1', headers=auth_headers(other.id)).status_code == 404
    original = client.get(url, headers=auth).json
    enriched = client.get(url + '&charging_summary=1', headers=auth).json
    assert 'Private site' not in str(enriched)
    february, march = enriched['monthly']
    energy = february.pop('charging_summary')
    assert energy == dict(metered_kwh=dict(supply='3.123', charger='20.000', unknown='1.001'),
                          estimated_kwh='2.302', unknown_energy_count=1,
                          fixed_fees=[dict(amount='0.01', currency='EUR'), dict(amount='1.50', currency='GBP')])
    assert february['breakdown']['charging'] == 7.20 and february['charging_count'] == 5
    assert march.pop('charging_summary')['fixed_fees'] == [dict(amount='0.75', currency='GBP')]
    assert march['unpriced_count'] == 1
    assert original == enriched
    period = client.get(url + '&month=2&charging_summary=1', headers=auth).json
    preview = client.post('/api/reports/preview', headers=auth, json={
        'period': 'custom', 'month': 2, 'year': 2025, 'vehicle_ids': [car.id]}).json
    assert preview['charging_summary'] == period['monthly'][0]['charging_summary'] == energy
    assert preview['totals'] == period['totals']
    assert preview['totals']['grand_total'] == 7.20
    assert len(period['monthly']) == 1


def test_chart_projection_is_bounded_by_month_and_filters_future_and_archive(
        client, garage, statement_counter, monkeypatch):
    from app.services import expense_views
    auth, car, base = garage
    url = base.removesuffix('charging') + 'expenses-summary?year=2025&charging_summary=1'
    today = date(2025, 1, 30)
    monkeypatch.setattr(expense_views, 'utc_today', lambda: today)

    def fetch():
        db.session.remove()
        statement_counter.clear()
        response = client.get(url, headers=auth)
        assert response.status_code == 200
        projections = [s for s in statement_counter if 'charging_entries.energy_basis' in s]
        return response.json, projections

    data, queries = fetch()
    assert data['monthly'] == [] and queries == []
    car = db.session.get(Vehicle, car.id)
    car.archived = True
    for i in range(601):
        db.session.add(ChargingEntry(vehicle_id=car.id, user_id=car.user_id,
            date=today + timedelta(days=int(i == 600)), currency='GBP', fixed_fee=Decimal('0.01'),
            energy_kwh=Decimal('0.101'), energy_basis='metered', measurement_point='supply',
            location_type='public', billed_total=0, amount=0, cost_basis='billed'))
    db.session.commit()
    data, queries = fetch()
    assert len(queries) == 1 and 'notes' not in queries[0] and 'attachment' not in queries[0]
    row, = data['monthly']
    assert row['charging_count'] == 600 and row['total'] == 0
    assert row['charging_summary']['metered_kwh'] == {'supply': '60.600'}
    assert row['charging_summary']['fixed_fees'] == [dict(currency='GBP', amount='6.00')]


def test_lubelog_electric_records_require_review_before_measurement_and_replay_once(client, user, auth_headers):
    auth = auth_headers(user.id)
    source = [dict(VEHICLE_ONE, IsElectric=True),
              dict(_id=12, Date='2025-04-15', VehicleId=1, Gallons=12.345, Mileage=100, Cost=6.20, Notes='Source label'),
              dict(_id=13, Date='2025-04-30', VehicleId=1, Gallons=10, Mileage=200)]
    user.currency = 'GBP'
    db.session.commit()

    def submit(**extra):
        result = client.post('/api/backup/import/lubelog', headers=auth,
            data=dict(file=(_lubelog_zip(source), 'log.zip'), source_distance_unit='km', **extra))
        assert result.status_code == 200, result.json
        return result.json

    preview = submit(preview='true')['preview']
    assert preview['review_count'] == 2 and Vehicle.query.count() == 0
    assert submit(preview_token=preview['preview_token'])['imported']['review_count'] == 2
    car = Vehicle.query.one()
    first, second = FuelEntry.query.order_by(FuelEntry.date).all()
    assert first.pending_electric and second.pending_electric
    assert '12.345' in first.notes and 'Source label' in first.notes
    assert first.liters is first.price_per_liter is second.amount is second.fuel_efficiency is None
    assert first.total_price == first.amount == Decimal('6.20') and ChargingEntry.query.count() == 0
    before = summarize_expenses([car.id], 'GBP', {}, date(2025, 4, 1), date(2025, 4, 30))
    decide(client, (auth, car.id, f'/api/vehicles/{car.id}/electric-review'), first.id, CHARGE)
    after = summarize_expenses([car.id], 'GBP', {}, date(2025, 4, 1), date(2025, 4, 30))
    assert before['recorded_total'] == after['recorded_total'] == after['totals']['charging'] == 6.20
    assert 'review_count' not in submit(preview='true')['preview']
    assert submit()['imported']['fuel_entries'] == 0
    assert ChargingEntry.query.count() == FuelEntry.query.count() == 1


def test_lubelog_record_flag_keeps_unverified_units_out_of_liquid_purchases():
    from app.services.lubelog_import import map_to_gearcargo
    from tests.test_unit_semantics import classified

    source = classified()
    source['gas_records'].append(dict(source['gas_records'][0], IsElectric=True, Cost='0.00'))
    fleet = map_to_gearcargo(source, config={'UseMPG': True}, source_volume_unit='us_gallons')
    fuel, pending = fleet['vehicles'][0]['fuel_entries']
    assert fuel['liters'] == Decimal('37.85') and fuel['amount'] == Decimal('50.00')
    assert pending['fuel_type'] == 'electric' and pending['liters'] is None
    assert pending['amount'] == 0 and 'Gallons = 10 (unit unverified)' in pending['notes']


def test_personal_backup_before_charging_preserves_pending_electric_rows(client, user, auth_headers):
    old = dict(version='2.0', vehicles=[dict(id=1, name='Older vehicle', distance_unit='miles',
        fuel_entries=[dict(id=10, vehicle_id=1, fuel_type='electric', volume=75.71, cost=5,
                           currency='GBP', date='2025-01-15')])])
    auth = auth_headers(user.id)

    def upload(**extra):
        res = client.post('/api/backup/import', headers=auth,
            data=dict(file=(BytesIO(json.dumps(old).encode()), 'old.json'), **extra))
        assert res.status_code == 200, res.json
        return res.json

    assert upload(preview='true')['preview']['review_count'] == 1
    assert upload()['imported']['review_count'] == 1
    row = FuelEntry.query.one()
    assert row.pending_electric and row.liters == Decimal('75.71') and row.amount == Decimal('5.00')
    assert ChargingEntry.query.count() == 0 and not upload(preview='true')['preview'].get('review_count')


def test_mixed_fleet_zip_restore_and_replay_match_report(client, garage, user, auth_headers):
    from tests.test_backup_full_roundtrip import make_target

    auth, _, _ = garage
    create(client, garage, date='2025-04-01', energy_kwh='20.123', measurement_point='charger',
           location_type='public', billed_total='6.20', fixed_fee='1.50', tariff_per_kwh='0.25')
    petrol = Vehicle(user_id=user.id, name='Petrol', fuel_type='petrol', distance_unit='km')
    db.session.add(petrol)
    db.session.flush()
    db.session.add(FuelEntry(user_id=user.id, vehicle_id=petrol.id, fuel_type='petrol',
                             date=date(2025, 4, 30), currency='GBP', liters=Decimal('12.34'),
                             amount=Decimal('17.80'), total_price=Decimal('17.80')))
    db.session.commit()
    exported = client.post('/api/backup/export', json={'format': 'zip'}, headers=auth)
    assert exported.status_code == 200
    target = make_target()
    target.currency = 'GBP'
    db.session.commit()
    restored = auth_headers(target.id)
    for _ in range(2):
        response = client.post('/api/backup/import', headers=restored, data={
            'file': (BytesIO(exported.data), 'fleet.zip'), 'merge_mode': 'merge'})
        assert response.status_code == 200, response.json
        charge = ChargingEntry.query.filter_by(user_id=target.id).one()
        fuel = FuelEntry.query.filter_by(user_id=target.id).one()
        assert charge.energy_kwh == Decimal('20.123') and charge.billed_total == Decimal('6.20')
        assert charge.tariff_per_kwh == Decimal('0.25') and charge.fixed_fee == Decimal('1.50')
        assert fuel.liters == Decimal('12.34') and fuel.total_price == Decimal('17.80')
        preview = client.post('/api/reports/preview', headers=restored, json={
            'period': 'custom', 'year': 2025, 'month': 4}).json
        assert preview['charging_summary']['metered_kwh'] == {'charger': '20.123'}
        assert preview['totals']['grand_total'] == 24 and preview['totals']['charging'] == 6.20
