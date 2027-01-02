"""FIX-239: an account whose scheduled backup fails does not stop the backups of the others.

Its failure was logged as an error, which fails the whole job. After five attempts the job
stopped, and the accounts due in later hours got no backup until an operator restarted it.
"""
from datetime import datetime, timezone
from pathlib import Path

import pytest
from sqlalchemy import update

import app.services as services
from app import db
from app.models import Backup, BackupSchedule, User
from app.models.job_run import JobRun
from app.routes.backup import get_backup_folder
from app.services.account_storage import BYTES_PER_MEGABYTE
from app.services.scheduler_ownership import run_due_job
from tests.test_scheduler_coordination import definition

JOB = 'send_scheduled_backups'
ELEVEN = datetime(2026, 12, 31, 11, 0, 0, tzinfo=timezone.utc)
TWELVE = datetime(2026, 12, 31, 12, 0, 0, tzinfo=timezone.utc)
LONG_AGO = datetime(2000, 1, 1)
LIMIT_MEGABYTES = 1


@pytest.fixture()
def clock(monkeypatch):
    """The hour the backup job believes it is."""
    class Clock(datetime):
        current = ELEVEN

        @classmethod
        def now(cls, tz=None):
            return cls.current

    monkeypatch.setattr(services, 'datetime', Clock)
    return Clock


def account(name, hour):
    owner = User(username=name, email=f'{name}@example.invalid', is_active=True)
    owner.set_password('TestOnlyPassword123!')
    db.session.add(owner)
    db.session.flush()
    db.session.add(BackupSchedule(user_id=owner.id, enabled=True, frequency='weekly', day_of_week=ELEVEN.weekday(),
                                  hour=hour, include_attachments=False, notify_on_failure=True))
    db.session.commit()
    return owner.id


def run_the_job(app):
    """One pass of the registered job, made due without waiting out its hour. Returns the job's own state."""
    succeeded = run_due(app, services.process_scheduled_backups)
    return succeeded, JobRun.query.filter_by(job_name=JOB).one().status


def run_due(app, function):
    jobs = definition(app, function, name=JOB)
    with db.engine.begin() as connection:
        connection.execute(update(JobRun).where(JobRun.job_name == JOB).values(next_due_at=LONG_AGO))
    succeeded = run_due_job(app, JOB, jobs)
    db.session.expire_all()
    return succeeded


def outcomes(user_id):
    return [backup.status for backup in Backup.query.filter_by(user_id=user_id).order_by(Backup.id)]


def test_a_full_account_fails_alone_and_the_next_hour_runs_unaided(app, user, clock, sent_pushes):
    app.config['USER_STORAGE_LIMIT_MB'] = LIMIT_MEGABYTES
    full, healthy, later = account('full', 11), account('healthy', 11), account('later', 12)
    folder = Path(get_backup_folder()) / str(full)
    folder.mkdir(parents=True)
    (folder / 'filler.zip').write_bytes(bytes(LIMIT_MEGABYTES * BYTES_PER_MEGABYTE))

    at_eleven = run_the_job(app)

    assert at_eleven == (True, 'idle')
    assert (outcomes(full), outcomes(healthy), outcomes(later)) == (['failed'], ['completed'], [])
    failed = Backup.query.filter_by(user_id=full).one()
    assert 'Storage limit reached' in failed.error_message
    assert BackupSchedule.query.filter_by(user_id=full).one().last_status == 'failed'
    assert [(push['user_id'], push['title']) for push in sent_pushes] == [(full, 'Backup Failed')]

    clock.current = TWELVE
    at_twelve = run_the_job(app)

    assert at_twelve == (True, 'idle')
    assert (outcomes(full), outcomes(healthy), outcomes(later)) == (['failed'], ['completed'], ['completed'])


def test_a_notice_that_cannot_be_sent_does_not_fail_the_job(app, user, clock, monkeypatch):
    owner = account('quiet', 11)

    def unreachable_push_service(*_arguments, **_options):
        raise RuntimeError('push service down')

    monkeypatch.setattr('app.routes.push.send_push_to_user', unreachable_push_service)
    BackupSchedule.query.filter_by(user_id=owner).update({'notify_on_success': True})
    db.session.commit()

    assert run_the_job(app) == (True, 'idle')
    assert outcomes(owner) == ['completed']


def test_a_failure_of_the_job_itself_is_still_retried(app, user, clock):
    account('healthy', 11)

    def backup_then_crash(app):
        services.process_scheduled_backups(app)
        raise RuntimeError('database went away')

    assert not run_due(app, backup_then_crash)
    assert JobRun.query.filter_by(job_name=JOB).one().status == 'retry'
