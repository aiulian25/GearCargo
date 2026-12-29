"""FIX-006: a schedule with no enabled external destination only saves locally.

It asks for no transfer, reads no archive for one, retries nothing and raises
no "external copy failed" notice. A destination that really fails still
retries and tells the owner.
"""
from datetime import datetime, timezone

import pytest

import app.services as services
from app import db
from app.models import Backup, BackupSchedule, ScheduledEffect
from app.services.scheduled_effects import RETRY_NEEDED_MESSAGE, process_scheduled_effects
from app.services.scheduler_ownership import run_due_job
from tests.test_backup_notices import DELIVERY_JOB, RETRY_LIMIT, _deliver
from tests.test_mutation_retries import operation
from tests.test_scheduler_coordination import definition

BACKUP_JOB = 'fixture'
TRANSPORT_ERROR = 'connection refused'
DESTINATION = {'id': 'nas', 'name': 'NAS', 'provider': 'webdav', 'enabled': True,
               'external_url': 'https://nas.example.invalid/dav', 'external_api_key': 'k', 'external_path': '/GearCargo'}
DISABLED_DESTINATION = {**DESTINATION, 'enabled': False}


@pytest.fixture()
def transport(monkeypatch):
    """Every external transfer the code attempts, failing unless told otherwise."""
    attempts = []
    outcome = {'error': TRANSPORT_ERROR}

    def send(backup_data, destination, filename=None):
        attempts.append(destination.name)
        return ({'ok': True}, None) if outcome['error'] is None else (None, outcome['error'])

    monkeypatch.setattr('app.routes.backup.send_to_external_server', send)
    monkeypatch.setattr(services, 'send_backup_notification', lambda *args, **kwargs: None)
    attempts_and_outcome = (attempts, outcome)
    return attempts_and_outcome


def due_schedule(user_id, destinations=None, **fields):
    now = datetime.now(timezone.utc)
    schedule = BackupSchedule(user_id=user_id, enabled=True, frequency='weekly', day_of_week=now.weekday(),
                              hour=now.hour, notify_on_success=False, notify_on_failure=True, **fields)
    if destinations is not None:
        schedule.set_external_destinations(destinations)
        schedule.external_enabled = any(item['enabled'] for item in destinations)
    db.session.add(schedule)
    db.session.commit()
    return schedule


def run_schedule_then_delivery(app):
    assert run_due_job(app, BACKUP_JOB, definition(app, services.process_scheduled_backups))
    return definition(app, process_scheduled_effects, name=DELIVERY_JOB)


def saved_backup():
    db.session.expire_all()
    return Backup.query.one()


LOCAL_ONLY = pytest.mark.parametrize('destinations, legacy', [
    (None, {}), ([], {}), ([DISABLED_DESTINATION], {}),
    (None, {'external_enabled': False, 'external_url': 'https://old.example.invalid/dav'}),
], ids=['never configured', 'no destinations', 'all disabled', 'legacy field switched off'])


@LOCAL_ONLY
def test_a_local_only_schedule_completes_without_any_external_work(app, user, transport, sent_pushes, destinations, legacy):
    attempts, _ = transport
    due_schedule(user.id, destinations, **legacy)

    delivery = run_schedule_then_delivery(app)

    backup = saved_backup()
    assert (backup.status, backup.error_message) == ('completed', None)
    assert BackupSchedule.query.one().last_status == 'completed'
    assert ScheduledEffect.query.filter_by(kind='backup').count() == 0
    for _ in range(RETRY_LIMIT + 1):
        _deliver(app, delivery)
    assert attempts == [] and sent_pushes == []


@LOCAL_ONLY
def test_the_immediate_fallback_also_skips_a_local_only_schedule(app, user, transport, destinations, legacy):
    attempts, _ = transport
    due_schedule(user.id, destinations, **legacy)

    services.process_scheduled_backups(app)

    backup = saved_backup()
    assert (backup.status, backup.error_message) == ('completed', None) and attempts == []


def test_a_destination_that_fails_still_retries_and_tells_the_owner(app, user, transport, sent_pushes):
    attempts, _ = transport
    due_schedule(user.id, [DESTINATION, DISABLED_DESTINATION])
    delivery = run_schedule_then_delivery(app)
    assert ScheduledEffect.query.filter_by(kind='backup').one().status == 'pending'

    assert _deliver(app, delivery)
    db.session.expire_all()
    assert ScheduledEffect.query.one().status == 'retry' and saved_backup().error_message == RETRY_NEEDED_MESSAGE
    assert attempts == ['NAS'] and sent_pushes == []

    for _ in range(RETRY_LIMIT):
        _deliver(app, delivery)
    db.session.expire_all()
    assert ScheduledEffect.query.one().status == 'failed'
    assert attempts == ['NAS'] * RETRY_LIMIT and len(sent_pushes) == 1


def test_a_destination_that_recovers_is_delivered_once_and_clears_the_retry_mark(app, user, transport, sent_pushes):
    attempts, outcome = transport
    due_schedule(user.id, [DESTINATION])
    delivery = run_schedule_then_delivery(app)
    assert _deliver(app, delivery)
    outcome['error'] = None
    assert _deliver(app, delivery)
    db.session.expire_all()
    assert ScheduledEffect.query.one().status == 'sent' and saved_backup().error_message is None
    _deliver(app, delivery)
    assert attempts == ['NAS', 'NAS'] and sent_pushes == []


@pytest.mark.parametrize('remaining', [[], [DISABLED_DESTINATION]], ids=['removed', 'disabled'])
def test_removing_the_last_destination_before_a_retry_cancels_the_delivery(app, user, transport, sent_pushes, monkeypatch, remaining):
    attempts, _ = transport
    due_schedule(user.id, [DESTINATION])
    delivery = run_schedule_then_delivery(app)
    assert _deliver(app, delivery)
    assert saved_backup().error_message == RETRY_NEEDED_MESSAGE

    schedule = BackupSchedule.query.one()
    schedule.set_external_destinations(remaining)
    schedule.external_enabled = False
    db.session.commit()
    monkeypatch.setattr('pathlib.Path.read_bytes', lambda path: pytest.fail('the archive was read for no destination'))

    for _ in range(RETRY_LIMIT + 1):
        _deliver(app, delivery)
    db.session.expire_all()
    effect = ScheduledEffect.query.one()
    assert (effect.status, effect.attempts, effect.payload) == ('cancelled', 2, None)
    assert saved_backup().error_message is None
    assert attempts == ['NAS'] and sent_pushes == []


def test_an_explicit_send_without_a_destination_still_says_so(app, client, user, auth_headers, transport):
    attempts, _ = transport
    due_schedule(user.id, [DISABLED_DESTINATION])
    response = client.post('/api/backup/send-external', headers=operation(auth_headers(user.id)), json={})
    assert response.status_code == 400 and 'not configured' in response.json['error']
    assert attempts == []
