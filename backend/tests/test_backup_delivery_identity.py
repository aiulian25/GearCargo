"""FIX-238: a queued external delivery sends the backup it was queued for, or nothing."""
import json
from datetime import datetime
from pathlib import Path

import pytest

from app import db
from app.models import Backup, BackupSchedule
from app.models.job_run import ScheduledEffect
from app.services import process_scheduled_backups
from app.services.scheduled_effects import (
    ARCHIVE_DIGEST_FIELD, ARCHIVE_GONE_MESSAGE, RETRY_NEEDED_MESSAGE, process_scheduled_effects,
)
from app.services.scheduler_ownership import run_due_job
from app.utils.encryption import decrypt_field, encrypt_field
from app.utils.timeutils import utc_naive_now
from tests.test_scheduler_coordination import definition

REPLACEMENT = b'a different backup uploaded under the same name'
LONG_AGO = datetime(2000, 1, 1)


@pytest.fixture()
def sent(monkeypatch):
    """What reached the destination; `sent.errors` makes the next sends fail."""
    recorded = []

    def send(content, schedule, filename=None):
        recorded.append(content)
        return [], list(send.errors)

    send.errors = []
    monkeypatch.setattr('app.routes.backup.send_to_all_external_destinations', send)
    return recorded, send


@pytest.fixture()
def queued(app, user, sent):
    """A scheduled backup on disk with its delivery waiting. Returns (history row, stored path, queued bytes)."""
    now = utc_naive_now()
    schedule = BackupSchedule(user_id=user.id, enabled=True, frequency='weekly', day_of_week=now.weekday(),
                              hour=now.hour, external_enabled=True)
    schedule.set_external_destinations([{'id': 'nas', 'name': 'NAS', 'enabled': True,
                                         'external_url': 'https://nas.example.invalid/dav'}])
    db.session.add(schedule)
    db.session.commit()
    assert run_due_job(app, 'send_scheduled_backups', definition(app, process_scheduled_backups,
                                                                 name='send_scheduled_backups'))
    backup = Backup.query.one()
    stored = Path(backup.filepath)
    assert sent[0] == [] and _delivery().status == 'pending'
    return backup, stored, stored.read_bytes()


def _delivery():
    db.session.expire_all()
    return ScheduledEffect.query.filter_by(kind='backup').one()


def _deliver(app):
    assert run_due_job(app, 'scheduled_deliveries', definition(app, process_scheduled_effects,
                                                               name='scheduled_deliveries'))
    return _delivery()


def _deliver_again(app):
    """The next pass of the delivery job, without waiting out the delivery's and the job's intervals."""
    ScheduledEffect.query.update({'next_attempt_at': LONG_AGO})
    db.session.commit()
    process_scheduled_effects(app)
    return _delivery()


def test_the_queued_backup_is_what_arrives(app, queued, sent):
    _, _, queued_bytes = queued

    assert _deliver(app).status == 'sent'
    assert sent[0] == [queued_bytes]


def test_an_upload_under_the_same_name_is_never_sent_in_its_place(app, queued, sent):
    backup, stored, _ = queued
    stored.unlink()
    stored.write_bytes(REPLACEMENT)

    delivery = _deliver(app)

    assert sent[0] == []
    assert delivery.status == 'cancelled'
    assert db.session.get(Backup, backup.id).error_message == ARCHIVE_GONE_MESSAGE


def test_a_deleted_backup_cancels_its_delivery_instead_of_retrying(app, queued, sent):
    backup, stored, _ = queued
    stored.unlink()

    delivery = _deliver(app)

    assert sent[0] == []
    assert (delivery.status, delivery.attempts) == ('cancelled', 1)
    assert db.session.get(Backup, backup.id).error_message == ARCHIVE_GONE_MESSAGE


def test_a_failed_send_retries_with_the_same_bytes_and_a_later_replacement_is_not_sent(app, queued, sent):
    backup, stored, queued_bytes = queued
    recorded, send = sent
    send.errors = ['destination unreachable']

    assert _deliver(app).status == 'retry'
    assert db.session.get(Backup, backup.id).error_message == RETRY_NEEDED_MESSAGE

    send.errors = []
    assert _deliver_again(app).status == 'sent'
    assert recorded == [queued_bytes, queued_bytes]


def test_a_backup_deleted_between_a_failed_send_and_its_retry_is_not_replaced(app, queued, sent):
    _, stored, queued_bytes = queued
    recorded, send = sent
    send.errors = ['destination unreachable']
    _deliver(app)
    stored.write_bytes(REPLACEMENT)
    send.errors = []

    assert _deliver_again(app).status == 'cancelled'
    assert recorded == [queued_bytes]


def test_storage_that_is_away_keeps_the_delivery_for_a_retry(app, queued, sent):
    _, stored, queued_bytes = queued
    away = stored.parent.with_name(stored.parent.name + '.away')
    stored.parent.rename(away)

    assert _deliver(app).status == 'retry'
    assert sent[0] == []

    away.rename(stored.parent)
    assert _deliver_again(app).status == 'sent'
    assert sent[0] == [queued_bytes]


@pytest.mark.parametrize('stored_bytes, status', [(None, 'sent'), (REPLACEMENT, 'cancelled')],
                         ids=['unchanged file', 'file of another size'])
def test_a_delivery_queued_before_digests_is_held_to_the_recorded_size(app, queued, sent, stored_bytes, status):
    _, stored, queued_bytes = queued
    delivery = _delivery()
    payload = json.loads(decrypt_field(delivery.payload))
    del payload[ARCHIVE_DIGEST_FIELD]
    delivery.payload = encrypt_field(json.dumps(payload))
    db.session.commit()
    if stored_bytes is not None:
        stored.write_bytes(stored_bytes)

    assert _deliver(app).status == status
    assert sent[0] == ([queued_bytes] if status == 'sent' else [])
