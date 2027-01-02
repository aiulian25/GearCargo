"""FIX-042: an upload that answered "saved" is readable, also when its last step failed.

The record is committed while the file still has its temporary name. If the rename to the final
name failed, the answer was 201 all the same, a repeat of the request replayed that 201, and
download, viewing and the personal ZIP all failed. Only the scan worker repaired it, for the
files it scans: an Office document stayed unreadable.
"""
import uuid
import zipfile
from io import BytesIO
from pathlib import Path

import pytest

from app import db
from app.models import Attachment, DeletionTask
from app.services.attachment_files import UPLOAD_TEMPORARY_SUFFIX
from app.services.deletion import cleanup_pending
from tests.test_clean_office import _document

UPLOAD_URL = '/api/attachments'
PDF = b'%PDF-1.4 a service invoice'
UPLOADS = {'odt': ('invoice.odt', _document('odt')), 'pdf': ('invoice.pdf', PDF)}


def mutation_headers(auth_headers, user, key=None, revision=None):
    headers = {**auth_headers(user.id), 'Idempotency-Key': key or uuid.uuid4().hex, 'X-GearCargo-Mutation-Version': '1'}
    if revision is not None:
        headers['If-Match'] = f'"{revision}"'
    return headers


@pytest.fixture()
def failing_final_rename(app, monkeypatch):
    """Renames inside the attachments folder fail while the returned switch is on."""
    import os
    switch = {'on': True}
    rename = os.rename

    def rename_unless_broken(source, destination, *args, **kwargs):
        if switch['on'] and str(source).startswith(app.config['UPLOAD_FOLDER']):
            raise OSError(5, 'Input/output error')
        return rename(source, destination, *args, **kwargs)

    monkeypatch.setattr(os, 'rename', rename_unless_broken)
    return switch


@pytest.fixture(params=sorted(UPLOADS))
def stranded(request, client, user, auth_headers, failing_final_rename):
    """An upload that answered 201 while its file stayed under the temporary name, and its replay."""
    name, content = UPLOADS[request.param]
    headers = mutation_headers(auth_headers, user)
    send = lambda: client.post(UPLOAD_URL, headers=headers, data={'file': (BytesIO(content), name)})  # noqa: E731
    first = send()
    failing_final_rename['on'] = False
    replay = send()
    assert (first.status_code, replay.status_code) == (201, 201), (first.json, replay.json)
    assert replay.headers.get('Idempotent-Replay') == 'true'
    attachment = Attachment.query.one()
    final = Path(attachment.filepath)
    assert not final.exists() and Path(str(final) + UPLOAD_TEMPORARY_SUFFIX).read_bytes() == content
    return {'id': attachment.id, 'revision': attachment.revision, 'final': final, 'content': content,
            'headers': auth_headers(user.id)}


def files_of(stranded):
    return sorted(path.name for path in stranded['final'].parent.iterdir())


def test_the_download_gives_the_uploaded_bytes(client, stranded):
    response = client.get(f"{UPLOAD_URL}/{stranded['id']}/download", headers=stranded['headers'])

    assert response.status_code == 200
    assert response.data == stranded['content']
    assert files_of(stranded) == [stranded['final'].name]


def test_the_personal_zip_holds_the_uploaded_bytes(client, stranded):
    response = client.post('/api/backup/export', headers=stranded['headers'],
                           json={'format': 'zip', 'include_attachments': True})

    assert response.status_code == 200, response.json
    with zipfile.ZipFile(BytesIO(response.data)) as archive:
        (member,) = [name for name in archive.namelist() if name.startswith('attachments/')]
        assert archive.read(member) == stranded['content']
    assert Attachment.query.count() == 1


def test_deleting_the_document_leaves_no_file_and_it_does_not_come_back(client, user, auth_headers, stranded):
    deleted = client.delete(f"{UPLOAD_URL}/{stranded['id']}",
                            headers=mutation_headers(auth_headers, user, revision=stranded['revision']))
    cleanup_pending()

    assert deleted.status_code == 200, deleted.json
    assert files_of(stranded) == []
    assert Attachment.query.count() == DeletionTask.query.filter_by(kind='file').count() == 0
    assert client.get(f"{UPLOAD_URL}/{stranded['id']}/download", headers=stranded['headers']).status_code == 404


def test_a_document_that_was_never_uploaded_stays_not_found(client, user, auth_headers, tmp_path):
    missing = Attachment(user_id=user.id, filename='gone.pdf', filepath=str(tmp_path / 'gone.pdf'))
    db.session.add(missing)
    db.session.commit()

    assert client.get(f'{UPLOAD_URL}/{missing.id}/download', headers=auth_headers(user.id)).status_code == 404
