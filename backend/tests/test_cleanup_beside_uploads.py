"""Audit N-06: maintenance cleanup leaves an upload that is still in progress whole.

An upload writes its file under a temporary name, saves the attachment, then gives the file its
final name. Cleanup removed every file whose name no attachment held: a temporary name never
matched one, and the attachments were read before the files were listed. A cleanup that ran beside
an upload removed its file, and the upload still answered that it had worked.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import timedelta
from io import BytesIO
import os
from pathlib import Path
import time

import pytest
from sqlalchemy import event
from werkzeug.datastructures import FileStorage

from app import db
from app.models import Attachment
from app.services.attachment_files import ABANDONED_UPLOAD_AGE, UPLOAD_TEMPORARY_SUFFIX
from tests.test_admin_cleanup import _admin
from tests.test_lockout_fallback_concurrency import WAIT_TIMEOUT_SECONDS

UPLOAD_URL = '/api/attachments'
CLEANUP_URL = '/api/admin/maintenance/cleanup'
ADMIN_EMAIL = 'cleanup-admin@example.com'
DOCUMENT = b'%PDF-1.4 a service invoice'
DOCUMENT_NAME = 'invoice.pdf'
DOCUMENT_TYPE = 'application/pdf'
STORED_NAME = 'stored-document.pdf'
A_MINUTE = timedelta(minutes=1)
STILL_IN_PROGRESS = ABANDONED_UPLOAD_AGE - A_MINUTE
ABANDONED = ABANDONED_UPLOAD_AGE + A_MINUTE
ORPHAN_ITEM = 'orphaned_attachments'
CREATED = 201
OK = 200


@pytest.fixture()
def uploader_headers(user, auth_headers):
    return auth_headers(user.id)


@pytest.fixture()
def admin_headers(user, auth_headers):
    return auth_headers(_admin(ADMIN_EMAIL).id, is_admin=True)


def _upload(app, headers):
    return app.test_client().post(UPLOAD_URL, headers=headers, data={'file': (BytesIO(DOCUMENT), DOCUMENT_NAME)})


def _preview_selection(app, headers):
    return app.test_client().post(CLEANUP_URL, headers=headers, json={'preview': True}).get_json()['selection']


def _clean_up(app, headers, preview=False, selection=None):
    """A preview, or a run of what a preview shows (FIX-097): by default the preview just before it."""
    if preview:
        return app.test_client().post(CLEANUP_URL, headers=headers, json={'preview': True})
    reviewed = selection or _preview_selection(app, headers)
    return app.test_client().post(CLEANUP_URL, headers=headers, json={'preview': False, 'selection': reviewed})


def _orphans_counted(cleanup):
    [orphans] = [item for item in cleanup.get_json()['items'] if item['type'] == ORPHAN_ITEM]
    return orphans['count']


def _document_kept_for(uploaded):
    """What is on disk for the attachment the upload reported, or None when nothing is."""
    db.session.expire_all()
    attachment = db.session.get(Attachment, uploaded.get_json()['attachment']['id'])
    stored = Path(attachment.filepath)
    return stored.read_bytes() if stored.exists() else None


def _meanwhile(request):
    """Run another request to its end on a thread of its own, as another worker would."""
    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(request).result(timeout=WAIT_TIMEOUT_SECONDS)


@contextmanager
def _upload_interrupted_once_it_has_written_its_file(app, interruption):
    write_file = FileStorage.save

    def write_file_then_interrupt(upload, destination, *args, **kwargs):
        write_file(upload, destination, *args, **kwargs)
        interruption()

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(FileStorage, 'save', write_file_then_interrupt)
        yield


@contextmanager
def _upload_interrupted_before_it_saves_the_attachment(app, interruption):
    interruptions_left = [interruption]

    def interrupt(mapper, connection, attachment):
        if interruptions_left:
            interruptions_left.pop()()

    event.listen(Attachment, 'before_insert', interrupt)
    try:
        yield
    finally:
        event.remove(Attachment, 'before_insert', interrupt)


@contextmanager
def _upload_interrupted_before_it_names_its_file(app, interruption):
    rename = os.rename
    interruptions_left = [interruption]

    def interrupt_then_rename(source, destination, *args, **kwargs):
        if interruptions_left and str(source).startswith(app.config['UPLOAD_FOLDER']):
            interruptions_left.pop()()
        return rename(source, destination, *args, **kwargs)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(os, 'rename', interrupt_then_rename)
        yield


@contextmanager
def _cleanup_interrupted_as_it_lists_the_files(app, interruption):
    walk = os.walk
    interruptions_left = [interruption]

    def interrupt_then_walk(top, *args, **kwargs):
        if interruptions_left and top == app.config['UPLOAD_FOLDER']:
            interruptions_left.pop()()
        return walk(top, *args, **kwargs)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(os, 'walk', interrupt_then_walk)
        yield


def _leave_a_file(app, user, name, written_ago):
    folder = Path(app.config['UPLOAD_FOLDER']) / str(user.id)
    folder.mkdir(parents=True, exist_ok=True)
    left = folder / name
    left.write_bytes(DOCUMENT)
    written_at = time.time() - written_ago.total_seconds()
    os.utime(left, (written_at, written_at))
    return left


@pytest.mark.parametrize('upload_interrupted', [
    pytest.param(_upload_interrupted_once_it_has_written_its_file, id='once it has written its file'),
    pytest.param(_upload_interrupted_before_it_saves_the_attachment, id='before it saves the attachment'),
    pytest.param(_upload_interrupted_before_it_names_its_file, id='before it names its file'),
])
def test_cleanup_beside_an_upload_leaves_its_document(app, uploader_headers, admin_headers, upload_interrupted):
    cleanups = []

    with upload_interrupted(app, lambda: cleanups.append(_meanwhile(lambda: _clean_up(app, admin_headers)))):
        uploaded = _upload(app, uploader_headers)

    [cleanup] = cleanups
    assert cleanup.status_code == OK, cleanup.get_json()
    assert uploaded.status_code == CREATED, uploaded.get_json()
    assert _document_kept_for(uploaded) == DOCUMENT
    assert _orphans_counted(cleanup) == 0


def test_an_upload_that_finishes_while_cleanup_lists_the_files_keeps_its_document(
        app, uploader_headers, admin_headers):
    uploads = []
    reviewed = _preview_selection(app, admin_headers)

    with _cleanup_interrupted_as_it_lists_the_files(
            app, lambda: uploads.append(_meanwhile(lambda: _upload(app, uploader_headers)))):
        cleanup = _clean_up(app, admin_headers, selection=reviewed)

    [uploaded] = uploads
    assert uploaded.status_code == CREATED, uploaded.get_json()
    assert cleanup.status_code == OK, cleanup.get_json()
    assert _document_kept_for(uploaded) == DOCUMENT
    assert _orphans_counted(cleanup) == 0


def test_a_file_left_by_an_upload_that_never_finished_is_removed(app, user, admin_headers):
    left = _leave_a_file(app, user, STORED_NAME + UPLOAD_TEMPORARY_SUFFIX, written_ago=ABANDONED)

    cleanup = _clean_up(app, admin_headers)

    assert _orphans_counted(cleanup) == 1
    assert not left.exists()


@pytest.mark.parametrize('preview', [True, False], ids=['preview', 'cleanup'])
def test_a_temporary_file_that_may_still_be_an_upload_is_left_alone(app, user, admin_headers, preview):
    being_written = _leave_a_file(
        app, user, STORED_NAME + UPLOAD_TEMPORARY_SUFFIX, written_ago=STILL_IN_PROGRESS)

    cleanup = _clean_up(app, admin_headers, preview=preview)

    assert _orphans_counted(cleanup) == 0
    assert being_written.exists()


def test_the_temporary_file_of_a_saved_attachment_is_kept(app, user, admin_headers):
    """An upload stopped after it saved the attachment leaves the document's only copy under this name."""
    only_copy = _leave_a_file(app, user, STORED_NAME + UPLOAD_TEMPORARY_SUFFIX, written_ago=ABANDONED)
    db.session.add(Attachment(
        user_id=user.id, filename=STORED_NAME, filepath=str(only_copy.with_name(STORED_NAME)),
        file_type=DOCUMENT_TYPE, file_size=len(DOCUMENT)))
    db.session.commit()

    cleanup = _clean_up(app, admin_headers)

    assert _orphans_counted(cleanup) == 0
    assert only_copy.read_bytes() == DOCUMENT
