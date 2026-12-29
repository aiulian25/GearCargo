"""A reviewed parking payment links its original file without implying a permit."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app import db
from app.models import Attachment, Entry, ParkingEntry, Reminder, User
from app.models.mutation import MutationOperation
from app.services import process_recurring_parking_entries
from tests.test_mutation_retries import car, operation
from tests.test_receipt_draft_links import PDF, upload
from tests.test_receipt_review_links import policy, receipt


def review(vehicle, document):
    return {
        'vehicle_id': vehicle.id, 'receipt_attachment_id': document.id, 'receipt_revision': document.revision,
        'date': '2026-01-31', 'currency': 'EUR', 'amount': 6.75, 'parking_type': 'hourly',
        'location': 'Gare du Nord',
    }


@pytest.fixture
def payment(user):
    vehicle = car(user)
    document = db.session.get(Attachment, receipt(user.id, vehicle.id))
    db.session.commit()
    return review(vehicle, document)


def test_unreadable_location_cancel_then_save_once(client, user, auth_headers, monkeypatch):
    monkeypatch.setattr('app.services.task_queue.enqueue_task', lambda *a, **kw: None)
    auth = auth_headers(user.id)
    vehicle = car(user)
    saved = upload(client, auth, vehicle.id, category='receipt').json['attachment']
    path = f"/api/attachments/{saved['id']}"
    source = client.get(path, headers=auth).json
    assert source['parking_receipt_revision'] == saved['revision']
    assert source['expense_link'] is None and Attachment.query.one().entry_id is None
    assert Entry.query.count() == Reminder.query.count() == 0

    payload = review(vehicle, Attachment.query.one())
    del payload['location']
    headers = operation(auth)
    first = client.post('/api/parking', headers=headers, json=payload)
    assert first.status_code == 201, first.json
    entry = first.json['entry']
    assert not entry['location'] and entry['date'] == payload['date']
    assert entry['amount'] == 6.75 and entry['currency'] == 'EUR'
    assert [a['id'] for a in entry['attachments']] == [saved['id']]
    replay = client.post('/api/parking', headers=headers, json=payload)
    assert replay.status_code == 201 and replay.data == first.data
    assert replay.headers['Idempotent-Replay'] == 'true'
    linked = client.get(path, headers=auth).json
    assert linked['expense_link'] == {'kind': 'parking', 'id': entry['id']}
    assert 'parking_receipt_revision' not in linked
    assert client.get(f'{path}/download', headers=auth).data == PDF
    payload['receipt_revision'] = linked['revision']
    assert client.post('/api/parking', headers=operation(auth), json=payload).status_code == 409
    assert Attachment.query.one().entry_id == Entry.query.one().id == entry['id']


@pytest.mark.parametrize('kind,expiry', [
    ('hourly', 'permit_expires'), ('fine', 'permit_valid_until'), ('valet', 'permit_expires'),
])
def test_one_off_ignores_stale_permit_fields(app, client, user, auth_headers, payment, kind, expiry):
    payment.update(parking_type=kind, recurring=True, is_recurring=True, recurrence_type='weekly',
                   permit_number='OLD', next_due_date='2026-02-07')
    payment[expiry] = '2026-02-01'
    result = client.post('/api/parking', headers=operation(auth_headers(user.id)), json=payment)
    assert result.status_code == 201, result.json
    entry = result.json['entry']
    assert entry['parking_type'] == kind and entry['location'] == payment['location']
    assert entry['recurring'] is False
    assert all(entry[field] is None for field in ('permit_number', 'permit_expires', 'recurrence_type', 'next_due_date'))
    process_recurring_parking_entries(app)
    assert Entry.query.count() == 1 and Reminder.query.count() == 0


@pytest.mark.parametrize('changes', [
    {'date': ''}, {'currency': ''}, {'amount': 0}, {'amount': -10}, {'parking_type': None},
    {'location': 'A' * 256}, {'receipt_revision': None}, {'receipt_attachment_id': True},
    {'parking_type': 'monthly', 'recurring': True, 'permit_expires': '2026-02-28'},
    {'parking_type': 'permit', 'recurring': True, 'recurrence_type': 'monthly'},
    {'parking_type': 'permit', 'recurring': 'true', 'permit_expires': '2026-02-28', 'recurrence_type': 'weekly'},
])
def test_invalid_review_creates_no_parking(client, user, auth_headers, payment, changes):
    result = client.post('/api/parking', headers=operation(auth_headers(user.id)), json={**payment, **changes})
    assert result.status_code == 400, result.json
    assert Entry.query.count() == MutationOperation.query.count() == 0
    assert Attachment.query.one().entry_id is None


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
    result = client.post('/api/parking', headers=operation(auth), json=payment)
    assert result.status_code == (404 if case in ('other_vehicle', 'other_owner') else 409), result.json
    assert Entry.query.count() == MutationOperation.query.count() == 0
    db.session.refresh(document)
    assert document.entry_id is None and document.revision == revision


@pytest.mark.parametrize('competitor', ['retry', 'parking'])
def test_parallel_parking_claims(app, user, auth_headers, payment, competitor):
    if db.engine.dialect.name != 'postgresql':
        pytest.skip('PostgreSQL row locking')
    auth = auth_headers(user.id)
    first = ('/api/parking', operation(auth), payment)
    second = first if competitor == 'retry' else (
        f'/api/{competitor}', operation(auth), payment)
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


@pytest.mark.parametrize('kind,renew', [('monthly', False), ('permit', True)])
def test_only_explicit_permit_renewals_have_due_dates(client, user, auth_headers, payment, kind, renew):
    payment.update(parking_type=kind, permit_number='P-42', permit_valid_until='2026-01-31',
                   recurrence_type='quarterly', next_due_date='2026-02-01', reminder_days='14')
    if renew:
        payment['recurring'] = True
    response = client.post('/api/parking', headers=operation(auth_headers(user.id)), json=payment)
    assert response.status_code == 201, response.json
    entry = response.json['entry']
    assert entry['permit_number'] == 'P-42' and entry['permit_expires'] == '2026-01-31'
    assert entry['recurring'] is renew
    assert entry['recurrence_type'] == ('quarterly' if renew else None)
    assert entry['next_due_date'] == ('2026-04-30' if renew else None)
    assert entry['reminder_days'] == 14


@pytest.mark.parametrize('expiry,frequency', [('2026-01-30', 'annual'), ('9999-12-31', 'annual'), ('2026-02-01', 'daily')])
def test_permit_renewal_bounds(client, user, auth_headers, payment, expiry, frequency):
    payment.update(parking_type='monthly', permit_valid_until=expiry, recurring=True, recurrence_type=frequency)
    result = client.post('/api/parking', headers=operation(auth_headers(user.id)), json=payment)
    assert result.status_code == 400
    assert ParkingEntry.query.count() == 0 and Attachment.query.one().entry_id is None
