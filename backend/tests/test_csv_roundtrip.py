"""Tests for F57 — station_address survives a fuel CSV export→import round-trip.

The fuel column spec stored `station` but not `station_address`, so a CSV
round-trip silently dropped every station address. These tests lock the
lossless round-trip and confirm older CSVs without the column still import.
"""

import csv
import io

from app import db
from app.models import Vehicle, FuelEntry
from app.services.csv_io import (
    columns_for, export_entries_csv, import_entries_csv,
)
from app.utils.timeutils import utc_today

TODAY = utc_today()


def _mk_vehicle(user_id, name='Focus'):
    v = Vehicle(user_id=user_id, name=name, make='Ford', model='Focus')
    db.session.add(v)
    db.session.commit()
    db.session.refresh(v)
    return v


def test_station_address_in_fuel_columns():
    headers = [h for h, _, _ in columns_for('fuel')]
    assert 'station_address' in headers
    # It sits right after `station`, mirroring the model's field order.
    assert headers.index('station_address') == headers.index('station') + 1


def test_fuel_station_address_survives_roundtrip(app, user):
    with app.app_context():
        v = _mk_vehicle(user.id)
        vid = v.id
        db.session.add(FuelEntry(
            user_id=user.id, vehicle_id=vid, date=TODAY, amount=60,
            total_price=60, liters=40, fuel_type='petrol',
            station='Costco', station_address='12 Retail Park, Reading RG1 1AA'))
        db.session.commit()

        csv_text = export_entries_csv(user, 'fuel')

        # The address is present in the exported CSV cell.
        rows = list(csv.DictReader(io.StringIO(csv_text)))
        assert rows[0]['station_address'] == '12 Retail Park, Reading RG1 1AA'

        # Remove the original so the re-import isn't skipped as a merge duplicate
        # (per-instance delete — joined-table inheritance can't bulk-delete).
        for e in FuelEntry.query.filter_by(user_id=user.id).all():
            db.session.delete(e)
        db.session.commit()

        summary = import_entries_csv(user, 'fuel', csv_text)
        assert summary['created'] == 1
        assert summary['error_count'] == 0

        reimported = FuelEntry.query.filter_by(user_id=user.id).one()
        assert reimported.station == 'Costco'
        assert reimported.station_address == '12 Retail Park, Reading RG1 1AA'


def test_old_csv_without_station_address_still_imports(app, user):
    """A CSV pre-dating the new column (no station_address header) imports fine —
    unknown/missing columns are tolerated."""
    with app.app_context():
        v = _mk_vehicle(user.id)
        vid = v.id
        csv_text = (
            'vehicle_id,date,amount,station\n'
            f'{vid},{TODAY.isoformat()},55,Shell\n'
        )
        summary = import_entries_csv(user, 'fuel', csv_text)
        assert summary['created'] == 1
        assert summary['error_count'] == 0

        e = FuelEntry.query.filter_by(user_id=user.id).one()
        assert e.station == 'Shell'
        assert e.station_address is None


def test_csv_str_cells_are_injection_guarded(app, user):
    """station_address is a plain 'str' cell, so it inherits the same
    spreadsheet-formula-injection guard as every other text column."""
    with app.app_context():
        v = _mk_vehicle(user.id)
        vid = v.id
        db.session.add(FuelEntry(
            user_id=user.id, vehicle_id=vid, date=TODAY, amount=60,
            total_price=60, liters=40, station='X',
            station_address='=SUM(A1:A9)'))
        db.session.commit()

        csv_text = export_entries_csv(user, 'fuel')
        rows = list(csv.DictReader(io.StringIO(csv_text)))
        # A leading '=' must not be emitted raw (it would execute in Excel).
        assert not rows[0]['station_address'].startswith('=')


def _csv(*rows):
    stream = io.StringIO()
    writer = csv.DictWriter(stream, fieldnames=list(dict.fromkeys(k for row in rows for k in row)))
    writer.writeheader()
    writer.writerows(rows)
    return stream.getvalue()


def _post(client, headers, text, kind='charging', **options):
    return client.post('/api/backup/import/csv', headers=headers, data={
        'type': kind, 'file': (io.BytesIO(text.encode('utf-8-sig')), 'data.csv'), **options})


def test_charging_mixed_fleet_export_and_import(client, user, auth_headers):
    from decimal import Decimal
    from app.models import ChargingEntry
    from tests.test_backup_full_roundtrip import make_target
    from tests.test_charging import create

    headers = auth_headers(user.id)
    ev = _mk_vehicle(user.id, 'Battery')
    hybrid = _mk_vehicle(user.id, 'Plug-in')
    ev.fuel_type = 'electric'
    hybrid.fuel_type, hybrid.distance_unit = 'plugin_hybrid', 'miles'
    db.session.commit()
    ev_api = (headers, ev, f'/api/vehicles/{ev.id}/charging')
    phev_api = (headers, hybrid, f'/api/vehicles/{hybrid.id}/charging')
    create(client, ev_api, measurement_point='charger', site_name='=München, Nord', charger_type='dc',
           tariff_per_kwh='0.25', fixed_fee='1.50', billed_total='6.20', currency='GBP',
           location_type='public', notes='Overnight\ncharging', session_order=1)
    create(client, ev_api, energy_kwh='12.345', tariff_per_kwh='0.234567', currency='EUR',
           session_order=2, measurement_point='supply', odometer=0, end_charge_percent='80.25',
           history_complete=False)
    create(client, phev_api, energy_kwh='10.001', currency='RON', billed_total='0',
           electric_odometer=100, odometer=200, history_complete=True, session_order=1)
    create(client, phev_api, energy_kwh='1.001', currency='RON', energy_basis='estimated', session_order=2)
    create(client, phev_api, energy_kwh=None, energy_basis='unknown', currency='RON',
           fixed_fee='1.20', billed_total='-0.50', session_order=3)
    db.session.add(FuelEntry(user_id=user.id, vehicle_id=hybrid.id, liters=6, fuel_type='petrol',
                             date=TODAY, amount=9, total_price=9))
    db.session.commit()
    target = make_target()
    target_headers = auth_headers(target.id)
    car1, car2 = _mk_vehicle(target.id, 'EV 2'), _mk_vehicle(target.id, 'Hybrid 2')
    car1.fuel_type = 'electric'
    car2.fuel_type, car2.distance_unit = 'plugin_hybrid', 'miles'
    db.session.commit()
    mapping = {str(ev.id): str(car1.id), str(hybrid.id): str(car2.id)}

    def exported(auth, kind='charging', suffix=''):
        response = client.get('/api/backup/export/csv?type=' + kind + suffix, headers=auth)
        assert response.status_code == 200 and response.data.startswith(b'\xef\xbb\xbf')
        return list(csv.DictReader(io.StringIO(response.data.decode('utf-8-sig'))))

    assert not exported(target_headers, suffix=f'&vehicle_id={ev.id}')
    assert client.get('/api/backup/export/csv?type=charging&vehicle_id=oops', headers=headers).status_code == 400
    rows = exported(headers)
    assert len(rows) == 5 and exported(headers, suffix=f'&vehicle_id={ev.id}') == rows[:2]
    assert [r['amount'] for r in rows] == ['6.20', '2.90', '0.00', '', '-0.50']
    assert [r['cost_basis'] for r in rows] == ['billed', 'calculated', 'billed', 'unknown', 'billed']
    assert [r['energy_kwh'] for r in rows] == ['20.000', '12.345', '10.001', '1.001', '']
    assert [r['currency'] for r in rows] == ['GBP', 'EUR', 'RON', 'RON', 'RON']
    assert rows[0]['site_name'] == "'=München, Nord" and rows[0]['fixed_fee'] == '1.50'
    assert rows[1]['tariff_per_kwh'] == '0.234567'
    assert [r['distance_unit'] for r in rows] == ['km', 'km', 'miles', 'miles', 'miles']
    assert all('liters' not in row for row in rows)
    assert _post(client, headers, _csv(*rows)).json['skipped'] == 5
    for kind, source in [('charging', rows), ('fuel', exported(headers, 'fuel'))]:
        mapped = [{**r, 'vehicle_id': mapping[r['vehicle_id']]} for r in source]
        text = _csv(*mapped)
        preview = _post(client, target_headers, text, kind, preview='true').json['preview']
        assert preview['new_records'] == len(source) and preview['error_count'] == 0
        assert not exported(target_headers, kind)
        saved = _post(client, target_headers, text, kind, preview_token=preview['preview_token'])
        assert saved.status_code == 200 and saved.json['created'] == len(source), saved.json
        assert _post(client, target_headers, text, kind).json['skipped'] == len(source)
        restored = exported(target_headers, kind)
        assert len(restored) == len(source)
        for expected, actual in zip(mapped, restored, strict=True):
            for field in expected.keys() - {'source_namespace', 'source_id'}:
                assert actual[field] == expected[field], (field, actual, expected)
    assert car2.current_mileage == 200
    assert FuelEntry.query.filter_by(user_id=target.id).one().liters == Decimal('6.00')
    assert ChargingEntry.query.filter_by(user_id=target.id).count() == 5


def test_spreadsheet_header_case_keeps_tariff_fee_and_evidence(client, user, auth_headers):
    from decimal import Decimal
    from app.models import ChargingEntry

    vehicle = _mk_vehicle(user.id)
    text = _csv({'VEHICLE_ID': vehicle.id, 'Date': '2025-04-30', ' Location_Type ': 'public',
                 'Energy_kWh': '20', 'Energy_Basis': 'metered', 'Currency': 'GBP',
                 ' Tariff_per_kWh ': '0.25', 'Fixed_Fee': '1.50'})
    headers = auth_headers(user.id)
    duplicate = text.replace('Fixed_Fee', 'Fixed_Fee,fixed_fee')
    assert _post(client, headers, duplicate).status_code == 400
    assert _post(client, headers, text).json['created'] == 1
    entry = ChargingEntry.query.one()
    assert entry.amount == Decimal('6.50') and entry.fixed_fee == Decimal('1.50')
    assert entry.energy_kwh == Decimal('20') and entry.cost_basis == 'calculated'


def test_csv_review_preserves_electric_label_and_rejects_unit_guessing(client, user, auth_headers):
    from app.models import ChargingEntry
    car = _mk_vehicle(user.id)
    base = dict(vehicle_id=car.id, date='2025-02-02', currency='GBP')
    headers = auth_headers(user.id)
    source = _csv(dict(base, fuel_type='Electric', liters='75.71', total_price=5, currency=''),
                  dict(base, energy_kwh=20, amount=5), dict(base, Unit='kWh', liters=20))
    for preview in ('true', 'false'):
        response = _post(client, headers, source, 'fuel', preview=preview)
        result = response.json.get('preview', response.json)
        assert result['new_records'] == result['review_count'] == 1
        assert result['reviews'][0]['message_key'] == 'csv.reviewElectric'
        assert 'Review electric fuel records' in result['reviews'][0]['error']
        assert result['error_count'] == 2
        assert {r['message_key'] for r in result['errors']} == {'csv.reviewCharging'}
    assert FuelEntry.query.one().pending_electric and ChargingEntry.query.count() == 0
    assert FuelEntry.query.one().currency is None
    assert _post(client, headers, source, 'fuel').json['review_count'] == 0


def test_invalid_charging_rows_do_not_taint_another_vehicle_or_certify_a_gap(client, user, auth_headers):
    from app.models import ChargingEntry
    first, other = _mk_vehicle(user.id), _mk_vehicle(user.id)
    base = dict(vehicle_id=first.id, date='2025-01-01', energy_kwh='10.000', energy_basis='metered',
                tariff_per_kwh='0.25', location_type='home', currency='GBP', history_complete=True)
    issues = [dict(energy_basis=''), dict(energy_kwh='0.0009'), dict(liters=2), dict(currency=''),
              dict(currency='KWD'), dict(location_type=''), dict(energy_unit='gallons'),
              dict(electric_odometer=0, odometer=10, distance_unit='km'), dict(odometer=0),
              dict(odometer=20, distance_unit='miles'), dict(amount='0.00'),
              dict(billed_total='2.00', amount='3.00'), dict(cost_basis='billed'),
              dict(energy_basis='estimated', measurement_point='charger'), dict(fixed_fee='-1.00'),
              dict(end_charge_percent='100.001'), dict(session_order=0), dict(vehicle_id='oops')]
    text = _csv(base, *(base | changes for changes in issues), dict(base, vehicle_id=other.id))
    auth = auth_headers(user.id)
    for preview in ('true', 'false'):
        response = _post(client, auth, text, preview=preview)
        result = response.json.get('preview', response.json)
        assert response.status_code == 200 and result['error_count'] == len(issues), response.json
        assert result['new_records'] == 2 and result['review_count'] == 1
        assert result['reviews'][0]['message_key'] == 'csv.reviewCoverage'
        assert result['errors'][0]['message_key'] == 'csv.reviewCharging'
    assert ChargingEntry.query.filter_by(vehicle_id=first.id).one().history_complete is None
    assert ChargingEntry.query.filter_by(vehicle_id=other.id).one().history_complete is True
    assert _post(client, auth, text).json['skipped'] == 2
    malformed = _csv(base).strip() + ',extra\n'
    assert _post(client, auth, malformed).json['error_count'] == 1
    assert _post(client, auth, _csv(dict(base, Unit='litres'))).json['error_count'] == 1


def test_csv_charging_archive_owner_and_disabled_writes(client, user, auth_headers, app, monkeypatch):
    from app.models import ChargingEntry, ImportBatch
    from tests.test_backup_full_roundtrip import make_target
    headers = auth_headers(user.id)
    active, archived, foreign = _mk_vehicle(user.id), _mk_vehicle(user.id), _mk_vehicle(make_target().id)
    archived.archived = True
    db.session.commit()
    text = _csv(*(dict(vehicle_id=car.id, date='2025-01-02', location_type='home',
                       billed_total='0.00', currency='GBP') for car in (foreign, archived, active)))
    assert client.get('/api/backup/status', headers=headers).json['charging_writes_enabled'] is True
    with monkeypatch.context() as patch:
        patch.setitem(app.config, 'CHARGING_WRITES_ENABLED', False)
        assert client.get('/api/backup/status', headers=headers).json['charging_writes_enabled'] is False
        assert _post(client, headers, text, preview='true').json['preview']['new_records'] == 1
        blocked = _post(client, headers, text)
        assert blocked.status_code == 403 and blocked.json['code'] == 'CHARGING_DISABLED'
        assert ChargingEntry.query.count() == ImportBatch.query.count() == 0
    imported = _post(client, headers, text).json
    assert imported['created'] == 1 and imported['error_count'] == 2
    assert ChargingEntry.query.one().vehicle_id == active.id


def test_native_reviewed_charges_require_personal_backup_for_another_account(client, user, auth_headers):
    from app.models import ChargingEntry
    from tests.test_backup_full_roundtrip import make_target
    from tests.test_electric_review import CHARGE, decide, purchase
    car = _mk_vehicle(user.id)
    garage = auth_headers(user.id), car.id, f'/api/vehicles/{car.id}/electric-review'
    entry_id = purchase(user, garage)
    decide(client, garage, entry_id, CHARGE)
    text = export_entries_csv(user, 'charging')
    row, = csv.DictReader(io.StringIO(text))
    assert row['location_type'] == 'unknown' and row['reviewed_electric'] == 'true'
    assert import_entries_csv(user, 'charging', text)['skipped'] == 1
    target = make_target()
    destination = _mk_vehicle(target.id)
    result = import_entries_csv(target, 'charging', _csv(dict(row, vehicle_id=destination.id)))
    assert not result['created'] and result['errors'][0]['message_key'] == 'csv.restoreReviewedCharging'
    assert 'JSON or ZIP' in result['errors'][0]['error']
    assert ChargingEntry.query.one().id == entry_id
