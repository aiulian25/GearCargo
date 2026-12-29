"""Insurance reviews claim a saved document through the policy, never Entry.id."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app import db
from app.models import Attachment, Entry, InsurancePolicy, ServiceEntry, User
from app.models.mutation import MutationOperation
from tests.test_mutation_retries import car, operation
from tests.test_receipt_draft_links import PDF, upload
from tests.test_receipt_review_links import policy, receipt


def review(vehicle, document):
    return {
        'vehicle_id': vehicle.id, 'receipt_attachment_id': document.id, 'receipt_revision': document.revision,
        'provider': 'North Mutual', 'premium': 85.50, 'currency': 'EUR', 'policy_type': 'comprehensive',
        'payment_frequency': 'monthly', 'start_date': '2026-03-01', 'end_date': '2027-02-28',
    }


@pytest.fixture
def proposal(user):
    vehicle = car(user)
    document = db.session.get(Attachment, receipt(user.id, vehicle.id))
    db.session.commit()
    return review(vehicle, document)


@pytest.mark.parametrize('category,frequency,annualized', [
    ('receipt', 'monthly', 1026), ('insurance', 'annual', 85.50), ('insurance_document', 'one_time', 85.50),
])
def test_policy_owns_document_even_when_entry_id_matches(client, user, auth_headers, monkeypatch,
                                                        category, frequency, annualized):
    monkeypatch.setattr('app.services.task_queue.enqueue_task', lambda *a, **kw: None)
    auth = auth_headers(user.id)
    vehicle = car(user)
    saved = upload(client, auth, vehicle.id, category=category).json['attachment']
    path = f"/api/attachments/{saved['id']}"
    source = client.get(path, headers=auth).json
    assert source['insurance_receipt_revision'] == saved['revision']
    assert ('fuel_receipt_revision' in source) == (category == 'receipt')
    assert source['expense_link'] is None and InsurancePolicy.query.count() == 0
    payload = review(vehicle, Attachment.query.one())
    payload['payment_frequency'] = frequency
    headers = operation(auth)
    first = client.post('/api/insurance', headers=headers, json=payload)
    assert first.status_code == 201, first.json
    row = first.json['policy']
    assert row['provider'] == payload['provider'] and row['currency'] == 'EUR'
    assert row['start_date'] == payload['start_date'] and row['end_date'] == payload['end_date']
    assert row['payment_frequency'] == frequency and row['premium'] == 85.50
    assert row['annualized_premium'] == annualized and row['auto_renew'] is False
    assert row['document_attachment_id'] == saved['id']
    assert [a['id'] for a in row['attachments']] == [saved['id']]
    assert Entry.query.count() == 0
    # Use an explicit ID so this collision also holds on databases with non-reset sequences.
    db.session.add(ServiceEntry(id=row['id'], user_id=user.id, vehicle_id=vehicle.id, amount=10))
    db.session.commit()
    linked = client.get(path, headers=auth).json
    assert linked['expense_link'] == {'kind': 'insurance', 'id': row['id']}
    assert linked['category'] == 'insurance_document' and linked['revision'] == saved['revision'] + 1
    assert 'insurance_receipt_revision' not in linked
    assert Attachment.query.one().entry_id is None and Entry.query.one().attachments == []
    assert client.get(f'{path}/download', headers=auth).data == PDF
    replay = client.post('/api/insurance', headers=headers, json=payload)
    assert replay.status_code == 201 and replay.data == first.data
    assert replay.headers['Idempotent-Replay'] == 'true'
    payload['receipt_revision'] = linked['revision']
    assert client.post('/api/insurance', headers=operation(auth), json=payload).status_code == 409
    assert InsurancePolicy.query.one().document_attachment_id == saved['id']


@pytest.mark.parametrize('changes', [
    {'currency': ''}, {'premium': 0}, {'premium': -10}, {'provider': '   '}, {'provider': 'A' * 256},
    {'policy_type': ''}, {'payment_frequency': None}, {'payment_frequency': 'yearly'},
    {'start_date': ''}, {'end_date': ''}, {'end_date': '2026-02-28'},
    {'receipt_revision': None}, {'receipt_attachment_id': True},
])
def test_invalid_review_creates_no_policy(client, user, auth_headers, proposal, changes):
    result = client.post('/api/insurance', headers=operation(auth_headers(user.id)), json={**proposal, **changes})
    assert result.status_code == 400, result.json
    assert InsurancePolicy.query.count() == MutationOperation.query.count() == 0
    assert Attachment.query.one().entry_id is None


@pytest.mark.parametrize('case', ['stale', 'other_vehicle', 'other_owner', 'policy', 'archived'])
def test_document_must_still_be_available(client, user, auth_headers, proposal, case):
    auth = auth_headers(user.id)
    document = Attachment.query.one()
    if case == 'stale':
        document.description = 'Edited after review'
    elif case == 'other_vehicle':
        proposal['vehicle_id'] = car(user).id
    elif case == 'other_owner':
        other = User(username='other', email='other@example.invalid', is_active=True, password_hash='unused')
        db.session.add(other)
        db.session.commit()
        auth = auth_headers(other.id)
        proposal['vehicle_id'] = car(other).id
    elif case == 'policy':
        policy(user.id, document.vehicle_id, document.id)
    elif case == 'archived':
        document.vehicle.archived = True
    db.session.commit()
    revision = document.revision
    result = client.post('/api/insurance', headers=operation(auth), json=proposal)
    assert result.status_code == (404 if case in ('other_vehicle', 'other_owner') else 409), result.json
    assert InsurancePolicy.query.count() == (1 if case == 'policy' else 0)
    assert MutationOperation.query.count() == 0
    db.session.refresh(document)
    assert document.entry_id is None and document.revision == revision


def parking(proposal):
    return {**{key: proposal[key] for key in ('vehicle_id', 'receipt_attachment_id', 'receipt_revision')},
            'date': '2026-01-02', 'amount': 20, 'currency': 'EUR', 'parking_type': 'hourly'}


def test_insurance_labels_reject_expenses_and_entry_links_reject_policies(client, user, auth_headers, proposal):
    auth = auth_headers(user.id)
    document = Attachment.query.one()
    document.category = 'insurance'
    db.session.commit()
    proposal['receipt_revision'] = document.revision
    assert client.post('/api/parking', headers=operation(auth), json=parking(proposal)).status_code == 409
    document.category = 'receipt'
    db.session.commit()
    proposal['receipt_revision'] = document.revision
    saved = client.post('/api/parking', headers=operation(auth), json=parking(proposal))
    assert saved.status_code == 201, saved.json
    proposal['receipt_revision'] = document.revision
    assert client.post('/api/insurance', headers=operation(auth), json=proposal).status_code == 409
    assert InsurancePolicy.query.count() == 0 and document.entry_id == saved.json['entry']['id']


def test_manual_policy_keeps_legacy_defaults(client, user, auth_headers):
    payload = {'vehicle_id': car(user).id, 'provider': 'Insurer', 'start_date': '2026-01-01', 'end_date': '2026-12-31'}
    result = client.post('/api/insurance', headers=operation(auth_headers(user.id)), json=payload)
    assert result.status_code == 201, result.json
    assert result.json['policy']['document_attachment_id'] is None


@pytest.mark.parametrize('competitor', ['retry', 'insurance', 'parking'])
def test_parallel_insurance_claims(app, user, auth_headers, proposal, competitor):
    if db.engine.dialect.name != 'postgresql':
        pytest.skip('PostgreSQL row locking')
    auth = auth_headers(user.id)
    first = ('/api/insurance', operation(auth), proposal)
    second = first if competitor == 'retry' else (
        f'/api/{competitor}', operation(auth), parking(proposal) if competitor == 'parking' else proposal)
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
    assert InsurancePolicy.query.count() + Entry.query.count() == 1
    document = Attachment.query.one()
    if InsurancePolicy.query.count():
        assert InsurancePolicy.query.one().document_attachment_id == document.id and document.entry_id is None
    else:
        assert document.entry_id == Entry.query.one().id
