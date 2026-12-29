"""A reviewed consumable records the chosen line total once, without inferring wear."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app import db
from app.models import Attachment, ConsumableEntry, Entry, Reminder, User
from app.models.mutation import MutationOperation
from app.services import check_consumables_due, check_warranty_expiry
from tests.test_mutation_retries import car, operation
from tests.test_receipt_draft_links import PDF, upload
from tests.test_receipt_review_links import policy, receipt


def review(vehicle, document):
    return {
        'vehicle_id': vehicle.id, 'receipt_attachment_id': document.id, 'receipt_revision': document.revision,
        'date': '2023-01-31', 'currency': 'EUR', 'amount': 19.50, 'consumable_type': 'wipers',
        'description': 'Front wiper blades', 'quantity': 2,
    }


@pytest.fixture
def purchase(user):
    vehicle = car(user)
    document = db.session.get(Attachment, receipt(user.id, vehicle.id))
    db.session.commit()
    return review(vehicle, document)


def test_multi_item_purchase_counts_only_approved_total(app, client, user, auth_headers, sent_pushes, monkeypatch):
    monkeypatch.setattr('app.services.task_queue.enqueue_task', lambda *a, **kw: None)
    monkeypatch.setattr('app.routes.vehicles.get_rates_cached', lambda app: {'EUR': 1})
    user.currency = 'EUR'
    vehicle = car(user)
    auth = auth_headers(user.id)
    saved = upload(client, auth, vehicle.id, category='invoice').json['attachment']
    document = Attachment.query.one()
    document.ocr_text = 'Wipers 2 x 9.75\nFilter 15.00\nTotal EUR 34.50\nReplace in 1 month\nWarranty 2 years'
    document.ocr_processed = True
    document.ocr_state = 'done'
    db.session.commit()
    path = f"/api/attachments/{saved['id']}"
    source = client.get(path, headers=auth).json
    assert source['consumable_receipt_revision'] == document.revision
    assert source['expense_link'] is None and Entry.query.count() == Reminder.query.count() == 0

    payload = review(vehicle, document)
    headers = operation(auth)
    first = client.post('/api/consumables', headers=headers, json=payload)
    assert first.status_code == 201, first.json
    row = first.json['entry']
    assert row['description'] == payload['description'] and row['date'] == payload['date']
    assert row['consumable_type'] == 'wipers' and row['quantity'] == 2
    assert row['amount'] == 19.50 and row['currency'] == 'EUR'
    assert [a['id'] for a in row['attachments']] == [saved['id']]
    assert row['wear']['status'] == 'unknown'
    assert all(row[k] is None for k in ('expected_lifespan_km', 'expected_lifespan_months', 'warranty_months'))
    replay = client.post('/api/consumables', headers=headers, json=payload)
    assert replay.status_code == 201 and replay.data == first.data
    assert replay.headers['Idempotent-Replay'] == 'true'
    linked = client.get(path, headers=auth).json
    assert linked['expense_link'] == {'kind': 'consumable', 'id': row['id']}
    assert linked['category'] == 'invoice' and 'consumable_receipt_revision' not in linked
    assert client.get(f'{path}/download', headers=auth).data == PDF
    payload['receipt_revision'] = linked['revision']
    assert client.post('/api/consumables', headers=operation(auth), json=payload).status_code == 409
    assert Attachment.query.one().entry_id == Entry.query.one().id == row['id']
    stats = client.get(f'/api/vehicles/{vehicle.id}/stats', headers=auth).json
    assert stats['consumable_costs'] == stats['recorded_total'] == stats['total_costs'] == 19.50
    assert client.get('/api/consumables/due', headers=auth).json['items'] == []
    check_consumables_due(app)
    check_warranty_expiry(app)
    assert not sent_pushes and Reminder.query.count() == 0


@pytest.mark.parametrize('changes', [
    {'date': ''}, {'currency': ''}, {'amount': 0}, {'amount': -10}, {'consumable_type': None},
    {'description': '   '}, {'description': None}, {'receipt_revision': None}, {'receipt_attachment_id': True},
])
def test_invalid_review_creates_no_consumable(client, user, auth_headers, purchase, changes):
    result = client.post('/api/consumables', headers=operation(auth_headers(user.id)), json={**purchase, **changes})
    assert result.status_code == 400, result.json
    assert Entry.query.count() == MutationOperation.query.count() == 0
    assert Attachment.query.one().entry_id is None


def test_explicit_wear_settings_and_description_round_trip(app, client, user, auth_headers, purchase, sent_pushes):
    auth = auth_headers(user.id)
    purchase.update(install_odometer=15000, expected_lifespan_km=12000, expected_lifespan_months=6,
                    warranty_months=24)
    created = client.post('/api/consumables', headers=operation(auth), json=purchase)
    assert created.status_code == 201, created.json
    row = created.json['entry']
    path = f"/api/consumables/{row['id']}"
    changes = {'description': 'Front blades, pair', 'quantity': 1}
    edited = client.put(path, headers=operation(auth, row['revision']), json=changes)
    assert edited.status_code == 200, edited.json
    saved = client.get(path, headers=auth).json
    assert saved['description'] == changes['description'] and saved['quantity'] == 1
    for field in ('date', 'amount', 'currency', 'install_odometer', 'expected_lifespan_km',
                  'expected_lifespan_months', 'warranty_months'):
        assert saved[field] == purchase[field]
    assert [a['id'] for a in saved['attachments']] == [purchase['receipt_attachment_id']]
    assert saved['wear']['status'] == 'replace'
    check_consumables_due(app)
    assert [push['data']['consumable_id'] for push in sent_pushes] == [row['id']]


def test_failed_serialization_releases_purchase_and_document(client, user, auth_headers, purchase, monkeypatch):
    headers = operation(auth_headers(user.id))

    def fail(entry, **kwargs):
        assert entry.id and Attachment.query.one().entry_id == entry.id
        raise RuntimeError('Interrupted after linking')

    with monkeypatch.context() as patch:
        patch.setattr(ConsumableEntry, 'to_dict', fail)
        with pytest.raises(RuntimeError, match='Interrupted'):
            client.post('/api/consumables', headers=headers, json=purchase)
    assert Entry.query.count() == MutationOperation.query.count() == 0
    assert Attachment.query.one().entry_id is None
    retry = client.post('/api/consumables', headers=headers, json=purchase)
    assert retry.status_code == 201
    assert Attachment.query.one().entry_id == retry.json['entry']['id']


def test_manual_purchase_keeps_defaults(client, user, auth_headers):
    result = client.post('/api/consumables', headers=operation(auth_headers(user.id)), json={'vehicle_id': car(user).id})
    assert result.status_code == 201, result.json
    assert result.json['entry']['amount'] == 0 and result.json['entry']['consumable_type'] == 'other'


@pytest.mark.parametrize('case', ['stale', 'other_vehicle', 'other_owner', 'policy', 'archived'])
def test_document_must_still_be_available(client, user, auth_headers, purchase, case):
    auth = auth_headers(user.id)
    document = Attachment.query.one()
    if case == 'stale':
        document.description = 'Edited after review'
    elif case == 'other_vehicle':
        purchase['vehicle_id'] = car(user).id
    elif case == 'other_owner':
        other = User(username='other', email='other@example.invalid', is_active=True, password_hash='unused')
        db.session.add(other)
        db.session.commit()
        auth = auth_headers(other.id)
        purchase['vehicle_id'] = car(other).id
    elif case == 'policy':
        policy(user.id, document.vehicle_id, document.id)
    elif case == 'archived':
        document.vehicle.archived = True
    db.session.commit()
    revision = document.revision
    result = client.post('/api/consumables', headers=operation(auth), json=purchase)
    assert result.status_code == (404 if case in ('other_vehicle', 'other_owner') else 409), result.json
    assert Entry.query.count() == MutationOperation.query.count() == 0
    db.session.refresh(document)
    assert document.entry_id is None and document.revision == revision


@pytest.mark.parametrize('same_key', [True, False])
def test_parallel_consumable_claims(app, user, auth_headers, purchase, same_key):
    if db.engine.dialect.name != 'postgresql':
        pytest.skip('PostgreSQL row locking')
    auth = auth_headers(user.id)
    first = operation(auth)
    second = first if same_key else operation(auth)
    barrier = Barrier(2)

    def save(headers):
        barrier.wait(timeout=10)
        return app.test_client().post('/api/consumables', headers=headers, json=purchase).status_code

    db.session.remove()
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = sorted(pool.map(save, [first, second]))
    assert results == ([201, 201] if same_key else [201, 409])
    assert MutationOperation.query.count() == 1
    assert Attachment.query.one().entry_id == Entry.query.one().id
