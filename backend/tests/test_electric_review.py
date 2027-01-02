"""F05-D. Resolve the original purchase, without moving the bill or guessing units."""
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from decimal import Decimal
from threading import Barrier

import pytest
from sqlalchemy import null

from app import db
from app.models import (Attachment, ChargingEntry, ElectricReview, Entry, FuelEntry, ImportIdentity,
                        MutationOperation, StatementMatch, Vehicle)
from app.services import electric_review
from app.services.csv_io import import_entries_csv
from app.services.deletion import delete_owned_data
from app.services.import_identity import ImportConflict
from app.services.reconciliation import valid_match
from tests import test_reconciliation as statements
from tests.test_checklists import _mk_user
from tests.test_mutation_retries import operation


CHARGE = dict(action='charging', energy_kwh='20.000', energy_basis='metered', location_type='unknown')
FUEL = dict(action='fuel', fuel_type='diesel', volume='20', volume_unit='liters', full_tank=False)
UNDO = dict(action='undo')


@pytest.fixture
def garage(user, auth_headers, monkeypatch, app):
    monkeypatch.setitem(app.config, 'CHARGING_WRITES_ENABLED', False)
    user.currency = 'GBP'
    user.volume_unit = 'gallons'
    car = Vehicle(user_id=user.id, name='Petrol car', distance_unit='km', fuel_type='petrol')
    db.session.add(car)
    db.session.commit()
    return auth_headers(user.id), car.id, f'/api/vehicles/{car.id}/electric-review'


def purchase(user, garage, **changes):
    fields = dict(user_id=user.id, vehicle_id=garage[1], date=date(2025, 4, 30), currency='GBP',
                  amount=Decimal('4.99'), total_price=5, fuel_type='electric', liters=Decimal('75.71'),
                  price_per_liter=Decimal('0.066'), full_tank=True, station='Stop', odometer=1040,
                  notes='Business use', receipt_image='private/legacy.jpg')
    row = FuelEntry(**(fields | changes))
    db.session.add(row)
    db.session.commit()
    return row.id


def decide(client, garage, key, decision, *, headers=None, status=200):
    auth, _, base = garage
    if headers is None:
        headers = operation(auth, db.session.get(Entry, key).revision)
    response = client.put(f'{base}/{key}', headers=headers, json=decision)
    assert response.status_code == status, response.json
    db.session.expire_all()
    return response


def test_partial_review_replay_and_undo_keep_one_bill_and_receipt(client, user, garage, tmp_path):
    auth, vehicle, base = garage
    key = purchase(user, garage)
    free = purchase(user, garage, total_price=0)
    fallback = purchase(user, garage, total_price=None, amount=Decimal('2.50'))
    credit = purchase(user, garage, total_price=-1)
    path = tmp_path / 'invoice.jpg'
    path.write_bytes(b'original receipt')
    receipt = Attachment(user_id=user.id, vehicle_id=vehicle, entry_id=key, filename=path.name,
                         filepath=str(path), file_type='image/jpeg')
    db.session.add(receipt)
    db.session.commit()
    receipt_id = receipt.id
    original = db.session.get(Entry, key)
    created, revision = original.created_at, original.revision

    def verify():
        report = client.get(f'/api/vehicles/{vehicle}/expenses-summary?year=2025&month=4', headers=auth).json
        assert report['totals']['grand_total'] == 6.50
        assert Entry.query.count() == 4 and Attachment.query.one().entry_id == key
        assert path.read_bytes() == b'original receipt'
        return report['totals']

    assert verify()['fuel'] == 6.50
    preview = client.get(base + '?per_page=2&page=2', headers=auth)
    assert 'no-store' in preview.headers['Cache-Control'] and preview.headers['X-GearCargo-Online-Only'] == '1'
    assert preview.json['total'] == 4 and preview.json['pages'] == 2
    assert [row['id'] for row in preview.json['entries']] == [free, key]
    first = preview.json['entries'][1]
    assert first['status'] == 'pending' and not first['events'] and first['date'] == '2025-04-30'
    assert first['attachments'][0]['id'] == receipt_id and 'private/legacy' not in preview.text
    assert dict(liters='75.71', amount='4.99', total_price='5.00', price_per_liter='0.066',
                fuel_type='electric', currency='GBP').items() <= first['original'].items()
    assert client.get(f'{base}/{key}', headers=auth).json['entry'] == first
    assert not ElectricReview.query.count() and original.revision == revision
    headers = operation(auth, revision)
    saved = decide(client, garage, key, CHARGE, headers=headers)
    replay = decide(client, garage, key, CHARGE, headers=headers)
    assert replay.headers['Idempotent-Replay'] == 'true' and saved.data == replay.data
    decide(client, garage, key, FUEL, headers=headers, status=409)
    decide(client, garage, key, CHARGE, headers=operation(auth, revision), status=409)
    charge = ChargingEntry.query.one()
    assert charge.id == key and charge.created_at == created and charge.notes == 'Business use'
    assert charge.energy_kwh == 20 and charge.billed_total == charge.amount == 5
    assert charge.tariff_per_kwh is None and charge.measurement_point == 'unknown'
    assert saved.json['entry']['can_undo'] and saved.json['entry']['original'] == first['original']
    assert verify()['fuel'] == 1.50
    entries = client.get(base, headers=auth).json['entries']
    assert [item['id'] for item in entries if item['status'] == 'pending'] == [credit, fallback, free]
    for row, price in [(free, 0), (fallback, Decimal('2.50')), (credit, -1)]:
        decide(client, garage, row, CHARGE)
        assert db.session.get(ChargingEntry, row).billed_total == price
    assert verify()['charging'] == 6.50
    result = decide(client, garage, key, UNDO).json['entry']
    assert result['status'] == 'pending' and not result['can_undo']
    assert [event['action'] for event in result['events']] == ['charging', 'undo']
    restored = db.session.get(FuelEntry, key)
    assert restored.receipt_image == 'private/legacy.jpg' and restored.amount == Decimal('4.99')
    assert restored.total_price == 5 and restored.liters == Decimal('75.71') and restored.created_at == created
    assert verify()['fuel'] == 5
    decide(client, garage, key, UNDO, status=409)


@pytest.mark.parametrize('unit,liters', [('liters', '20'), ('us_gallons', '75.71'), ('imperial_gallons', '90.92')])
def test_same_day_window_rebuilt_after_each_decision(client, user, garage, unit, liters):
    purchase(user, garage, fuel_type='diesel', odometer=1000, liters=8)
    key = purchase(user, garage, liters=Decimal('90.92'))
    closing = purchase(user, garage, fuel_type='diesel', odometer=1100, liters=5)
    electric_review.recalculate_efficiencies(garage[1], user.id)
    db.session.commit()

    def window():
        end = db.session.get(FuelEntry, closing)
        return end.trip_distance, end.fuel_efficiency

    assert window() == (None, None)
    decide(client, garage, key, CHARGE)
    assert window() == (100, 5)
    decide(client, garage, key, UNDO)
    assert window() == (None, None)
    result = decide(client, garage, key, FUEL | dict(volume_unit=unit)).json['entry']
    assert result['status'] == 'fuel' and result['events'][-1]['volume_unit'] == unit
    fuel = db.session.get(FuelEntry, key)
    assert fuel.liters == Decimal(liters) and fuel.price_per_liter is None and fuel.total_price == 5
    assert window() == (100, pytest.approx(5 + float(liters)))
    decide(client, garage, key, UNDO)
    assert window() == (None, None)


def test_rollback_does_not_consume_operation_or_leave_recalculated_window(client, user, garage, monkeypatch):
    purchase(user, garage, fuel_type='petrol', odometer=1000)
    key = purchase(user, garage)
    closing = purchase(user, garage, fuel_type='petrol', odometer=1100, liters=5)
    revision = db.session.get(Entry, key).revision
    headers = operation(garage[0], revision)
    calculate = electric_review.recalculate_efficiencies

    def fail(*args, **kwargs):
        calculate(*args, **kwargs)
        db.session.flush()
        assert db.session.get(FuelEntry, closing).trip_distance == 100
        raise RuntimeError('forced failure after rebuild')

    with monkeypatch.context() as patch:
        patch.setattr(electric_review, 'recalculate_efficiencies', fail)
        with pytest.raises(RuntimeError, match='forced failure'):
            decide(client, garage, key, CHARGE, headers=headers)
    assert db.session.get(FuelEntry, key).revision == revision
    assert db.session.get(FuelEntry, closing).trip_distance is None
    assert not ChargingEntry.query.count() and not ElectricReview.query.count() and not MutationOperation.query.count()
    decide(client, garage, key, CHARGE, headers=headers)
    assert db.session.get(FuelEntry, closing).trip_distance == 100


def test_explicit_source_required_and_no_bill_override(client, user, garage):
    key = purchase(user, garage)
    for decision in [
        {}, dict(action='charging'), CHARGE | dict(energy_basis='unknown'), CHARGE | dict(amount=0),
        CHARGE | dict(location_type='work'), FUEL | dict(volume_unit='gallons'), FUEL | dict(volume='0.001'),
        FUEL | dict(full_tank=1), FUEL | dict(fuel_type='electric'), FUEL | dict(volume=None),
        *(CHARGE | dict(energy_kwh=value) for value in [None, True, '0', '-1', 'NaN', '1.0001']),
    ]:
        decide(client, garage, key, decision, status=400)
    assert not ElectricReview.query.count() and not ChargingEntry.query.count()


def test_scope_archive_revision_and_superseded_undo(client, user, garage, auth_headers):
    auth, vehicle, base = garage
    key = purchase(user, garage)
    revision = db.session.get(Entry, key).revision
    other = auth_headers(_mk_user('review@example.invalid', 'other').id)
    second = Vehicle(user_id=user.id, name='Other car')
    db.session.add(second)
    db.session.commit()
    for headers, url in [(other, base), (auth, f'/api/vehicles/{second.id}/electric-review')]:
        assert client.get(f'{url}/{key}', headers=headers).status_code == 404
        assert client.put(f'{url}/{key}', headers=operation(headers, revision), json=CHARGE).status_code == 404
    assert client.get(base + '?per_page=101', headers=auth).status_code == 400
    decide(client, garage, key, CHARGE, headers=auth, status=428)
    decide(client, garage, key, CHARGE, headers=operation(auth), status=428)
    decide(client, garage, purchase(user, garage, fuel_type='petrol'), CHARGE, status=404)
    car = db.session.get(Vehicle, vehicle)
    car.archived = True
    db.session.commit()
    assert client.get(base, headers=auth).json['archived']
    decide(client, garage, key, CHARGE, status=409)
    car.archived = False
    db.session.commit()
    decide(client, garage, key, CHARGE)
    db.session.get(ChargingEntry, key).notes = 'Later edit'
    db.session.commit()
    assert not client.get(f'{base}/{key}', headers=auth).json['entry']['can_undo']
    decide(client, garage, key, UNDO, status=409)
    assert db.session.get(ChargingEntry, key).notes == 'Later edit'


def test_csv_replay_preserves_review_and_reports_changed_source(client, user, garage):
    text = ('vehicle_id,date,source_id,fuel_type,liters,total_price,currency\n'
            f'{garage[1]},2025-04-30,row-7,electric,75.71,5,GBP\n')

    def load(data):
        return import_entries_csv(user, 'fuel', data, source_label='History')

    assert load(text)['created'] == 1
    key = FuelEntry.query.one().id
    saved = decide(client, garage, key, CHARGE).json['entry']
    assert saved['sources'] == [dict(format='csv', kind='fuel_entries', source_id='row-7')]
    assert load(text)['skipped'] == 1
    with pytest.raises(ImportConflict):
        load(text.replace('75.71', '25.00'))
    db.session.rollback()
    assert Entry.query.one().id == ImportIdentity.query.one().target_id == key
    assert db.session.get(ChargingEntry, key).energy_kwh == 20


def test_statement_evidence_requires_rematching_after_review(client, user, garage, auth_headers):
    key = purchase(user, garage)
    batch = statements.create(client, user, auth_headers)
    assert statements.match(client, user, auth_headers, batch, 0, [(db.session.get(Entry, key), '5.00')]).status_code == 200
    decide(client, garage, key, CHARGE)
    assert not valid_match(StatementMatch.query.one())
    current = statements.detail(client, user, auth_headers, batch['id'])
    assert statements.match(client, user, auth_headers, current, 0, [(db.session.get(Entry, key), '5.00')]).status_code == 200
    assert valid_match(StatementMatch.query.one())


@pytest.mark.parametrize('scope', ['entry', 'vehicle', 'account'])
def test_review_evidence_deleted_with_its_expense(client, user, garage, scope):
    key = purchase(user, garage, amount=null(), total_price=None, currency=null())
    decide(client, garage, key, CHARGE)
    charge = db.session.get(ChargingEntry, key)
    assert charge.amount is charge.billed_total is charge.currency is None and charge.cost_basis == 'unknown'
    if scope == 'entry':
        decide(client, garage, key, UNDO)
        response = client.delete(f'/api/fuel/{key}', headers=operation(garage[0], db.session.get(Entry, key).revision))
        assert response.status_code == 200
    else:
        delete_owned_data(user.id, vehicle_id=garage[1] if scope == 'vehicle' else None)
    assert not ElectricReview.query.count() and not Entry.query.count()


def test_two_decisions_commit_only_once(app, user, garage):
    if db.engine.dialect.name != 'postgresql':
        pytest.skip('Requires PostgreSQL row locks')
    key = purchase(user, garage)
    auth, _, base = garage
    revision = db.session.get(Entry, key).revision
    barrier = Barrier(2)

    def decide_concurrently(decision):
        barrier.wait(timeout=10)
        return app.test_client().put(f'{base}/{key}', headers=operation(auth, revision), json=decision)

    db.session.remove()
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(decide_concurrently, [CHARGE, FUEL]))
    assert sorted(r.status_code for r in responses) == [200, 409]
    assert len(ElectricReview.query.one().events) == Entry.query.count() == 1


def test_relabel_after_undo_retains_both_currency_labels_on_restore(client, user, garage):
    from app.routes.backup import gather_user_data, import_backup_data
    from tests.test_backup_full_roundtrip import make_target

    key = purchase(user, garage, currency='EUR')
    decide(client, garage, key, CHARGE)
    decide(client, garage, key, UNDO)
    # A relabel names the group it was shown (FIX-040).
    reviewed = client.get('/api/vehicles/currency-review', headers=garage[0]).json['groups']
    review_token = next(group['review_token'] for group in reviewed if group['currency'] == 'EUR')
    response = client.post('/api/vehicles/currency-review', headers=garage[0],
                           json={'currency': 'EUR', 'action': 'relabel', 'review_token': review_token})
    assert response.status_code == 200 and response.json['relabelled'] == 1
    preview = client.get(garage[2], headers=garage[0]).json['entries'][0]
    assert preview['currency'] == 'GBP' and preview['original']['currency'] == 'EUR'
    assert preview['effective_amount'] == '5.00'
    target = make_target()
    _, _, mapping = import_backup_data(target, gather_user_data(user, False))
    db.session.commit()
    assert db.session.get(Entry, mapping[key]).currency == 'GBP'
    saved = decide(client, garage, key, CHARGE).json['entry']
    assert saved['currency'] == 'GBP' and saved['original']['currency'] == 'EUR'
    assert decide(client, garage, key, UNDO).json['entry']['currency'] == 'GBP'


def test_calendar_retires_old_fuel_event_and_restores_it_on_undo(client, user, garage):
    from app.models import CalendarOutbox
    from tests.test_calendar_outbox import configure

    configure(user)
    key = purchase(user, garage)
    job = CalendarOutbox.query.one()
    assert job.operation == 'upsert' and job.entry_id == key
    uid = job.uid
    decide(client, garage, key, CHARGE)
    assert job.operation == 'delete' and job.payload is None
    decide(client, garage, key, UNDO)
    assert job.operation == 'upsert' and job.uid == uid
    assert '75.71' not in str(job.payload) and CalendarOutbox.query.count() == 1


def test_full_preview_batches_review_evidence_and_receipt_links(client, user, garage):
    from tests.benchmark_api import sql_meter

    auth, vehicle, base = garage
    assert client.get(base, headers=auth).json['entries'] == []
    for index in range(101):
        row = FuelEntry(user_id=user.id, vehicle_id=vehicle, date=date(2025, 4, 30), fuel_type='electric',
                        amount=5, currency='GBP', liters=Decimal('75.71'))
        row.attachments.append(Attachment(user_id=user.id, vehicle_id=vehicle, filename=f'{index}.jpg',
                                          filepath=f'private/{index}.jpg', file_type='image/jpeg'))
        db.session.add(row)
    db.session.commit()
    for size in (1, 100):
        db.session.remove()
        with sql_meter(db.engine) as measure, measure() as meter:
            response = client.get(base + f'?per_page={size}', headers=auth)
        assert response.status_code == 200 and response.json['total'] == 101
        assert len(response.json['entries']) == size
        assert all(len(row['attachments']) == 1 for row in response.json['entries'])
        assert meter.sql <= 9
