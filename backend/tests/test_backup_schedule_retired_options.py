"""FIX-031: a schedule update cannot select a cloud provider or an incremental backup.

Nothing in the scheduler acts on those three fields. Sending back what is
stored, or the supported default, still works, so existing clients and rows
keep saving; reading them is unchanged.
"""
import zipfile
from datetime import datetime, timezone

import pytest

import app.services as services
from app import db
from app.models.backup import Backup, BackupSchedule
from app.routes.backup import UNSUPPORTED_SCHEDULE_OPTION_ERROR

SCHEDULE_PATH = '/api/backup/schedule'
SUPPORTED_DEFAULTS = {'backup_type': 'full', 'cloud_enabled': False, 'cloud_provider': None}
LEGACY_ROW = {'backup_type': 'incremental', 'cloud_enabled': True, 'cloud_provider': 'dropbox'}
UNSUPPORTED_CHANGES = [
    pytest.param({'cloud_enabled': True}, 'cloud_enabled', id='cloud on'),
    pytest.param({'cloud_provider': 'google_drive'}, 'cloud_provider', id='provider'),
    pytest.param({'backup_type': 'incremental'}, 'backup_type', id='incremental'),
    pytest.param({'cloud_enabled': True, 'cloud_provider': 'google_drive', 'backup_type': 'incremental'},
                 'backup_type', id='all three'),
]


def put(client, auth, **body):
    return client.put(SCHEDULE_PATH, headers=auth, json=body)


def stored(user_id):
    db.session.expire_all()
    schedule = BackupSchedule.query.filter_by(user_id=user_id).one()
    return {name: getattr(schedule, name) for name in SUPPORTED_DEFAULTS}, schedule


def legacy_schedule(user_id, **fields):
    schedule = BackupSchedule(user_id=user_id, enabled=False, hour=3, **LEGACY_ROW, **fields)
    db.session.add(schedule)
    db.session.commit()
    return schedule


def test_a_default_schedule_saves_when_the_client_echoes_everything_it_read(client, user, auth_headers):
    auth = auth_headers(user.id)
    assert put(client, auth, enabled=False, hour=4).status_code == 200
    read = client.get(SCHEDULE_PATH, headers=auth).json
    assert {name: read[name] for name in SUPPORTED_DEFAULTS} == SUPPORTED_DEFAULTS

    echoed = put(client, auth, **{**read, 'hour': 5})
    assert echoed.status_code == 200, echoed.json
    values, schedule = stored(user.id)
    assert values == SUPPORTED_DEFAULTS and schedule.hour == 5


@pytest.mark.parametrize('change, field', UNSUPPORTED_CHANGES)
@pytest.mark.parametrize('existing', [False, True], ids=['first save', 'existing schedule'])
def test_an_unsupported_selection_is_refused_and_nothing_is_saved(client, user, auth_headers, change, field, existing):
    auth = auth_headers(user.id)
    if existing:
        assert put(client, auth, enabled=False, hour=4).status_code == 200

    refused = put(client, auth, hour=9, **change)

    assert refused.status_code == 400
    assert refused.json == {'error': UNSUPPORTED_SCHEDULE_OPTION_ERROR, 'field': field}
    db.session.expire_all()
    if not existing:
        assert BackupSchedule.query.count() == 0
        return
    values, schedule = stored(user.id)
    assert values == SUPPORTED_DEFAULTS and schedule.hour == 4


def test_a_row_saved_by_an_earlier_release_keeps_working_and_can_only_move_to_supported_values(client, user, auth_headers):
    auth = auth_headers(user.id)
    legacy_schedule(user.id)
    read = client.get(SCHEDULE_PATH, headers=auth).json
    assert {name: read[name] for name in LEGACY_ROW} == LEGACY_ROW

    # Echoing the stored values with another change saves that change and keeps them.
    assert put(client, auth, **{**read, 'hour': 6}).status_code == 200
    values, schedule = stored(user.id)
    assert values == LEGACY_ROW and schedule.hour == 6

    for change, field in (({'cloud_provider': 'onedrive'}, 'cloud_provider'), ({'backup_type': 'differential'}, 'backup_type')):
        refused = put(client, auth, **change)
        assert refused.status_code == 400 and refused.json['field'] == field
    assert stored(user.id)[0] == LEGACY_ROW

    assert put(client, auth, **SUPPORTED_DEFAULTS).status_code == 200
    assert stored(user.id)[0] == SUPPORTED_DEFAULTS
    # Once on the supported values there is no way back.
    assert put(client, auth, **LEGACY_ROW).status_code == 400


def test_a_legacy_row_still_produces_a_complete_archive(app, user, monkeypatch):
    now = datetime.now(timezone.utc)
    legacy_schedule(user.id, frequency='weekly', day_of_week=now.weekday())
    schedule = BackupSchedule.query.one()
    schedule.enabled, schedule.hour, schedule.notify_on_success = True, now.hour, False
    db.session.commit()
    monkeypatch.setattr(services, 'send_backup_notification', lambda *args, **kwargs: None)

    services.process_scheduled_backups(app)

    db.session.expire_all()
    backup = Backup.query.one()
    assert (backup.status, backup.backup_type, backup.cloud_provider, backup.cloud_file_id) == ('completed', 'scheduled', None, None)
    with zipfile.ZipFile(backup.filepath) as archive:
        assert archive.testzip() is None and any(name.endswith('.json') for name in archive.namelist())
