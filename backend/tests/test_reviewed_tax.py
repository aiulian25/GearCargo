"""Reviewed tax receipts distinguish a paid date from expiry and any future instalments."""
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from threading import Barrier

import pytest

from app import db
from app.models import Attachment, Entry, Reminder, TaxEntry, User
from app.models.mutation import MutationOperation
from app.services import process_recurring_tax_entries
from tests.test_mutation_retries import car, operation
from tests.test_receipt_draft_links import PDF, upload
from tests.test_receipt_review_links import policy, receipt


def review(vehicle, document):
    return {
        'vehicle_id': vehicle.id, 'receipt_attachment_id': document.id, 'receipt_revision': document.revision,
        'date': '2026-01-31', 'currency': 'EUR', 'amount': 65.95, 'tax_type': 'road_tax',
        'description': 'Vehicle excise duty',
    }


@pytest.fixture
def payment(user):
    vehicle = car(user)
    document = db.session.get(Attachment, receipt(user.id, vehicle.id))
    db.session.commit()
    return review(vehicle, document)


def test_document_only_then_one_paid_tax_and_replay(app, client, user, auth_headers, monkeypatch):
    monkeypatch.setattr('app.services.task_queue.enqueue_task', lambda *a, **kw: None)
    auth = auth_headers(user.id)
    vehicle = car(user)
    saved = upload(client, auth, vehicle.id, category='receipt').json['attachment']
    path = f"/api/attachments/{saved['id']}"
    source = client.get(path, headers=auth).json
    assert source['tax_receipt_revision'] == saved['revision']
    assert source['expense_link'] is None and Entry.query.count() == 0

    payload = review(vehicle, Attachment.query.one())
    headers = operation(auth)
    first = client.post('/api/taxes', headers=headers, json=payload)
    assert first.status_code == 201, first.json
    entry = first.json['entry']
    assert entry['status'] == 'paid' and entry['date'] == entry['paid_date'] == payload['date']
    assert entry['description'] == payload['description'] and entry['tax_type'] == payload['tax_type']
    assert entry['amount'] == 65.95 and entry['currency'] == 'EUR'
    assert entry['due_date'] is None and entry['next_due_date'] is None and entry['recurring'] is False
    assert [a['id'] for a in entry['attachments']] == [saved['id']]
    replay = client.post('/api/taxes', headers=headers, json=payload)
    assert replay.status_code == 201 and replay.data == first.data
    assert replay.headers['Idempotent-Replay'] == 'true'
    linked = client.get(path, headers=auth).json
    assert linked['expense_link'] == {'kind': 'tax', 'id': entry['id']}
    assert 'tax_receipt_revision' not in linked
    assert client.get(f'{path}/download', headers=auth).data == PDF
    payload['receipt_revision'] = linked['revision']
    assert client.post('/api/taxes', headers=operation(auth), json=payload).status_code == 409
    process_recurring_tax_entries(app)
    assert Attachment.query.one().entry_id == Entry.query.one().id == entry['id']
    assert Reminder.query.count() == 0


@pytest.mark.parametrize('changes', [
    {'date': ''}, {'currency': ''}, {'amount': 0}, {'amount': -10}, {'tax_type': None},
    {'status': 'pending'}, {'status': 'overdue'}, {'receipt_revision': None}, {'receipt_attachment_id': True},
    {'due_date': '2026-01-30'}, {'valid_until': '2026-01-30'}, {'valid_until': '9999-12-31'},
    {'recurring': True, 'valid_until': '2027-01-31'}, {'recurring': True, 'recurrence_type': 'monthly'},
    {'recurring': True, 'valid_until': '2027-01-31', 'recurrence_type': 'weekly'},
    {'recurring': 'true', 'valid_until': '2027-01-31', 'recurrence_type': 'annual'},
])
def test_invalid_review_creates_no_tax(client, user, auth_headers, payment, changes):
    result = client.post('/api/taxes', headers=operation(auth_headers(user.id)), json={**payment, **changes})
    assert result.status_code == 400, result.json
    assert Entry.query.count() == MutationOperation.query.count() == 0
    assert Attachment.query.one().entry_id is None


def test_one_off_with_validity_preserves_running_plan(client, user, auth_headers, payment):
    plan = TaxEntry(user_id=user.id, vehicle_id=payment['vehicle_id'], date=date(2025, 1, 31), tax_type='road_tax',
                    amount=10, currency='EUR', recurring=True, recurrence_type='annual', next_due_date=date(2027, 1, 31))
    db.session.add(plan)
    db.session.commit()
    payment.update(due_date='2026-01-31', recurrence_type='annual', next_due_date='2026-02-12')
    result = client.post('/api/taxes', headers=operation(auth_headers(user.id)), json=payment)
    assert result.status_code == 201, result.json
    entry = result.json['entry']
    assert entry['due_date'] == payment['due_date'] and entry['recurring'] is False
    assert entry['next_due_date'] is None and entry['recurrence_type'] is None
    db.session.refresh(plan)
    assert plan.recurring and plan.next_due_date == date(2027, 1, 31)


@pytest.mark.parametrize('case', ['stale', 'other_vehicle', 'other_owner', 'policy', 'archived'])
def test_document_must_still_be_available(client, user, auth_headers, payment, case):
    auth = auth_headers(user.id)
    document = Attachment.query.one()
    if case == 'stale':
        document.description = 'Edited after review'
    elif case == 'other_vehicle':
        payment['vehicle_id'] = car(user).id
    elif case == 'other_owner':
        other = User(username='other', email='other@example.invalid', is_active=True, password_hash='unused')
        db.session.add(other)
        db.session.commit()
        auth = auth_headers(other.id)
        payment['vehicle_id'] = car(other).id
    elif case == 'policy':
        policy(user.id, document.vehicle_id, document.id)
    elif case == 'archived':
        document.vehicle.archived = True
    db.session.commit()
    revision = document.revision
    result = client.post('/api/taxes', headers=operation(auth), json=payment)
    assert result.status_code == (404 if case in ('other_vehicle', 'other_owner') else 409), result.json
    assert Entry.query.count() == MutationOperation.query.count() == 0
    db.session.refresh(document)
    assert document.entry_id is None and document.revision == revision


@pytest.mark.parametrize('frequency,validity_key,expected', [
    ('monthly', 'valid_until', '2026-02-28'), ('quarterly', 'valid_until', '2026-04-30'),
    ('semi_annual', 'due_date', '2026-07-31'), ('annual', 'due_date', '2027-01-31'),
])
def test_explicit_renewal_or_instalment(client, user, auth_headers, payment, monkeypatch,
                                       frequency, validity_key, expected):
    monkeypatch.setattr('app.routes.taxes.utc_today', lambda: date(2026, 1, 31))
    payment.update(status='paid', recurring=True, recurrence_type=frequency, next_due_date='2026-02-12')
    payment[validity_key] = '2027-01-31'
    result = client.post('/api/taxes', headers=operation(auth_headers(user.id)), json=payment)
    assert result.status_code == 201, result.json
    entry = result.json['entry']
    assert entry['recurring'] is True and entry['recurrence_type'] == frequency
    assert entry['paid_date'] == payment['date'] and entry['due_date'] == payment[validity_key]
    assert entry['next_due_date'] == expected


@pytest.mark.parametrize('same_key', [True, False])
def test_parallel_tax_claims(app, user, auth_headers, payment, same_key):
    if db.engine.dialect.name != 'postgresql':
        pytest.skip('PostgreSQL row locking')
    auth = auth_headers(user.id)
    first = operation(auth)
    second = first if same_key else operation(auth)
    barrier = Barrier(2)

    def save(headers):
        barrier.wait(timeout=10)
        return app.test_client().post('/api/taxes', headers=headers, json=payment).status_code

    db.session.remove()
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = sorted(pool.map(save, [first, second]))
    assert results == ([201, 201] if same_key else [201, 409])
    assert MutationOperation.query.count() == 1
    assert Attachment.query.one().entry_id == Entry.query.one().id
