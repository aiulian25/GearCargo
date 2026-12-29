"""FIX-003: grouping LubeLogger insurance payments into one policy keeps every referenced document."""
import io
import struct
import zipfile
from datetime import datetime

import pytest

from app import db
from app.models import Attachment, InsurancePolicy, TaxEntry
from app.services import lubelog_import
from app.services.lubelog_import import UNLINKED_POLICY_DOCUMENTS_CODE, import_lubelog_to_gearcargo
from tests.test_backup_full_roundtrip import make_target
from tests.test_lubelog_import import VEHICLE_ONE, _bson, _cstring, _element, _make_user

BSON_DOCUMENT, BSON_ARRAY = 0x03, 0x04
FIRST, SECOND = 'documents/doc1.pdf', 'documents/doc2.pdf'
CONTENT = {FIRST: b'%PDF-1.4\n% first policy document\n%%EOF\n', SECOND: b'%PDF-1.4\n% second policy document\n%%EOF\n'}
VEHICLE_POLICY_AND_DOCUMENT = 3


def encode(document):
    """The shared writer, plus the nested file lists LubeLogger stores."""
    flat = {name: value for name, value in document.items() if not isinstance(value, (list, dict))}
    body = _bson(flat)[4:-1]
    for name, value in document.items():
        if isinstance(value, list):
            body += _element(BSON_ARRAY, name, encode({str(index): item for index, item in enumerate(value)}))
        elif isinstance(value, dict):
            body += _element(BSON_DOCUMENT, name, encode(value))
    return struct.pack('<i', len(body) + 5) + body + b'\x00'


def file(location, name=None):
    return {'Name': name or location.rsplit('/', 1)[1], 'Location': '/' + location}


def payment(record_id, month, *files):
    return {'_id': record_id, 'VehicleId': 1, 'Description': 'Car Insurance premium', 'Cost': 120.0,
            'IsRecurring': True, 'RecurringInterval': 'OneMonth', 'Date': datetime(2026, month, 1),
            'Files': list(files)}


def archive(records, members=(FIRST, SECOND)):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as bundle:
        bundle.writestr('data/cartracker.db', b''.join(encode(record) for record in [VEHICLE_ONE, *records]))
        for member in members:
            bundle.writestr(member, CONTENT[member])
    buffer.seek(0)
    return buffer


def run(user, records, **options):
    return import_lubelog_to_gearcargo(user, archive(records, options.pop('members', (FIRST, SECOND))),
                                       merge_mode='merge', distance_unit='km', **options)


@pytest.fixture(autouse=True)
def application_context(app, monkeypatch):
    monkeypatch.setattr('app.services.task_queue.enqueue_task', lambda *a, **kw: None)
    with app.app_context():
        yield


def stored(document):
    with open(document.filepath, 'rb') as handle:
        return handle.read()


@pytest.mark.parametrize('records', [
    [payment(10, 1, file(FIRST)), payment(11, 2)],
    [payment(10, 1), payment(11, 2, file(FIRST))],
    [payment(10, 1, file(FIRST)), payment(11, 2, file(FIRST))],
    [payment(10, 1, file(FIRST), file(FIRST))],
], ids=['first payment', 'later payment', 'same file on both', 'listed twice'])
def test_a_single_document_is_kept_once_and_linked_to_the_policy(records):
    user = _make_user()
    preview = run(user, records, preview=True)['preview']
    assert UNLINKED_POLICY_DOCUMENTS_CODE not in preview

    result = run(user, records)
    assert result.get('error') is None, result
    assert (result['imported']['insurance_policies'], result['imported']['attachments']) == (1, 1)
    policy, document = InsurancePolicy.query.one(), Attachment.query.one()
    assert policy.document_attachment_id == document.id and document.entry_id is None
    assert (document.vehicle_id, document.user_id) == (policy.vehicle_id, user.id)
    assert stored(document) == CONTENT[FIRST]
    assert TaxEntry.query.count() == 0

    again = run(user, records)
    assert again['imported']['exact_repeats'] == VEHICLE_POLICY_AND_DOCUMENT
    assert InsurancePolicy.query.count() == Attachment.query.count() == 1


def test_two_distinct_documents_are_both_kept_and_the_choice_is_reported():
    user = _make_user()
    records = [payment(10, 1, file(FIRST)), payment(11, 2, file(SECOND, 'Renewal.pdf'))]
    preview = run(user, records, preview=True)['preview']
    assert preview[UNLINKED_POLICY_DOCUMENTS_CODE] == 1

    result = run(user, records)
    assert result.get('error') is None, result
    assert (result['imported']['insurance_policies'], result['imported']['attachments']) == (1, 2)
    assert [(item['code'], item['path']) for item in result['imported']['warnings']
            if item['code'] == UNLINKED_POLICY_DOCUMENTS_CODE] == [(UNLINKED_POLICY_DOCUMENTS_CODE, 'insurance_policies')]
    policy = InsurancePolicy.query.one()
    assert policy.document_attachment_id is None
    documents = Attachment.query.order_by(Attachment.original_filename).all()
    assert [(item.original_filename, item.vehicle_id, stored(item)) for item in documents] == [
        ('Renewal.pdf', policy.vehicle_id, CONTENT[SECOND]), ('doc1.pdf', policy.vehicle_id, CONTENT[FIRST])]
    assert TaxEntry.query.count() == 0

    again = run(user, records)
    assert again['imported']['exact_repeats'] == VEHICLE_POLICY_AND_DOCUMENT + 1
    assert Attachment.query.count() == 2 and InsurancePolicy.query.count() == 1


def test_a_missing_member_stops_the_import_before_anything_is_written():
    user = _make_user()
    with pytest.raises(ValueError, match='missing from the LubeLogger archive'):
        run(user, [payment(10, 1, file(FIRST)), payment(11, 2, file(SECOND))], members=(FIRST,))
    assert InsurancePolicy.query.count() == Attachment.query.count() == 0


def test_the_linked_document_survives_a_personal_backup_and_restore(client, auth_headers):
    user = _make_user()
    assert run(user, [payment(10, 1), payment(11, 2, file(FIRST))]).get('error') is None
    exported = client.post('/api/backup/export', json={'format': 'zip'}, headers=auth_headers(user.id))
    assert exported.status_code == 200, exported.json
    target = make_target()
    restored = client.post('/api/backup/import', headers=auth_headers(target.id), data={
        'file': (io.BytesIO(exported.data), 'personal.zip'), 'merge_mode': 'merge'})
    assert restored.status_code == 200, restored.json
    policy = InsurancePolicy.query.filter_by(user_id=target.id).one()
    document = Attachment.query.filter_by(user_id=target.id).one()
    assert policy.document_attachment_id == document.id and stored(document) == CONTENT[FIRST]


def test_a_policy_imported_by_an_earlier_release_gains_its_later_documents(monkeypatch):
    user = _make_user()
    records = [payment(10, 1, file(FIRST)), payment(11, 2, file(SECOND))]
    with monkeypatch.context() as earlier_release:
        earlier_release.setattr(lubelog_import, '_payment_files', lambda payments: list(payments[0]['files']))
        earlier_release.setattr(lubelog_import, '_link_policy_documents', lambda policies, candidates: 0)
        assert run(user, records).get('error') is None
    assert Attachment.query.count() == 1 and InsurancePolicy.query.one().document_attachment_id is None

    preview = run(user, records, preview=True)['preview']
    assert (preview['new_records'], preview['conflicts']) == (1, 0)
    assert run(user, records, preview_token=preview['preview_token']).get('error') is None
    assert sorted(stored(item) for item in Attachment.query) == sorted(CONTENT.values())
    assert InsurancePolicy.query.count() == 1 and InsurancePolicy.query.one().document_attachment_id is None


def test_an_earlier_single_document_policy_is_reported_as_changed_and_kept():
    user = _make_user()
    records = [payment(10, 1, file(FIRST)), payment(11, 2)]
    with pytest.MonkeyPatch.context() as earlier_release:
        earlier_release.setattr(lubelog_import, '_link_policy_documents', lambda policies, candidates: 0)
        assert run(user, records).get('error') is None
    assert InsurancePolicy.query.one().document_attachment_id is None

    preview = run(user, records, preview=True)['preview']
    assert (preview['new_records'], preview['conflicts']) == (0, 1)
    kept = run(user, records, preview_token=preview['preview_token'], conflict_policy='keep_existing')
    assert kept.get('error') is None, kept
    # The owner's existing policy is not rewritten; the document is still in the vehicle's documents.
    assert InsurancePolicy.query.one().document_attachment_id is None and Attachment.query.count() == 1
