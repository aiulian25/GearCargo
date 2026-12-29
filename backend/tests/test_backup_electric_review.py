"""F05-D. One portable expense owns review evidence, source mappings and receipts."""
from copy import deepcopy
from datetime import date
from decimal import Decimal
from io import BytesIO
import json
from pathlib import Path
from zipfile import ZipFile

import pytest
from sqlalchemy import null

from app import db
from app.models import Attachment, ChargingEntry, ElectricReview, Entry, FuelEntry, ImportIdentity, Vehicle
from app.routes.backup import gather_user_data, import_backup_data
from app.services.backup_schema import USER_BACKUP_VERSION, BackupSchemaError, prepare_backup
from app.services.csv_io import import_entries_csv
from app.services.expense_ledger import summarize_expenses
from app.services.import_identity import ImportConflict, ImportPlan
from tests.test_backup_full_roundtrip import make_target
from tests.test_mutation_retries import operation


CHARGE = {'action': 'charging', 'energy_kwh': '20.000', 'energy_basis': 'metered', 'location_type': 'unknown'}
FUEL = {'action': 'fuel', 'fuel_type': 'diesel', 'volume': '10',
        'volume_unit': 'us_gallons', 'full_tank': False}


def _source(user, tmp_path=None, *, missing=False):
    vehicle = Vehicle(user_id=user.id, name='Legacy', distance_unit='miles')
    db.session.add(vehicle)
    db.session.flush()
    entry = FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2025, 4, 30),
                      currency=null() if missing else 'GBP', fuel_type='electric',
                      total_price=None if missing else Decimal('5.00'), amount=null() if missing else Decimal('4.99'),
                      liters=Decimal('75.71'), price_per_liter=Decimal('0.066'), odometer=1060,
                      station='Source station', receipt_image='/old-installation/receipt.png')
    db.session.add(entry)
    db.session.flush()
    if tmp_path is not None:
        receipt = tmp_path / 'original.jpg'
        receipt.write_bytes(b'original invoice')
        db.session.add(Attachment(user_id=user.id, vehicle_id=vehicle.id, entry_id=entry.id, filename=receipt.name,
                                  filepath=str(receipt), file_type='image/jpeg'))
    db.session.commit()
    return entry.id


def _review(client, auth_headers, entry_id, body):
    entry = db.session.get(Entry, entry_id)
    response = client.put(f'/api/vehicles/{entry.vehicle_id}/electric-review/{entry_id}',
                          headers=operation(auth_headers(entry.user_id), entry.revision), json=body)
    assert response.status_code == 200, response.json
    db.session.expire_all()


@pytest.mark.parametrize('kind', ['json', 'zip'])
def test_restore_review_preserves_one_bill_receipt_history_and_undo(
        user, tmp_path, client, auth_headers, kind, monkeypatch, app):
    source_id = _source(user, tmp_path)
    for decision in (FUEL, {'action': 'undo'}, CHARGE):
        _review(client, auth_headers, source_id, decision)
    monkeypatch.setitem(app.config, 'CHARGING_WRITES_ENABLED', False)
    exported = client.post('/api/backup/export', json={'format': kind}, headers=auth_headers(user.id))
    assert exported.status_code == 200
    if kind == 'zip':
        with ZipFile(BytesIO(exported.data)) as archive:
            data = json.loads(archive.read('backup_data.json'))
            assert json.loads(archive.read('manifest.json'))['version'] == USER_BACKUP_VERSION
    else:
        data = json.loads(exported.data)
    assert data['version'] == USER_BACKUP_VERSION
    assert '/old-installation' not in json.dumps(data)
    vehicle, = data['vehicles']
    assert vehicle['fuel_entries'] == []
    charge, = vehicle['charging_entries']
    review = charge['electric_review']
    assert review['undo_available'] and review['original']['amount'] == '4.99'
    assert review['original']['liters'] == '75.71' and review['original']['total_price'] == '5.00'
    assert [event['action'] for event in review['events']] == ['fuel', 'undo', 'charging']
    target = make_target()

    def restore():
        response = client.post('/api/backup/import', headers=auth_headers(target.id),
                               data={'file': (BytesIO(exported.data), 'archive.' + kind)})
        assert response.status_code == 200, response.json
        return response.json['imported']

    assert restore()['charging_entries'] == 1
    charge = ChargingEntry.query.filter_by(user_id=target.id).one()
    old_id = charge.id
    assert old_id != source_id and charge.vehicle_id != vehicle['id']
    assert db.session.get(ElectricReview, old_id).revision == charge.revision
    assert charge.energy_kwh == 20 and charge.amount == charge.billed_total == 5
    assert charge.location_type == 'unknown'
    attachment = Attachment.query.filter_by(user_id=target.id).one()
    assert attachment.entry_id == old_id and attachment.vehicle_id == charge.vehicle_id
    if kind == 'zip':
        assert Path(attachment.filepath).read_bytes() == b'original invoice'
    assert restore()['new_records'] == 0
    _review(client, auth_headers, old_id, {'action': 'undo'})
    fuel = FuelEntry.query.filter_by(user_id=target.id).one()
    assert fuel.id == attachment.entry_id == old_id and fuel.date == date(2025, 4, 30)
    assert fuel.fuel_type == 'electric' and fuel.liters == Decimal('75.71')
    assert fuel.total_price == 5 and fuel.amount == Decimal('4.99') and fuel.receipt_image is None
    assert restore()['new_records'] == 0
    assert Entry.query.filter_by(user_id=target.id).count() == 1
    assert summarize_expenses([fuel.vehicle_id], 'GBP', {})['totals']['grand_total'] == 5
    again = gather_user_data(target, False)
    history = again['vehicles'][0]['fuel_entries'][0]['electric_review']
    assert history['events'][:-1] == review['events'] and history['events'][-1]['action'] == 'undo'
    assert not history['undo_available']
    assert prepare_backup(again).origins[('fuel_entries', old_id)][0]['kind'] == 'charging_entries'


@pytest.mark.parametrize('decision', [CHARGE, FUEL])
def test_review_without_price_or_currency_restores_unknowns_and_revision(user, client, auth_headers, decision):
    source = _source(user, missing=True)
    _review(client, auth_headers, source, decision)
    payload = gather_user_data(user, False)
    target = make_target()
    _, _, mapping = import_backup_data(target, payload)
    db.session.commit()
    restored = db.session.get(Entry, mapping[source])
    assert restored.amount is restored.currency is None
    assert db.session.get(ElectricReview, restored.id).revision == restored.revision
    if decision == CHARGE:
        assert restored.billed_total is None and restored.cost_basis == 'unknown'
    else:
        assert restored.total_price is None and restored.liters == Decimal('37.85')
    _review(client, auth_headers, mapping[source], {'action': 'undo'})
    original = FuelEntry.query.filter_by(user_id=target.id).one()
    assert original.currency is original.amount is original.total_price is None


def test_restored_review_does_not_reenable_undo_after_edit(user, client, auth_headers, monkeypatch, app):
    source = _source(user)
    _review(client, auth_headers, source, CHARGE)
    charge = db.session.get(ChargingEntry, source)
    charge.notes = 'Edited after review'
    db.session.commit()
    payload = gather_user_data(user, False)
    assert not payload['vehicles'][0]['charging_entries'][0]['electric_review']['undo_available']
    target = make_target()
    with monkeypatch.context() as env:
        env.setitem(app.config, 'CHARGING_WRITES_ENABLED', False)
        with pytest.raises(BackupSchemaError, match='charging enabled'):
            import_backup_data(target, payload)
        assert not Vehicle.query.filter_by(user_id=target.id).count()
    _, _, mapping = import_backup_data(target, payload)
    db.session.commit()
    assert db.session.get(ElectricReview, mapping[source]).revision is None
    assert db.session.get(ChargingEntry, mapping[source]).notes == charge.notes


def test_native_backup_matches_own_history_without_overwriting_it(user, client, auth_headers):
    source = _source(user)
    for decision in (CHARGE, {'action': 'undo'}, FUEL):
        _review(client, auth_headers, source, decision)
        archive = gather_user_data(user, False)
        preview = ImportPlan(user, prepare_backup(archive)).preview
        assert preview['new_records'] == preview['conflicts'] == 0
        assert preview['exact_repeats'] == 2
        row = next(row for kind in ('fuel_entries', 'charging_entries') for row in archive['vehicles'][0][kind])
        row['electric_review']['events'][0]['at'] = '2025-05-01T00:00:00+00:00'
        assert ImportPlan(user, prepare_backup(archive)).preview['conflicts'] == 1


def test_pending_review_requires_original_values_before_reconfirmation(user, client, auth_headers):
    source = _source(user)
    entry = db.session.get(FuelEntry, source)
    entry.fuel_type = ' Electric '
    db.session.commit()
    _review(client, auth_headers, source, CHARGE)
    _review(client, auth_headers, source, {'action': 'undo'})
    payload = gather_user_data(user, False)
    target = make_target()
    for key, value in (('amount', '4.00'), ('total_price', '7.00'), ('station', 'Changed'),
                       ('date', '2025-05-01'), ('fuel_type', 'diesel'), ('liters', '10.10')):
        archive = deepcopy(payload)
        archive['vehicles'][0]['fuel_entries'][0][key] = value
        with pytest.raises(BackupSchemaError, match='review'):
            import_backup_data(target, archive)
    _, _, mapping = import_backup_data(target, payload)
    db.session.commit()
    assert db.session.get(FuelEntry, mapping[source]).fuel_type == ' Electric '
    _review(client, auth_headers, mapping[source], FUEL)
    fuel = FuelEntry.query.filter_by(user_id=target.id).one()
    assert fuel.amount == fuel.total_price == 5
    assert [event['action'] for event in db.session.get(ElectricReview, fuel.id).events] == ['charging', 'undo', 'fuel']
    archive = gather_user_data(target, False)
    corrected = archive['vehicles'][0]['fuel_entries'][0]
    corrected['electric_review']['undo_available'] = False
    corrected['fuel_type'] = 'electric'
    with pytest.raises(BackupSchemaError, match='review'):
        prepare_backup(archive)


def test_restore_rollback_discards_review_and_receipt_together(user, client, auth_headers, tmp_path):
    source = _source(user, tmp_path)
    _review(client, auth_headers, source, CHARGE)
    archive = gather_user_data(user, False)
    target = make_target()
    _, _, mapping = import_backup_data(target, archive)
    assert db.session.get(ElectricReview, mapping[source]).events[0]['action'] == 'charging'
    assert Attachment.query.filter_by(user_id=target.id).one().entry_id == mapping[source]
    db.session.rollback()
    assert ElectricReview.query.one().entry_id == source
    for model in (Vehicle, Entry, Attachment, ImportIdentity):
        assert not model.query.filter_by(user_id=target.id).count()
    result, *_ = import_backup_data(target, archive)
    db.session.commit()
    assert result['charging_entries'] == result['attachments'] == 1


@pytest.mark.parametrize('reverse', [True, False])
def test_older_and_reviewed_archives_never_create_two_expenses(user, client, auth_headers, reverse):
    source = _source(user)
    pending = gather_user_data(user, False)
    pending['version'] = '4.13'
    _review(client, auth_headers, source, CHARGE)
    reviewed = gather_user_data(user, False)
    first, second = (reviewed, pending) if reverse else (pending, reviewed)
    target = make_target()
    import_backup_data(target, first)
    db.session.commit()
    plan = ImportPlan(target, prepare_backup(second))
    assert plan.preview['new_records'] == 0 and plan.preview['conflicts'] >= 1
    with pytest.raises(ImportConflict):
        import_backup_data(target, second)
    db.session.rollback()
    prepared = prepare_backup(second)
    prepared.conflict_policy = 'keep_existing'
    result, *_ = import_backup_data(target, second, prepared=prepared)
    db.session.commit()
    assert not result['new_records']
    existing = Entry.query.filter_by(user_id=target.id).one()
    assert existing.type == ('charging' if reverse else 'fuel')
    assert bool(db.session.get(ElectricReview, existing.id)) is reverse
    assert summarize_expenses([existing.vehicle_id], 'GBP', {})['totals']['grand_total'] == 5
    prepare_backup(gather_user_data(target, False))


def test_imported_fuel_identity_follows_charge_across_restore(user, client, auth_headers):
    vehicle = Vehicle(user_id=user.id, name='Source EV', distance_unit='km')
    db.session.add(vehicle)
    db.session.commit()
    data = ('vehicle_id,date,source_id,fuel_type,liters,total_price,currency\n'
            f'{vehicle.id},2025-04-30,row-7,electric,75.71,5,GBP\n')
    assert import_entries_csv(user, 'fuel', data, source_label='History')['created'] == 1
    source = FuelEntry.query.filter_by(user_id=user.id).one().id
    _review(client, auth_headers, source, CHARGE)
    archive = gather_user_data(user, False)
    origin, = prepare_backup(archive).origins[('charging_entries', source)]
    assert origin['kind'] == 'fuel_entries' and origin['source_id'] == 'row-7'
    target = make_target()
    _, _, mapping = import_backup_data(target, archive)
    db.session.commit()
    identity = ImportIdentity.query.filter_by(user_id=target.id, entity_kind='fuel_entries', source_id='row-7').one()
    assert identity.target_id == mapping[source]
    assert identity.original_payload['fuel_type'] == 'electric'
    assert import_backup_data(target, archive)[0]['new_records'] == 0
    db.session.commit()
    restored = db.session.get(ChargingEntry, mapping[source])
    remapped = data.replace(f'{vehicle.id},2025-', f'{restored.vehicle_id},2025-')
    repeated = import_entries_csv(target, 'fuel', remapped, source_label='History', conflict_policy='keep_existing')
    assert repeated['created'] == 0
    assert Entry.query.filter_by(user_id=target.id).one().id == restored.id
    exported = gather_user_data(target, False)
    origins = prepare_backup(exported).origins[('charging_entries', mapping[source])]
    assert {row['kind'] for row in origins} == {'charging_entries', 'fuel_entries'}


def test_inconsistent_review_history_rejected_before_any_restore_write(user, client, auth_headers):
    _review(client, auth_headers, _source(user), CHARGE)
    payload = gather_user_data(user, False)
    target = make_target()
    for change in (
        lambda p, r: p.update(version='4.13'),
        lambda p, r: p['vehicles'][0]['charging_entries'][0].update(electric_odometer=0),
        lambda p, r: r.update(undo_available=1),
        lambda p, r: r.update(events=[]),
        lambda p, r: r['events'][-1].update(energy_kwh='35'),
        lambda p, r: r['events'][-1].update(action='undo'),
        lambda p, r: r['original'].update(total_price='7.00'),
        lambda p, r: r['original'].update(date='2025-05-01'),
        lambda p, r: r['original'].update(receipt_image='/old/path'),
        lambda p, r: r['original'].update(vehicle_id=1),
    ):
        archive = deepcopy(payload)
        change(archive, archive['vehicles'][0]['charging_entries'][0]['electric_review'])
        with pytest.raises(BackupSchemaError, match='review'):
            import_backup_data(target, archive)
    assert Vehicle.query.filter_by(user_id=target.id).count() == 0
    assert ElectricReview.query.count() == 1
