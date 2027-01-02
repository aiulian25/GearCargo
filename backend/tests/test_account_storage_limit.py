"""M-6: an ordinary account keeps at most USER_STORAGE_LIMIT_MB of attachments and stored backups."""
from datetime import datetime, timezone
from io import BytesIO
import os
from pathlib import Path
import threading
from types import SimpleNamespace
import zipfile

import pytest

import app.services as services
from app import db
from app.models import Attachment, Backup, BackupSchedule, User
from app.routes import backup
from app.services import account_storage
from app.services.account_storage import BYTES_PER_MEGABYTE, LIMIT_REACHED_CODE
from tests.streamed_response import remote_file

LIMIT_MEGABYTES = 1
LIMIT_BYTES = LIMIT_MEGABYTES * BYTES_PER_MEGABYTE
PDF = b'%PDF-1.4\n% storage limit fixture\n%%EOF\n'
FILLER = 'filler.bin'
PADDING_BYTES = 1024
FITTING_UPLOADS = 3
UPLOAD_ATTEMPTS = FITTING_UPLOADS + 2
ONE_BYTE_SHORT = -1
EXACTLY_ENOUGH = 0
ATTACHMENTS_URL = '/api/attachments'
UPLOAD_URL = '/api/backup/upload'
IMPORT_URL = '/api/backup/import'
EXTERNAL_RESTORE_URL = '/api/backup/external/restore'
ADMIN_USERS_URL = '/api/admin/users'
LIMIT_MESSAGE = 'Storage limit reached'
GENERATED_BACKUP_REQUESTS = [
    ('/api/backup/run-now', {'include_attachments': False}),
    ('/api/backup/export', {'format': 'zip', 'include_attachments': False, 'save_to_storage': True}),
]
REMOTE_RESTORE_REQUEST = {'filename': 'remote.zip', 'url': 'https://backup.invalid'}
SECOND_WRITER_FILE = 'second-writer.bin'
SECOND_WRITER_BYTES = LIMIT_BYTES // 2
# With the account's lock held by the first writer the second cannot finish; the first waits this long for it.
SECOND_WRITER_WAIT_SECONDS = 0.5
# The reproduction of audit C-01: two writes that each fit a 1 MB limit, and together do not.
AUDIT_WRITE_BYTES = 614_400


@pytest.fixture(autouse=True)
def small_limit(app):
    app.config['USER_STORAGE_LIMIT_MB'] = LIMIT_MEGABYTES


def fill(app, setting, user_id, free_bytes):
    """Fill the account's folder so that `free_bytes` of the limit stay unused."""
    folder = Path(app.config[setting]) / str(user_id)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / FILLER).write_bytes(bytes(LIMIT_BYTES - free_bytes))
    return folder


def assert_refused(response):
    assert response.status_code == 413, response.json
    assert response.json['code'] == LIMIT_REACHED_CODE
    assert LIMIT_MESSAGE in response.json['error']


def upload_attachment(client, headers):
    return client.post(ATTACHMENTS_URL, headers=headers, data={'file': (BytesIO(PDF), 'receipt.pdf')})


def upload_backup(client, headers, content, name):
    return client.post(UPLOAD_URL, headers=headers, data={'file': (BytesIO(content), name)})


def backup_with_receipt(user, tmp_path):
    receipt = tmp_path / 'receipt.pdf'
    receipt.write_bytes(PDF)
    db.session.add(Attachment(user_id=user.id, filename='receipt.pdf', filepath=str(receipt)))
    db.session.commit()
    archive, _ = backup.create_backup_zip(user)
    return archive.getvalue()


def account(name, is_admin=False):
    created = User(username=name, email=f'{name}@example.invalid', is_active=True, is_admin=is_admin)
    created.set_password('TestOnlyPassword123!')
    db.session.add(created)
    db.session.commit()
    return created


def serve_remote_archive(monkeypatch, archive):
    monkeypatch.setattr(backup, '_is_allowed_webdav_url', lambda url: True)
    monkeypatch.setattr(backup, '_resolve_webdav_auth', lambda *args: (('user', 'password'), None))
    monkeypatch.setattr(backup, '_safe_webdav_request', lambda *args, **kwargs: remote_file(archive))


def generated_backup_request(url, payload):
    return lambda client, headers, archive: client.post(url, headers=headers, json=payload)


def race_second_writer(app, monkeypatch, user_id, setting, size):
    """A second writer of the same account, started the moment the first has read what the account keeps.

    That is the window of audit C-01: neither file is on disk yet, so both writers used to be admitted.
    Returns the thread and the list that receives whether the second writer was admitted.
    """
    admitted = []
    writer_account = SimpleNamespace(id=user_id, is_admin=False)
    target = Path(app.config[setting]) / str(user_id) / SECOND_WRITER_FILE

    def write():
        with app.app_context():
            try:
                with account_storage.reserved_room(writer_account, size):
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(bytes(size))
            except account_storage.StorageLimitReached:
                admitted.append(False)
                return
            admitted.append(True)

    second_writer = threading.Thread(target=write)
    count_kept_bytes = account_storage.used_bytes

    def count_then_let_the_second_writer_in(counted_user_id):
        used = count_kept_bytes(counted_user_id)
        first_writer_is_counting = second_writer.ident is None
        if first_writer_is_counting:
            second_writer.start()
            second_writer.join(SECOND_WRITER_WAIT_SECONDS)
        return used

    monkeypatch.setattr(account_storage, 'used_bytes', count_then_let_the_second_writer_in)
    return second_writer, admitted


@pytest.mark.parametrize('spare, status, code, kept', [
    (ONE_BYTE_SHORT, 413, LIMIT_REACHED_CODE, 0),
    (EXACTLY_ENOUGH, 201, None, 1),
], ids=['one-byte-short', 'exactly-enough'])
def test_an_attachment_is_kept_only_when_it_fits(app, client, user, auth_headers, spare, status, code, kept):
    folder = fill(app, 'UPLOAD_FOLDER', user.id, len(PDF) + spare)

    response = upload_attachment(client, auth_headers(user.id))

    assert response.status_code == status, response.json
    assert response.json.get('code') == code
    assert Attachment.query.filter_by(user_id=user.id).count() == kept
    assert len(list(folder.iterdir())) == 1 + kept


def test_backup_uploads_are_stored_until_the_limit_then_refused(app, client, user, auth_headers):
    archive, _ = backup.create_backup_zip(user)
    content = archive.getvalue()
    folder = fill(app, 'BACKUP_FOLDER', user.id, FITTING_UPLOADS * len(content) + len(content) // 2)
    headers = auth_headers(user.id)

    statuses = [upload_backup(client, headers, content, f'parked-{index}.zip').status_code
                for index in range(UPLOAD_ATTEMPTS)]

    assert statuses == [200] * FITTING_UPLOADS + [413] * (UPLOAD_ATTEMPTS - FITTING_UPLOADS)
    assert len(list(folder.iterdir())) == 1 + FITTING_UPLOADS


def test_a_stored_upload_must_pass_the_restore_checks(app, client, user, auth_headers):
    archive, _ = backup.create_backup_zip(user)
    with zipfile.ZipFile(archive, 'a') as padded:
        padded.writestr('padding.bin', bytes(PADDING_BYTES))

    response = upload_backup(client, auth_headers(user.id), archive.getvalue(), 'parked.zip')

    assert response.status_code == 400, response.json
    assert not (Path(app.config['BACKUP_FOLDER']) / str(user.id) / 'parked.zip').exists()


@pytest.mark.parametrize('url, payload', GENERATED_BACKUP_REQUESTS, ids=['run-now', 'export-and-store'])
def test_a_generated_backup_that_does_not_fit_is_refused_and_recorded(app, client, user, auth_headers, url, payload):
    folder = fill(app, 'BACKUP_FOLDER', user.id, 1)

    assert_refused(client.post(url, headers=auth_headers(user.id), json=payload))

    assert [path.name for path in folder.iterdir()] == [FILLER]
    record = Backup.query.filter_by(user_id=user.id).one()
    assert record.status == 'failed' and LIMIT_MESSAGE in record.error_message


def test_a_scheduled_backup_that_does_not_fit_fails_with_the_reason(app, user, monkeypatch):
    now = datetime.now(timezone.utc)
    db.session.add(BackupSchedule(user_id=user.id, enabled=True, frequency='weekly',
                                  day_of_week=now.weekday(), hour=now.hour))
    db.session.commit()
    folder = fill(app, 'BACKUP_FOLDER', user.id, 1)
    monkeypatch.setattr(services, 'send_backup_notification', lambda *args, **kwargs: None)

    services.process_scheduled_backups(app)

    db.session.expire_all()
    schedule = BackupSchedule.query.filter_by(user_id=user.id).one()
    assert schedule.last_status == 'failed' and LIMIT_MESSAGE in schedule.last_error
    assert Backup.query.filter_by(user_id=user.id).one().status == 'failed'
    assert [path.name for path in folder.iterdir()] == [FILLER]


@pytest.mark.parametrize('spare, status, code, restored', [
    (ONE_BYTE_SHORT, 413, LIMIT_REACHED_CODE, 0),
    (EXACTLY_ENOUGH, 200, None, 1),
], ids=['one-byte-short', 'exactly-enough'])
def test_a_restore_adds_files_only_when_they_fit(app, client, user, auth_headers, tmp_path,
                                                 spare, status, code, restored):
    archive = backup_with_receipt(user, tmp_path)
    target = account('restored')
    folder = fill(app, 'UPLOAD_FOLDER', target.id, len(PDF) + spare)

    response = client.post(IMPORT_URL, headers=auth_headers(target.id),
                           data={'file': (BytesIO(archive), 'backup.zip')})

    assert response.status_code == status, response.json
    assert response.json.get('code') == code
    assert Attachment.query.filter_by(user_id=target.id).count() == restored
    assert len(list(folder.iterdir())) == 1 + restored


def test_a_remote_restore_that_does_not_fit_keeps_no_copy_and_restores_nothing(app, client, user, auth_headers,
                                                                              tmp_path, monkeypatch):
    archive = backup_with_receipt(user, tmp_path)
    target = account('restored')
    folder = fill(app, 'BACKUP_FOLDER', target.id, len(archive) - 1)
    serve_remote_archive(monkeypatch, archive)

    response = client.post(EXTERNAL_RESTORE_URL, headers=auth_headers(target.id), json=REMOTE_RESTORE_REQUEST)

    assert_refused(response)
    assert [path.name for path in folder.iterdir()] == [FILLER]
    assert Attachment.query.filter_by(user_id=target.id).count() == 0


@pytest.mark.parametrize('is_admin, limit_megabytes', [(True, LIMIT_MEGABYTES), (False, 0)],
                         ids=['administrator', 'limit-off'])
def test_administrators_and_a_limit_of_zero_are_not_limited(app, client, user, auth_headers,
                                                            is_admin, limit_megabytes):
    user.is_admin = is_admin
    db.session.commit()
    app.config['USER_STORAGE_LIMIT_MB'] = limit_megabytes
    fill(app, 'UPLOAD_FOLDER', user.id, 0)

    response = upload_attachment(client, auth_headers(user.id, is_admin=is_admin))

    assert response.status_code == 201, response.json


def test_a_file_that_replaces_another_counts_only_what_it_adds(app, user):
    replaced = fill(app, 'BACKUP_FOLDER', user.id, 0) / FILLER

    with account_storage.reserved_room(user, LIMIT_BYTES, replacing=replaced):
        pass
    with pytest.raises(account_storage.StorageLimitReached):
        with account_storage.reserved_room(user, LIMIT_BYTES + 1, replacing=replaced):
            pass


def test_two_simultaneous_writes_that_each_fit_are_not_both_admitted(app, user, monkeypatch):
    first_file = Path(app.config['UPLOAD_FOLDER']) / str(user.id) / FILLER
    first_file.parent.mkdir(parents=True)
    second_writer, second_admitted = race_second_writer(app, monkeypatch, user.id, 'BACKUP_FOLDER',
                                                        AUDIT_WRITE_BYTES)

    with account_storage.reserved_room(user, AUDIT_WRITE_BYTES):
        first_file.write_bytes(bytes(AUDIT_WRITE_BYTES))
    second_writer.join()

    assert second_admitted == [False]
    assert account_storage.used_bytes(user.id) == AUDIT_WRITE_BYTES


@pytest.mark.parametrize('second_writer_setting, status, send', [
    ('BACKUP_FOLDER', 201, lambda client, headers, archive: upload_attachment(client, headers)),
    ('UPLOAD_FOLDER', 200, lambda client, headers, archive: upload_backup(client, headers, archive, 'parked.zip')),
    *[('UPLOAD_FOLDER', 200, generated_backup_request(url, payload)) for url, payload in GENERATED_BACKUP_REQUESTS],
    ('BACKUP_FOLDER', 200, lambda client, headers, archive:
     client.post(IMPORT_URL, headers=headers, data={'file': (BytesIO(archive), 'backup.zip')})),
    ('UPLOAD_FOLDER', 200, lambda client, headers, archive:
     client.post(EXTERNAL_RESTORE_URL, headers=headers, json=REMOTE_RESTORE_REQUEST)),
], ids=['attachment', 'stored-upload', 'run-now', 'export-and-store', 'restore', 'remote-restore'])
def test_a_request_and_a_simultaneous_writer_cannot_both_take_the_last_room(
        app, client, user, auth_headers, tmp_path, monkeypatch, second_writer_setting, status, send):
    archive = backup_with_receipt(user, tmp_path)
    target = account('restored')
    headers = auth_headers(target.id)
    fill(app, second_writer_setting, target.id, SECOND_WRITER_BYTES)
    serve_remote_archive(monkeypatch, archive)
    second_writer, second_admitted = race_second_writer(app, monkeypatch, target.id, second_writer_setting,
                                                        SECOND_WRITER_BYTES)

    response = send(client, headers, archive)
    second_writer.join()

    assert response.status_code == status, response.json
    assert second_admitted == [False]
    assert account_storage.used_bytes(target.id) <= LIMIT_BYTES


def test_administrators_see_what_each_account_keeps(app, client, user, auth_headers):
    administrator = account('administrator', is_admin=True)
    fill(app, 'UPLOAD_FOLDER', user.id, LIMIT_BYTES // 2)

    response = client.get(ADMIN_USERS_URL, headers=auth_headers(administrator.id, is_admin=True))

    assert response.status_code == 200, response.json
    listed = {item['id']: item for item in response.json['users']}
    assert listed[user.id]['storage_used'] == LIMIT_BYTES - LIMIT_BYTES // 2
    assert listed[user.id]['storage_limit_human'] == '1.0 MB'
    assert listed[administrator.id]['storage_limit_human'] is None


# FIX-220: an upload that gets its final name while the folders are being counted is still counted.
def test_a_file_renamed_during_the_count_is_counted_under_its_new_name(app, user, monkeypatch):
    folder = Path(app.config['UPLOAD_FOLDER']) / str(user.id)
    folder.mkdir(parents=True)
    staged, published = folder / 'receipt.pdf.upload', folder / 'receipt.pdf'
    staged.write_bytes(b'x' * 2255)
    (folder / 'earlier.pdf').write_bytes(b'y' * 100)
    real_lstat = os.lstat

    def publish_before_measuring(path):
        if str(path) == str(staged) and staged.exists():
            staged.rename(published)
        return real_lstat(path)

    monkeypatch.setattr(account_storage.os, 'lstat', publish_before_measuring)

    assert account_storage.used_bytes(user.id) == 2355


def test_a_writer_that_counts_during_publication_is_refused_the_room_the_upload_holds(app, user, monkeypatch):
    fill(app, 'BACKUP_FOLDER', user.id, AUDIT_WRITE_BYTES)
    folder = Path(app.config['UPLOAD_FOLDER']) / str(user.id)
    folder.mkdir(parents=True, exist_ok=True)
    staged = folder / 'receipt.pdf.upload'
    staged.write_bytes(b'x' * AUDIT_WRITE_BYTES)
    real_lstat = os.lstat

    def publish_before_measuring(path):
        if str(path) == str(staged) and staged.exists():
            staged.rename(folder / 'receipt.pdf')
        return real_lstat(path)

    monkeypatch.setattr(account_storage.os, 'lstat', publish_before_measuring)

    with pytest.raises(account_storage.StorageLimitReached):
        with account_storage.reserved_room(user, 1):
            pass


def test_a_count_that_keeps_losing_files_keeps_the_largest_it_saw(app, user, monkeypatch):
    folder = Path(app.config['UPLOAD_FOLDER']) / str(user.id)
    folder.mkdir(parents=True)
    (folder / 'kept.pdf').write_bytes(b'y' * 100)
    (folder / 'vanishing.pdf').write_bytes(b'z' * 5)
    real_lstat = os.lstat

    def always_gone(path):
        if str(path).endswith('vanishing.pdf'):
            raise FileNotFoundError(path)
        return real_lstat(path)

    monkeypatch.setattr(account_storage.os, 'lstat', always_gone)

    assert account_storage.used_bytes(user.id) == 100


# FIX-221: a photo is held to the limit at the size it is stored at, not the size that was sent.
def photo(client, headers):
    from tests.test_heic_upload import _heic_bytes
    sent = _heic_bytes(size=(640, 480))
    return sent, client.post(ATTACHMENTS_URL, headers=headers, data={'file': (BytesIO(sent), 'photo.heic')})


def stored_photo_bytes(app, client, auth_headers):
    """What the converted photo takes, measured on an account with room to spare."""
    measuring = account('measuring')
    sent, response = photo(client, auth_headers(measuring.id))
    assert response.status_code == 201, response.json
    stored = account_storage.used_bytes(measuring.id)
    assert stored > len(sent)
    return len(sent), stored


def test_a_photo_that_grows_past_the_limit_when_converted_is_refused_and_leaves_nothing(app, client, user, auth_headers):
    sent_bytes, _ = stored_photo_bytes(app, client, auth_headers)
    folder = fill(app, 'BACKUP_FOLDER', user.id, sent_bytes)

    _, response = photo(client, auth_headers(user.id))

    assert_refused(response)
    assert account_storage.used_bytes(user.id) == LIMIT_BYTES - sent_bytes
    assert Attachment.query.filter_by(user_id=user.id).count() == 0
    assert [path.name for path in folder.iterdir()] == [FILLER]
    assert not (Path(app.config['UPLOAD_FOLDER']) / str(user.id)).exists() \
        or list((Path(app.config['UPLOAD_FOLDER']) / str(user.id)).iterdir()) == []


def test_a_converted_photo_that_fits_exactly_is_kept(app, client, user, auth_headers):
    _, stored_bytes = stored_photo_bytes(app, client, auth_headers)
    fill(app, 'BACKUP_FOLDER', user.id, stored_bytes)

    _, response = photo(client, auth_headers(user.id))

    assert response.status_code == 201, response.json
    assert account_storage.used_bytes(user.id) == LIMIT_BYTES
    kept = Attachment.query.filter_by(user_id=user.id).one()
    assert (kept.original_filename, kept.file_size) == ('photo.heic', stored_bytes)
