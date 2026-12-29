"""F05-B. Preserve source charging sessions and their evidence in personal backups."""
from copy import deepcopy
from datetime import date
from decimal import Decimal
from io import BytesIO
import json
from pathlib import Path
from zipfile import ZipFile

import pytest

from app import db
from app.models import Attachment, Backup, ChargingEntry, Entry, FuelEntry, ImportBatch, ImportIdentity, Vehicle
from app.routes.backup import gather_user_data, import_backup_data
from app.services.backup_schema import USER_BACKUP_VERSION, BackupSchemaError, prepare_backup
from app.services.import_identity import ImportPlan, digest
from tests.test_backup_full_roundtrip import make_target


def test_older_fuel_labels_never_create_a_charge(user):
    vehicle = Vehicle(user_id=user.id, name='Earlier EV', fuel_type='electric', distance_unit='miles')
    db.session.add(vehicle)
    db.session.flush()
    db.session.add(FuelEntry(user_id=user.id, vehicle_id=vehicle.id, fuel_type='electric',
                             date=date(2025, 4, 30), currency='GBP', liters=Decimal('75.71'),
                             price_per_liter=Decimal('0.066'), amount=Decimal('4.99'), total_price=Decimal('5.00')))
    db.session.commit()
    archive = gather_user_data(user, False)
    assert archive['version'] == USER_BACKUP_VERSION
    assert archive['vehicles'][0].pop('charging_entries') == []
    with pytest.raises(BackupSchemaError, match='Missing vehicle entry collection'):
        prepare_backup(archive)
    archive['version'] = '4.12'
    target = make_target()
    imported, *_ = import_backup_data(target, archive)
    db.session.commit()
    assert imported['fuel_entries'] == 1 and imported['charging_entries'] == 0
    original = archive['vehicles'][0]['fuel_entries'][0]
    vehicle = gather_user_data(target, False)['vehicles'][0]
    assert vehicle['charging_entries'] == []
    restored, = vehicle['fuel_entries']
    for key in ('fuel_type', 'liters', 'price_per_liter', 'total_price', 'amount', 'date', 'currency'):
        assert restored[key] == original[key]

    # Upgrading the format must not change the source identity of the car or fuel.
    db.session.add(ChargingEntry(user_id=user.id, vehicle_id=original['vehicle_id'], date=date(2025, 4, 30),
                                 currency='GBP', amount=Decimal('-2.50'), billed_total=Decimal('-2.50'),
                                 cost_basis='billed', energy_basis='unknown', location_type='public'))
    db.session.commit()
    replay, *_ = import_backup_data(target, gather_user_data(user, False))
    db.session.commit()
    assert replay['exact_repeats'] == 2 and replay['charging_entries'] == 1
    assert FuelEntry.query.filter_by(user_id=target.id).count() == 1
    credit = ChargingEntry.query.filter_by(user_id=target.id).one()
    assert credit.vehicle_id == vehicle['id'] and credit.energy_kwh is None
    assert credit.amount == credit.billed_total == Decimal('-2.50')


def test_export_refuses_a_charge_missing_its_detail_record(user):
    vehicle = Vehicle(user_id=user.id, name='Missing detail')
    db.session.add(vehicle)
    db.session.flush()
    # Simulate an incomplete database restore, which an ORM create cannot produce.
    db.session.connection().execute(Entry.__table__.insert().values(
        user_id=user.id, vehicle_id=vehicle.id, date=date(2025, 5, 1), currency='GBP',
        type='charging', amount=50))
    with pytest.raises(BackupSchemaError) as exc:
        gather_user_data(user, False)
    assert exc.value.issue['path'] == 'charging_entries'


def _sessions(user, tmp_path):
    vehicle = Vehicle(user_id=user.id, name='Hybrid', distance_unit='miles', fuel_type='plugin_hybrid')
    db.session.add(vehicle)
    db.session.flush()
    common = dict(user_id=user.id, vehicle_id=vehicle.id, date=date(2025, 4, 30), currency='EUR',
                  location_type='public', charger_type='ac', measurement_point='charger', energy_basis='metered')
    paid = ChargingEntry(**common, energy_kwh=Decimal('20.000'), tariff_per_kwh=Decimal('0.250000'),
                         fixed_fee=Decimal('1.50'), billed_total=Decimal('6.20'), cost_basis='billed',
                         amount=Decimal('6.20'), odometer=0, electric_odometer=0, session_order=1, history_complete=False,
                         end_charge_percent=Decimal('80.25'), site_name='Stație')
    missing = ChargingEntry(**common, energy_kwh=Decimal('0.001'), fixed_fee=0, amount=None,
                            cost_basis='unknown', session_order=2)
    calculated = ChargingEntry(**common, energy_kwh=Decimal('12.345'), tariff_per_kwh=Decimal('0.234567'),
                               fixed_fee=0, amount=Decimal('2.90'), cost_basis='calculated', session_order=3,
                               odometer=200, electric_odometer=120)
    free = ChargingEntry(**common, energy_kwh=Decimal('8.000'), billed_total=0, fixed_fee=0, amount=0,
                         cost_basis='billed', session_order=4)
    db.session.add_all([paid, missing, calculated, free])
    db.session.flush()
    path = tmp_path / 'invoice.png'
    path.write_bytes(b'charging invoice')
    db.session.add(Attachment(user_id=user.id, vehicle_id=vehicle.id, entry_id=paid.id,
                              filename=path.name, filepath=str(path), file_type='image/png'))
    db.session.commit()
    return paid


@pytest.mark.parametrize('mode', ['merge', 'replace'])
@pytest.mark.parametrize('kind', ['json', 'zip'])
def test_charging_backup_preserves_values_receipt_and_identity(user, client, auth_headers, tmp_path, kind, mode):
    source = _sessions(user, tmp_path)
    exported = client.post('/api/backup/export', json={'format': kind}, headers=auth_headers(user.id))
    assert exported.status_code == 200
    assert Backup.query.filter_by(user_id=user.id).one().entries_count == 4
    if kind == 'zip':
        with ZipFile(BytesIO(exported.data)) as archive:
            assert json.loads(archive.read('manifest.json'))['version'] == USER_BACKUP_VERSION
            data = json.loads(archive.read('backup_data.json'))
    else:
        data = json.loads(exported.data)
    assert data['version'] == USER_BACKUP_VERSION
    rows = data['vehicles'][0]['charging_entries']
    assert [row['amount'] for row in rows] == ['6.20', None, '2.90', '0.00']
    assert [row['electric_odometer'] for row in rows] == [0, None, 120, None]
    assert rows[2]['energy_kwh'] == '12.345' and rows[2]['tariff_per_kwh'] == '0.234567'
    target = make_target()

    def restore():
        response = client.post('/api/backup/import', headers=auth_headers(target.id), data={
            'file': (BytesIO(exported.data), 'sessions.' + kind), 'merge_mode': mode})
        assert response.status_code == 200, response.json
        return response.json['imported']

    assert restore()['charging_entries'] == 4
    vehicle = Vehicle.query.filter_by(user_id=target.id).one()
    assert vehicle.id != source.vehicle_id and vehicle.distance_unit == 'miles'
    sessions = ChargingEntry.query.filter_by(user_id=target.id, vehicle_id=vehicle.id)
    paid, missing, calculated, free = sessions.order_by(ChargingEntry.session_order).all()
    assert paid.id != source.id and paid.revision != source.revision and paid.odometer == 0
    assert paid.electric_odometer == 0 and missing.electric_odometer is None
    assert calculated.electric_odometer == 120 and calculated.odometer == 200
    assert paid.history_complete is False and paid.end_charge_percent == Decimal('80.25')
    assert paid.currency == 'EUR' and paid.site_name == 'Stație'
    assert paid.amount == paid.billed_total == Decimal('6.20') and paid.fixed_fee == Decimal('1.50')
    assert missing.amount is missing.tariff_per_kwh is missing.odometer is None
    assert missing.energy_kwh == Decimal('0.001') and missing.cost_basis == 'unknown'
    assert calculated.tariff_per_kwh == Decimal('0.234567') and calculated.amount == Decimal('2.90')
    assert free.amount == free.billed_total == 0 and free.energy_kwh == 8
    document = Attachment.query.filter_by(user_id=target.id).one()
    assert document.entry_id == paid.id and document.vehicle_id == vehicle.id
    if kind == 'zip':
        assert Path(document.filepath).read_bytes() == b'charging invoice'
    else:
        assert not Path(document.filepath).exists()
    paid.notes = 'Local edit'
    db.session.commit()
    assert restore()['charging_entries'] == 0 and sessions.count() == 4
    db.session.refresh(paid)
    assert paid.notes == 'Local edit'
    assert FuelEntry.query.filter_by(user_id=target.id).count() == 0
    origins = prepare_backup(gather_user_data(target, False)).origins
    assert origins[('charging_entries', paid.id)][0]['source_id'] == str(source.id)


def test_charging_preflight_rejects_loss_or_inconsistent_costs(user, tmp_path):
    _sessions(user, tmp_path)
    data = gather_user_data(user, False)
    with pytest.raises(BackupSchemaError, match='4.13'):
        prepare_backup({**data, 'version': '4.12'})
    for index, changes in (
        (0, dict(electric_odometer=-1)), (0, dict(electric_odometer=1)), (0, dict(electric_odometer=False)),
        (1, dict(electric_odometer=0)), (2, dict(electric_odometer=10.5)),
        (0, dict(vehicle_id=999)), (0, dict(location_type='garage')), (0, dict(location_type='unknown')), (0, dict(odometer=-1)),
        (0, dict(session_order=0)), (0, dict(end_charge_percent='100.01')), (0, dict(currency=None)),
        (0, dict(billed_total='6.205')), (0, dict(fixed_fee='-0.01')), (0, dict(amount='6.50')),
        (1, dict(amount='0.00')), (1, dict(energy_kwh=None)), (1, dict(energy_kwh='0.0001')),
        (2, dict(tariff_per_kwh='0.2345671')), (2, dict(amount='2.89')), (2, dict(cost_basis='billed')),
        (3, dict(amount=None)), (3, dict(energy_basis='unknown')),
    ):
        changed = deepcopy(data)
        changed['vehicles'][0]['charging_entries'][index].update(changes)
        with pytest.raises(BackupSchemaError) as exc:
            prepare_backup(changed)
        assert exc.value.issue['path'].startswith(f'vehicles[0].charging_entries[{index}]')
    data['vehicles'][0]['distance_unit'] = None
    with pytest.raises(BackupSchemaError, match='distance unit'):
        prepare_backup(data)


@pytest.mark.parametrize('version', ['4.13', '4.14'])
def test_old_sessions_restore_without_inventing_electric_travel_or_changing_identity(user, tmp_path, version):
    source = _sessions(user, tmp_path)
    data = gather_user_data(user, False)
    rows = data['vehicles'][0]['charging_entries']
    with pytest.raises(BackupSchemaError, match='4.15'):
        prepare_backup({**data, 'version': version})
    for row in rows:
        row.pop('electric_odometer')
    with pytest.raises(BackupSchemaError, match='electric_odometer'):
        prepare_backup(data)
    target = make_target()
    imported, *_ = import_backup_data(target, {**data, 'version': version})
    db.session.commit()
    assert imported['charging_entries'] == 4
    assert all(row.electric_odometer is None for row in ChargingEntry.query.filter_by(user_id=target.id))
    # Simulate the source fingerprint persisted by the previous release.
    identity = ImportIdentity.query.filter_by(user_id=target.id, entity_kind='charging_entries',
                                              source_id=str(source.id)).one()
    identity.source_payload = {k: v for k, v in identity.source_payload.items() if k != 'electric_odometer'}
    identity.source_hash = digest(identity.source_payload)
    db.session.commit()
    for row in rows:
        row['electric_odometer'] = None
    plan = ImportPlan(target, prepare_backup(data))
    assert plan.preview['new_records'] == plan.preview['conflicts'] == 0
    rows[0]['electric_odometer'] = 0
    assert ImportPlan(target, prepare_backup(data)).preview['conflicts'] == 1


def test_disabled_charging_allows_export_and_preview_but_blocks_entire_import(
        app, user, client, auth_headers, tmp_path, monkeypatch):
    _sessions(user, tmp_path)
    target = make_target()
    monkeypatch.setitem(app.config, 'CHARGING_WRITES_ENABLED', False)
    exported = client.post('/api/backup/export', json={'format': 'zip'}, headers=auth_headers(user.id))
    assert exported.status_code == 200

    def submit(**options):
        return client.post('/api/backup/import', headers=auth_headers(target.id), data={
            'file': (BytesIO(exported.data), 'sessions.zip'), **options})

    preview = submit(preview='true')
    assert preview.status_code == 200 and preview.json['preview']['new_records'] == 6
    response = submit(preview_token=preview.json['preview']['preview_token'])
    assert response.status_code == 400 and response.json['issues'][0]['path'] == 'charging_entries'
    for model in (Vehicle, Attachment, ImportBatch, ImportIdentity):
        assert model.query.filter_by(user_id=target.id).count() == 0
