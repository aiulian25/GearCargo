"""F05-F. The three offline receipt operations each survive a lost reply."""
from decimal import Decimal
from pathlib import Path

import pytest

from app.models import Attachment, ChargingEntry, MutationOperation
from tests.test_charging import METERED, garage
from tests.test_checklists import _mk_user
from tests.test_mutation_retries import operation
from tests.test_offline_identity import scope_headers, sign_in
from tests.test_receipt_draft_links import PDF, upload


@pytest.fixture
def replay(app, client, user, garage):
    _, vehicle, collection = garage
    sign_in(app, client, user)
    identity = client.get('/api/auth/offline-identity').json
    payload = METERED | dict(vehicle_id=vehicle.id, tariff_per_kwh='0.25', fixed_fee='1.50',
                             currency='GBP', billed_total='6.20')
    return identity, collection, payload


def claim(document):
    return dict(vehicle_id=document['vehicle_id'], receipt_attachment_id=document['id'],
                receipt_revision=document['revision'])


def retry(send, expected):
    # Lose the original response after commit. Only the replay is available
    # to construct the next operation, including its revision guards.
    first, second = send(), send()
    assert first.status_code == second.status_code == expected, (first.json, second.json)
    assert first.data == second.data
    assert second.headers['Idempotent-Replay'] == 'true'
    return second.json


def test_lost_charge_upload_and_link_replies_preserve_one_bill_and_file(app, client, replay):
    identity, url, payload = replay
    parent_key, upload_key = scope_headers(identity), scope_headers(identity)
    parent = retry(lambda: client.post(url, json=payload, headers=parent_key), 201)['entry']
    receipt = retry(lambda: upload(client, {}, payload['vehicle_id'], category='receipt', headers=upload_key), 201)['attachment']
    path = f"{url}/{parent['id']}"
    link_key = operation(scope_headers(identity), parent['revision'])
    linked = retry(lambda: client.put(path, json=claim(receipt), headers=link_key), 200)['entry']

    assert linked['id'] == parent['id'] and linked['revision'] > parent['revision']
    assert linked['amount'] == linked['billed_total'] == '6.20'
    assert linked['cost_basis'] == 'billed'
    assert [file['id'] for file in linked['attachments']] == [receipt['id']]
    assert client.get(path).json == linked
    assert ChargingEntry.query.one().amount == Decimal('6.20')
    assert Attachment.query.one().entry_id == parent['id']
    assert MutationOperation.query.count() == 3
    assert [file.read_bytes() for file in Path(app.config['UPLOAD_FOLDER']).rglob('*.pdf')] == [PDF]


def test_different_account_cannot_continue_a_partially_synced_charge(app, client, replay):
    identity, url, payload = replay
    key = scope_headers(identity)
    parent = client.post(url, headers=key, json=payload).json['entry']
    uploaded = upload(client, {}, payload['vehicle_id'], category='receipt', headers=scope_headers(identity)).json['attachment']
    path = f"{url}/{parent['id']}"
    link_key = operation(scope_headers(identity), parent['revision'])
    sign_in(app, client, _mk_user('other@example.invalid', 'other'))
    for response in (
        client.post(url, headers=key, json=payload),
        upload(client, {}, payload['vehicle_id'], category='receipt', headers=scope_headers(identity)),
        client.put(path, headers=link_key, json=claim(uploaded)),
    ):
        assert response.status_code == 409 and response.json['code'] == 'OFFLINE_IDENTITY_MISMATCH'
        assert 'entry' not in response.json and 'current' not in response.json
    assert ChargingEntry.query.one().revision == parent['revision']
    assert Attachment.query.one().entry_id is None
    assert MutationOperation.query.count() == 2


def test_newer_charge_blocks_a_delayed_link_until_explicit_review(client, replay):
    identity, url, payload = replay
    original = client.post(url, headers=scope_headers(identity), json=payload).json['entry']
    document = upload(client, {}, payload['vehicle_id'], category='receipt', headers=scope_headers(identity)).json['attachment']
    item = f"{url}/{original['id']}"
    headers = operation(scope_headers(identity), original['revision'])
    edited = client.put(item, headers=operation({}, original['revision']), json={'billed_total': '7.35'}).json['entry']

    delayed = client.put(item, headers=headers, json=claim(document))
    assert delayed.status_code == 409 and delayed.json['code'] == 'REVISION_CONFLICT'
    assert delayed.json['current'] == edited and edited['attachments'] == []
    assert Attachment.query.one().entry_id is None
    assert ChargingEntry.query.one().amount == Decimal('7.35')
    assert client.get(f"/api/attachments/{document['id']}/download").data == PDF

    reviewed = operation(scope_headers(identity), edited['revision'])
    linked = client.put(item, headers=reviewed, json=claim(document)).json['entry']
    assert linked['amount'] == '7.35' and linked['id'] == original['id']
    assert [file['id'] for file in linked['attachments']] == [document['id']]
    assert Attachment.query.one().entry_id == original['id']
