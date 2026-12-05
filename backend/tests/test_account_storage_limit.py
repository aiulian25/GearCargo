"""M-6: an ordinary account keeps at most USER_STORAGE_LIMIT_MB of attachments and stored backups."""
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
import zipfile

import pytest

import app.services as services
from app import db
from app.models import Attachment, Backup, BackupSchedule, User
from app.routes import backup
from app.services import account_storage
from app.services.account_storage import BYTES_PER_MEGABYTE, LIMIT_REACHED_CODE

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
    monkeypatch.setattr(backup, '_is_allowed_webdav_url', lambda url: True)
    monkeypatch.setattr(backup, '_resolve_webdav_auth', lambda *args: (('user', 'password'), None))
    monkeypatch.setattr(backup, '_safe_webdav_request',
                        lambda *args, **kwargs: SimpleNamespace(status_code=200, content=archive))

    response = client.post(EXTERNAL_RESTORE_URL, headers=auth_headers(target.id),
                           json={'filename': 'remote.zip', 'url': 'https://backup.invalid'})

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

    account_storage.ensure_room(user, LIMIT_BYTES, replacing=replaced)
    with pytest.raises(account_storage.StorageLimitReached):
        account_storage.ensure_room(user, LIMIT_BYTES + 1, replacing=replaced)


def test_administrators_see_what_each_account_keeps(app, client, user, auth_headers):
    administrator = account('administrator', is_admin=True)
    fill(app, 'UPLOAD_FOLDER', user.id, LIMIT_BYTES // 2)

    response = client.get(ADMIN_USERS_URL, headers=auth_headers(administrator.id, is_admin=True))

    assert response.status_code == 200, response.json
    listed = {item['id']: item for item in response.json['users']}
    assert listed[user.id]['storage_used'] == LIMIT_BYTES - LIMIT_BYTES // 2
    assert listed[user.id]['storage_limit_human'] == '1.0 MB'
    assert listed[administrator.id]['storage_limit_human'] is None
