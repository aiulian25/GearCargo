"""A reviewed repair claims the saved invoice once, even across expense types."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app import db
from app.models import Attachment, Entry, RepairEntry, ServiceEntry, User
from app.models.mutation import MutationOperation
from tests.test_mutation_retries import car, operation
from tests.test_receipt_draft_links import PDF, upload
from tests.test_receipt_review_links import policy, receipt


def review(vehicle, document):
    return {
        'vehicle_id': vehicle.id, 'receipt_attachment_id': document.id, 'receipt_revision': document.revision,
        'date': '2026-05-21', 'currency': 'EUR', 'total_cost': 126,
        'description': 'Replace brake pads', 'shop_name': 'Atelier Nord', 'repair_types': ['brakes'],
    }


@pytest.fixture
def invoice(user):
    vehicle = car(user)
    document = db.session.get(Attachment, receipt(user.id, vehicle.id))
    db.session.commit()
    return {**review(vehicle, document), 'parts_cost': 65, 'labor_cost': 40}


@pytest.mark.parametrize('category', ['receipt', 'invoice'])
def test_reviewed_repair_retains_total_and_original_file(client, user, auth_headers, monkeypatch, category):
    monkeypatch.setattr('app.services.task_queue.enqueue_task', lambda *a, **kw: None)
    auth = auth_headers(user.id)
    vehicle = car(user)
    saved = upload(client, auth, vehicle.id, category=category).json['attachment']
    path = f"/api/attachments/{saved['id']}"
    payload = review(vehicle, db.session.get(Attachment, saved['id']))
    if category == 'invoice':
        payload.update(parts_cost=65, labor_cost=40)  # Total includes another 21 in tax.
    assert client.get(path, headers=auth).json['repair_receipt_revision'] == payload['receipt_revision']
    headers = operation(auth)
    first = client.post('/api/repairs', headers=headers, json=payload)
    assert first.status_code == 201, first.json
    entry = first.json['entry']
    assert entry['amount'] == 126 and entry['currency'] == 'EUR'
    assert entry['parts_cost'] == payload.get('parts_cost') and entry['labor_cost'] == payload.get('labor_cost')
    assert entry['date'] == payload['date'] and entry['description'] == payload['description']
    assert entry['provider'] == entry['garage_name'] == payload['shop_name']
    assert entry['repair_types'] == ['brakes'] and entry['repair_type'] == 'brakes'
    assert [a['id'] for a in entry['attachments']] == [saved['id']]
    replay = client.post('/api/repairs', headers=headers, json=payload)
    assert replay.status_code == 201 and replay.data == first.data
    assert replay.headers['Idempotent-Replay'] == 'true'
    linked = client.get(path, headers=auth).json
    assert linked['expense_link'] == {'kind': 'repair', 'id': entry['id']}
    assert linked['category'] == category and linked['revision'] == payload['receipt_revision'] + 1
    assert 'repair_receipt_revision' not in linked
    assert client.get(f'{path}/download', headers=auth).data == PDF
    assert Attachment.query.one().entry_id == Entry.query.one().id == entry['id']
    assert ServiceEntry.query.count() == 0


@pytest.mark.parametrize('field,value', [
    ('date', ''), ('currency', ''), ('total_cost', None), ('total_cost', 0), ('total_cost', -1),
    ('repair_types', []), ('receipt_attachment_id', True), ('receipt_revision', None),
])
def test_invalid_review_creates_no_repair(client, user, auth_headers, invoice, field, value):
    invoice[field] = value
    response = client.post('/api/repairs', headers=operation(auth_headers(user.id)), json=invoice)
    assert response.status_code == 400, response.json
    assert Entry.query.count() == MutationOperation.query.count() == 0
    assert Attachment.query.one().entry_id is None


@pytest.mark.parametrize('case', ['stale', 'other_vehicle', 'other_owner', 'policy', 'archived'])
def test_document_must_still_be_available(client, user, auth_headers, invoice, case):
    auth = auth_headers(user.id)
    document = Attachment.query.one()
    if case == 'stale':
        document.description = 'Edited after review'
    elif case == 'other_vehicle':
        invoice['vehicle_id'] = car(user).id
    elif case == 'other_owner':
        other = User(username='other', email='other@example.invalid', is_active=True, password_hash='unused')
        db.session.add(other)
        db.session.commit()
        auth = auth_headers(other.id)
        invoice['vehicle_id'] = car(other).id
    elif case == 'policy':
        policy(user.id, document.vehicle_id, document.id)
    elif case == 'archived':
        document.vehicle.archived = True
    db.session.commit()
    revision = document.revision
    result = client.post('/api/repairs', headers=operation(auth), json=invoice)
    assert result.status_code == (404 if case in ('other_vehicle', 'other_owner') else 409), result.json
    assert Entry.query.count() == MutationOperation.query.count() == 0
    db.session.refresh(document)
    assert document.entry_id is None and document.revision == revision


def test_rollback_releases_invoice_for_retry(client, user, auth_headers, invoice, monkeypatch):
    headers = operation(auth_headers(user.id))

    def fail(entry):
        assert entry.id and Attachment.query.one().entry_id == entry.id
        raise RuntimeError('Interrupted after linking')

    with monkeypatch.context() as patch:
        patch.setattr(RepairEntry, 'to_dict', fail)
        with pytest.raises(RuntimeError, match='Interrupted'):
            client.post('/api/repairs', headers=headers, json=invoice)
    assert Entry.query.count() == MutationOperation.query.count() == 0
    assert Attachment.query.one().entry_id is None
    retry = client.post('/api/repairs', headers=headers, json=invoice)
    assert retry.status_code == 201
    assert Attachment.query.one().entry_id == retry.json['entry']['id']


def as_service(invoice):
    payload = {**invoice, 'service_types': ['brake_service']}
    del payload['repair_types']
    return payload


@pytest.mark.parametrize('first', ['services', 'repairs'])
def test_claim_excludes_other_categories_even_with_latest_revision(client, user, auth_headers, invoice, first):
    auth = auth_headers(user.id)
    choices = {'services': as_service(invoice), 'repairs': invoice}
    saved = client.post(f'/api/{first}', headers=operation(auth), json=choices[first])
    assert saved.status_code == 201, saved.json
    revision = Attachment.query.one().revision
    for resource, payload in choices.items():
        conflict = client.post(f'/api/{resource}', headers=operation(auth), json={**payload, 'receipt_revision': revision})
        assert conflict.status_code == 409 and conflict.json['code'] == 'RECEIPT_PARENT_MISMATCH'
    assert MutationOperation.query.count() == Entry.query.count() == 1
    assert Attachment.query.one().entry_id == saved.json['entry']['id']
    assert Attachment.query.one().revision == revision


@pytest.mark.parametrize('competitor', ['retry', 'repairs', 'services'])
def test_parallel_repair_claims(app, user, auth_headers, invoice, competitor):
    if db.engine.dialect.name != 'postgresql':
        pytest.skip('PostgreSQL row locking')
    auth = auth_headers(user.id)
    first = ('/api/repairs', operation(auth), invoice)
    second = first if competitor == 'retry' else (
        f'/api/{competitor}', operation(auth), as_service(invoice) if competitor == 'services' else invoice)
    barrier = Barrier(2)

    def save(args):
        path, headers, payload = args
        barrier.wait(timeout=10)
        return app.test_client().post(path, headers=headers, json=payload).status_code

    db.session.remove()
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = sorted(pool.map(save, [first, second]))
    assert results == ([201, 201] if competitor == 'retry' else [201, 409])
    assert MutationOperation.query.count() == 1
    assert Attachment.query.one().entry_id == Entry.query.one().id
