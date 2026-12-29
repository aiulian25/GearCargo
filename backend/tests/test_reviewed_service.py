"""A reviewed workshop invoice creates one service expense and retains the source file."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app import db
from app.models import AppointmentExpense, Attachment, Entry, Reminder, ServiceEntry, User
from app.models.mutation import MutationOperation
from tests.test_appointments import action, ready
from tests.test_mutation_retries import car, operation
from tests.test_receipt_draft_links import PDF, upload
from tests.test_receipt_review_links import policy, receipt


def review(vehicle, document):
    return {
        'vehicle_id': vehicle.id, 'receipt_attachment_id': document.id, 'receipt_revision': document.revision,
        'date': '2026-05-21', 'currency': 'EUR', 'total_cost': 120.30,
        'parts_cost': 60.25, 'labor_cost': 40, 'shop_name': 'Atelier Nord',
        'description': 'Oil and filter change', 'service_types': ['oil_change', 'air_filter'],
    }


@pytest.fixture
def invoice(user):
    vehicle = car(user)
    document = db.session.get(Attachment, receipt(user.id, vehicle.id))
    document.category = 'invoice'
    document.ocr_text = 'Parts 60.25\nLabour 40.00\nVAT 20.05\nTotal EUR 120.30'
    db.session.commit()
    return review(vehicle, document)


def test_reviewed_invoice_once_with_workshop_visit(client, user, auth_headers, monkeypatch):
    monkeypatch.setattr('app.services.task_queue.enqueue_task', lambda *a, **kw: None)
    auth = auth_headers(user.id)
    vehicle = car(user)
    uploaded = upload(client, auth, vehicle.id, category='invoice').json['attachment']
    path = f"/api/attachments/{uploaded['id']}"
    payload = review(vehicle, db.session.get(Attachment, uploaded['id']))
    source = client.get(path, headers=auth).json
    assert source['service_receipt_revision'] == payload['receipt_revision']
    assert Entry.query.count() == Reminder.query.count() == 0
    headers = operation(auth)
    first = client.post('/api/services', headers=headers, json=payload)
    assert first.status_code == 201, first.json
    row = first.json['entry']
    assert row['amount'] == 120.30 and row['currency'] == 'EUR'
    assert row['parts_cost'] == 60.25 and row['labor_cost'] == 40
    assert row['date'] == '2026-05-21' and row['description'] == payload['description']
    assert row['provider'] == row['garage_name'] == 'Atelier Nord'
    assert row['service_types'] == payload['service_types'] and row['service_type'] == 'oil_change'
    for key in ('odometer', 'next_due_date', 'next_due_mileage', 'warranty_expires', 'warranty_months', 'warranty_km'):
        assert row[key] is None
    assert [item['id'] for item in row['attachments']] == [uploaded['id']]
    linked = client.get(path, headers=auth).json
    assert linked['expense_link'] == {'kind': 'service', 'id': row['id']}
    assert linked['category'] == 'invoice' and linked['revision'] == payload['receipt_revision'] + 1
    assert 'service_receipt_revision' not in linked and 'fuel_receipt_revision' not in linked

    retry = client.post('/api/services', headers=headers, json=payload)
    assert retry.status_code == 201 and retry.data == first.data
    assert retry.headers['Idempotent-Replay'] == 'true'
    changed = client.post('/api/services', headers=headers, json={**payload, 'total_cost': 140})
    assert changed.status_code == 409 and changed.json['code'] == 'OPERATION_KEY_REUSED'
    assert Reminder.query.count() == 0

    visit = ready(client, user, vehicle, auth_headers)
    complete = action(client, user, auth_headers, visit, 'complete', {'entry_ids': [row['id']]})
    assert complete.status_code == 200, complete.json
    assert [(e['entry_id'], e['amount'], e['currency']) for e in complete.json['expenses']] == [
        (row['id'], 120.30, 'EUR')]
    assert AppointmentExpense.query.count() == Entry.query.count() == Attachment.query.count() == 1
    saved = client.get(f"/api/services/{row['id']}", headers=auth).json
    assert [item['id'] for item in saved['attachments']] == [uploaded['id']]
    assert client.get(f'{path}/download', headers=auth).data == PDF


@pytest.mark.parametrize('field', ['date', 'currency', 'total_cost', 'service_types',
                                   'receipt_attachment_id', 'receipt_revision'])
def test_reviewed_invoice_requires_manual_confirmation(client, user, auth_headers, invoice, field):
    del invoice[field]
    response = client.post('/api/services', headers=operation(auth_headers(user.id)), json=invoice)
    assert response.status_code == 400, response.json
    assert Entry.query.count() == Reminder.query.count() == MutationOperation.query.count() == 0
    assert Attachment.query.one().entry_id is None


@pytest.mark.parametrize('changes', [
    {'total_cost': 0, 'cost': 120, 'amount': 120}, {'total_cost': -1}, {'total_cost': '0.001'},
    {'total_cost': None}, {'service_types': []}, {'receipt_attachment_id': True}, {'receipt_revision': 1.5},
])
def test_invalid_review_cannot_fall_back_to_parts_and_labor(client, user, auth_headers, invoice, changes):
    payload = {**invoice, **changes}
    response = client.post('/api/services', headers=operation(auth_headers(user.id)), json=payload)
    assert response.status_code == 400, response.json
    assert Entry.query.count() == Reminder.query.count() == MutationOperation.query.count() == 0
    assert Attachment.query.one().entry_id is None


def test_explicit_interval_and_warranty_are_kept(client, user, auth_headers, invoice):
    invoice.update(next_service_date='2027-05-21', next_service_mileage=50000,
                   warranty_until='2028-05-21', warranty_months=24, warranty_km=35000)
    response = client.post('/api/services', headers=operation(auth_headers(user.id)), json=invoice)
    assert response.status_code == 201, response.json
    row = response.json['entry']
    assert row['next_due_date'] == '2027-05-21' and row['next_due_mileage'] == 50000
    assert row['warranty_expires'] == '2028-05-21' and row['warranty_months'] == 24 and row['warranty_km'] == 35000
    assert Reminder.query.count() == 0


@pytest.mark.parametrize('case', ['stale', 'other_vehicle', 'other_owner', 'policy', 'archived', 'unsupported'])
def test_ineligible_document_cannot_leave_an_unlinked_service(client, user, auth_headers, invoice, case):
    auth = auth_headers(user.id)
    document = Attachment.query.one()
    if case == 'stale':
        document.description = 'Edited after review'
    elif case == 'other_vehicle':
        invoice['vehicle_id'] = car(user).id
    elif case == 'other_owner':
        other = User(username='second', email='second@example.invalid', is_active=True, password_hash='unused')
        db.session.add(other)
        db.session.commit()
        auth = auth_headers(other.id)
        invoice['vehicle_id'] = car(other).id
    elif case == 'policy':
        policy(user.id, document.vehicle_id, document.id)
    elif case == 'archived':
        document.vehicle.archived = True
    elif case == 'unsupported':
        document.category = 'registration'
    db.session.commit()
    revision = document.revision
    if case in ('policy', 'unsupported'):
        invoice['receipt_revision'] = revision
        assert 'service_receipt_revision' not in client.get(f'/api/attachments/{document.id}', headers=auth).json
    response = client.post('/api/services', headers=operation(auth), json=invoice)
    assert response.status_code == (404 if case in ('other_vehicle', 'other_owner') else 409), response.json
    assert Entry.query.count() == Reminder.query.count() == MutationOperation.query.count() == 0
    db.session.refresh(document)
    assert document.entry_id is None and document.revision == revision


def test_failure_after_link_rolls_back_and_can_retry(client, user, auth_headers, invoice, monkeypatch):
    headers = operation(auth_headers(user.id))

    def fail(entry):
        assert entry.id and Attachment.query.one().entry_id == entry.id
        raise RuntimeError('Interrupted after linking')

    with monkeypatch.context() as patch:
        patch.setattr(ServiceEntry, 'to_dict', fail)
        with pytest.raises(RuntimeError, match='Interrupted'):
            client.post('/api/services', headers=headers, json=invoice)
    assert Entry.query.count() == MutationOperation.query.count() == 0
    assert Attachment.query.one().entry_id is None
    retry = client.post('/api/services', headers=headers, json=invoice)
    assert retry.status_code == 201
    assert Attachment.query.one().entry_id == retry.json['entry']['id']


def as_fuel(invoice):
    fields = ('vehicle_id', 'receipt_attachment_id', 'receipt_revision', 'date', 'currency', 'total_cost')
    return {**{key: invoice[key] for key in fields}, 'liters': 40}


@pytest.mark.parametrize(('first', 'second'), [('services', 'services'), ('services', 'fuel'), ('fuel', 'services')])
def test_even_current_revision_cannot_claim_again(client, user, auth_headers, invoice, first, second):
    auth = auth_headers(user.id)
    payloads = {'services': invoice, 'fuel': as_fuel(invoice)}
    saved = client.post(f'/api/{first}', headers=operation(auth), json=payloads[first])
    assert saved.status_code == 201, saved.json
    revision = Attachment.query.one().revision
    payload = {**payloads[second], 'receipt_revision': revision}
    conflict = client.post(f'/api/{second}', headers=operation(auth), json=payload)
    assert conflict.status_code == 409 and conflict.json['code'] == 'RECEIPT_PARENT_MISMATCH'
    assert MutationOperation.query.count() == Entry.query.count() == 1
    assert Attachment.query.one().entry_id == saved.json['entry']['id']
    assert Attachment.query.one().revision == revision


@pytest.mark.parametrize('competitor', ['retry', 'services', 'fuel'])
def test_parallel_invoice_claims(app, user, auth_headers, invoice, competitor):
    if db.engine.dialect.name != 'postgresql':
        pytest.skip('PostgreSQL row locking')
    auth = auth_headers(user.id)
    first = ('/api/services', operation(auth), invoice)
    second = first
    if competitor == 'fuel':
        second = ('/api/fuel', operation(auth), as_fuel(invoice))
    elif competitor == 'services':
        second = ('/api/services', operation(auth), invoice)
    barrier = Barrier(2)

    def save(request):
        path, headers, payload = request
        barrier.wait(timeout=10)
        return app.test_client().post(path, headers=headers, json=payload).status_code

    db.session.remove()
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = sorted(pool.map(save, [first, second]))
    assert results == ([201, 201] if competitor == 'retry' else [201, 409])
    assert MutationOperation.query.count() == 1
    assert Attachment.query.one().entry_id == Entry.query.one().id
