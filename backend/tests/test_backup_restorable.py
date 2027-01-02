"""FIX-038: a backup that this installation's own import would refuse is not counted as a backup.

It used to be stored, reported complete, sent to the external destination and allowed to rotate
the older backup that did restore.
"""
import json
from io import BytesIO
from pathlib import Path

import pytest

from app import db
from app.models import Backup, BackupSchedule, Vehicle
from app.models.job_run import ScheduledEffect
from app.routes.backup import get_backup_folder
from app.services import import_budget, process_scheduled_backups
from app.services.scheduler_ownership import run_due_job
from app.utils.timeutils import utc_naive_now
from tests.test_scheduler_coordination import definition

RUN_NOW_URL = '/api/backup/run-now'
EXPORT_URL = '/api/backup/export'
IMPORT_URL = '/api/backup/import'
PASSPHRASE = 'a passphrase for stored backups'
EARLIER_BACKUP = 'earlier.zip'
VEHICLES = 2


@pytest.fixture()
def account(app, user, client, auth_headers, monkeypatch):
    """One car, a stored backup of it that restores, and a schedule that keeps a single backup and sends it on."""
    sent = []
    monkeypatch.setattr('app.routes.backup.send_to_all_external_destinations',
                        lambda content, schedule, filename=None: sent.append(content) or (['NAS'], []))
    headers = auth_headers(user.id)
    db.session.add(Vehicle(user_id=user.id, name='First car'))
    db.session.commit()
    earlier = client.post(EXPORT_URL, headers=headers, json={'format': 'zip', 'include_attachments': False})
    folder = Path(get_backup_folder()) / str(user.id)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / EARLIER_BACKUP).write_bytes(earlier.data)
    now = utc_naive_now()
    schedule = BackupSchedule(user_id=user.id, enabled=True, frequency='weekly', day_of_week=now.weekday(),
                              hour=now.hour, max_backups=1, retention_days=1, external_enabled=True,
                              notify_on_success=True, notify_on_failure=True, include_attachments=False)
    schedule.set_external_destinations([{'id': 'nas', 'name': 'NAS', 'enabled': True,
                                         'external_url': 'https://nas.example.invalid/dav'}])
    db.session.add_all([schedule, Vehicle(user_id=user.id, name='Second car')])
    db.session.commit()
    return {'headers': headers, 'folder': folder, 'sent': sent, 'earlier': earlier.data}


def _stored(folder):
    return sorted(path.name for path in folder.iterdir())


def _preview(client, headers, content, name='backup.zip', **form):
    return client.post(IMPORT_URL, headers=headers, data={'file': (BytesIO(content), name), 'preview': 'true', **form})


@pytest.mark.parametrize('protection', [{}, {'encrypt': True, 'passphrase': PASSPHRASE}], ids=['plain', 'protected'])
def test_a_backup_on_request_beyond_the_import_limit_is_refused_and_displaces_nothing(
        client, account, monkeypatch, protection):
    monkeypatch.setattr(import_budget, 'MAX_IMPORT_RECORDS', VEHICLES - 1)

    response = client.post(RUN_NOW_URL, headers=account['headers'],
                           json={'include_attachments': False, 'send_external': True, **protection})

    assert response.status_code == 400, response.json
    assert response.json['code'] == import_budget.NOT_RESTORABLE_CODE
    assert 'more records' in response.json['error'] and 'CSV' in response.json['error']
    assert _stored(account['folder']) == [EARLIER_BACKUP]
    assert account['sent'] == []
    failed = Backup.query.filter_by(backup_type='manual').one()
    assert (failed.status, failed.filename) == ('failed', None)
    assert failed.error_message == response.json['error']
    monkeypatch.undo()
    assert _preview(client, account['headers'], account['earlier']).status_code == 200


@pytest.mark.parametrize('protection', [{}, {'encrypt': True, 'passphrase': PASSPHRASE}], ids=['plain', 'protected'])
def test_a_backup_exactly_at_the_import_limit_is_stored_and_restores(client, account, monkeypatch, protection):
    monkeypatch.setattr(import_budget, 'MAX_IMPORT_RECORDS', VEHICLES)

    response = client.post(RUN_NOW_URL, headers=account['headers'],
                           json={'include_attachments': False, **protection})

    assert response.status_code == 200, response.json
    stored = Path(Backup.query.filter_by(backup_type='manual').one().filepath)
    preview = _preview(client, account['headers'], stored.read_bytes(), stored.name,
                       **({'passphrase': PASSPHRASE} if protection else {}))
    assert preview.status_code == 200, preview.json


def test_a_scheduled_backup_beyond_the_import_limit_fails_without_delivery_rotation_or_a_success_notice(
        app, account, monkeypatch, sent_pushes):
    monkeypatch.setattr(import_budget, 'MAX_IMPORT_RECORDS', VEHICLES - 1)

    run_due_job(app, 'send_scheduled_backups', definition(app, process_scheduled_backups,
                                                          name='send_scheduled_backups'))

    db.session.expire_all()
    scheduled = Backup.query.filter_by(backup_type='scheduled').one()
    assert scheduled.status == 'failed' and 'more records' in scheduled.error_message
    assert _stored(account['folder']) == [EARLIER_BACKUP]
    assert ScheduledEffect.query.filter_by(kind='backup').count() == 0 and account['sent'] == []
    assert BackupSchedule.query.one().last_status == 'failed'
    assert [push['title'] for push in sent_pushes] == ['Backup Failed']


def test_a_download_beyond_the_import_limit_is_refused_as_a_backup(client, account, monkeypatch):
    monkeypatch.setattr(import_budget, 'MAX_IMPORT_RECORDS', VEHICLES - 1)

    response = client.post(EXPORT_URL, headers=account['headers'],
                           json={'format': 'zip', 'include_attachments': False, 'save_to_storage': True})

    assert response.status_code == 400 and response.json['code'] == import_budget.NOT_RESTORABLE_CODE
    assert _stored(account['folder']) == [EARLIER_BACKUP]


def test_the_data_export_still_gives_every_record_and_says_it_is_not_a_backup(client, account, monkeypatch):
    monkeypatch.setattr(import_budget, 'MAX_IMPORT_RECORDS', VEHICLES - 1)

    response = client.post(EXPORT_URL, headers=account['headers'], json={'format': 'json'})

    assert response.status_code == 200
    exported = json.loads(response.data)
    assert len(exported['vehicles']) == VEHICLES
    assert import_budget.NOT_RESTORABLE_CODE in [item['code'] for item in exported['warnings']]


def test_a_backup_document_over_the_value_or_size_limit_is_refused_too(client, account, monkeypatch):
    monkeypatch.setattr(import_budget, 'MAX_JSON_VALUES', 1)

    values = client.post(RUN_NOW_URL, headers=account['headers'], json={'include_attachments': False})
    monkeypatch.undo()
    monkeypatch.setattr('app.routes.backup.send_to_all_external_destinations', lambda *a, **k: ([], []))
    monkeypatch.setattr(import_budget, 'MAX_JSON_DOCUMENT_BYTES', 1)
    size = client.post(RUN_NOW_URL, headers=account['headers'], json={'include_attachments': False})

    assert (values.status_code, size.status_code) == (400, 400)
    assert 'more values' in values.json['error'] and 'larger than an import reads' in size.json['error']
    assert _stored(account['folder']) == [EARLIER_BACKUP]
