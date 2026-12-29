"""A saved document is claimed in the same transaction as its reviewed fill."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app import db
from app.models import Attachment, FuelEntry, User
from app.models.mutation import MutationOperation
from tests.test_mutation_retries import car, operation
from tests.test_receipt_review_links import policy, receipt


def review(user, vehicle):
    saved = db.session.get(Attachment, receipt(user.id, vehicle.id))
    saved.category = 'invoice'
    db.session.commit()
    return {
        'vehicle_id': vehicle.id, 'receipt_attachment_id': saved.id, 'receipt_revision': saved.revision,
        'date': '2026-05-21', 'liters': 41.24, 'price_per_liter': 1.699,
        'currency': 'EUR', 'total_cost': 70.06, 'station_name': 'Estación Norte', 'mileage': None,
    }


def test_reviewed_fill_and_link_replay_together(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    vehicle.current_mileage = 1200
    payload = review(user, vehicle)
    path = f"/api/attachments/{payload['receipt_attachment_id']}"
    headers = operation(auth)
    assert client.get(path, headers=auth).json['fuel_receipt_revision'] == payload['receipt_revision']
    first = client.post('/api/fuel', headers=headers, json=payload)
    assert first.status_code == 201, first.json
    row = first.json['entry']
    assert row['odometer'] is None and vehicle.current_mileage == 1200
    assert row['total_price'] == row['amount'] == 70.06
    assert row['station'] == 'Estación Norte' and row['currency'] == 'EUR'
    assert row['liters'] == 41.24 and row['price_per_liter'] == 1.699
    assert row['date'] == '2026-05-21'
    assert [a['id'] for a in row['attachments']] == [payload['receipt_attachment_id']]
    linked = client.get(path, headers=auth).json
    assert linked['expense_link'] == {'kind': 'fuel', 'id': row['id']}
    assert linked['category'] == 'receipt'
    assert 'fuel_receipt_revision' not in linked
    assert linked['revision'] == payload['receipt_revision'] + 1
    retry = client.post('/api/fuel', headers=headers, json=payload)
    assert retry.status_code == 201 and retry.data == first.data
    assert retry.headers['Idempotent-Replay'] == 'true'
    different = {**payload, 'receipt_revision': linked['revision'], 'total_cost': 71}
    assert client.post('/api/fuel', headers=operation(auth), json=different).status_code == 409
    assert client.get(path, headers=auth).json['revision'] == linked['revision']
    assert FuelEntry.query.count() == Attachment.query.count() == MutationOperation.query.count() == 1


@pytest.mark.parametrize('case', [
    'stale', 'other_vehicle', 'other_owner', 'policy', 'archived', 'unsupported', 'wrong_type',
    'missing_id', 'missing_revision', 'bad_id', 'bad_revision', 'no_total', 'zero_volume',
])
def test_rejected_review_leaves_no_unlinked_fill(client, user, auth_headers, case):
    auth = auth_headers(user.id)
    vehicle = car(user)
    payload = review(user, vehicle)
    uploaded = db.session.get(Attachment, payload['receipt_attachment_id'])
    if case == 'stale':
        uploaded.description = 'Updated'
    elif case == 'other_vehicle':
        payload['vehicle_id'] = car(user).id
    elif case == 'other_owner':
        other = User(username='second', email='second@example.invalid', is_active=True, password_hash='unused')
        db.session.add(other)
        db.session.commit()
        auth = auth_headers(other.id)
        payload['vehicle_id'] = car(other).id
    elif case == 'policy':
        policy(user.id, vehicle.id, uploaded.id)
    elif case == 'archived':
        vehicle.archived = True
    elif case == 'unsupported':
        uploaded.category = 'registration'
    elif case == 'wrong_type':
        uploaded.file_type = 'text/plain'
    elif case == 'missing_id':
        del payload['receipt_attachment_id']
    elif case == 'missing_revision':
        del payload['receipt_revision']
    elif case == 'bad_id':
        payload['receipt_attachment_id'] = True
    elif case == 'bad_revision':
        payload['receipt_revision'] = 1.5
    elif case == 'no_total':
        del payload['total_cost']
    elif case == 'zero_volume':
        payload['liters'] = 0
    db.session.commit()
    if case in {'unsupported', 'wrong_type'}:
        payload['receipt_revision'] = uploaded.revision
    revision = uploaded.revision
    response = client.post('/api/fuel', headers=operation(auth), json=payload)
    assert response.status_code in {400, 404, 409}
    assert FuelEntry.query.count() == MutationOperation.query.count() == 0
    db.session.refresh(uploaded)
    assert uploaded.entry_id is None and uploaded.revision == revision


def test_failed_save_rolls_back_document_and_can_retry(client, user, auth_headers, monkeypatch):
    headers = operation(auth_headers(user.id))
    payload = review(user, car(user))
    payload['price_per_liter'] = None
    def fail(*args, **kwargs):
        assert Attachment.query.one().entry_id is not None
        raise RuntimeError('Computation interrupted')
    with monkeypatch.context() as patch:
        patch.setattr('app.routes.fuel.recalculate_efficiencies', fail)
        with pytest.raises(RuntimeError, match='interrupted'):
            client.post('/api/fuel', headers=headers, json=payload)
    assert FuelEntry.query.count() == MutationOperation.query.count() == 0
    assert Attachment.query.one().entry_id is None
    result = client.post('/api/fuel', headers=headers, json=payload)
    assert result.status_code == 201
    assert result.json['entry']['price_per_liter'] is None
    assert Attachment.query.one().entry_id == result.json['entry']['id']


@pytest.mark.parametrize('same_key', [False, True])
def test_parallel_reviews_claim_one_document(app, user, auth_headers, same_key):
    if db.engine.dialect.name != 'postgresql':
        pytest.skip('PostgreSQL row locking')
    auth = auth_headers(user.id)
    payload = review(user, car(user))
    first = operation(auth)
    second = first if same_key else operation(auth)
    barrier = Barrier(2)

    def save(headers):
        barrier.wait(timeout=10)
        return app.test_client().post('/api/fuel', headers=headers, json=payload).status_code

    db.session.remove()
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = sorted(pool.map(save, [first, second]))
    assert results == ([201, 201] if same_key else [201, 409])
    assert MutationOperation.query.count() == 1
    assert Attachment.query.one().entry_id == FuelEntry.query.one().id
