"""FIX-005: one retention rule for stored personal backups and their history.

A stored backup goes when it is beyond the maximum count or older than the
retention days; the newest one always stays. Back up now and the scheduled
run are driven over the same fixtures.
"""
import json
import os
import time
from datetime import datetime, timedelta, timezone

import pytest

import app.services as services
from app import db
from app.models import Backup, BackupSchedule, ScheduledEffect
from app.routes.backup import get_backup_folder
from app.services import cleanup_old_data
from app.services.backup_retention import apply_retention, expired_archives
from app.utils.encryption import encrypt_field
from app.utils.timeutils import utc_naive_now
from tests.test_backup_retention import _make_user

DAY = 86400
GENEROUS_COUNT = 50
GENEROUS_DAYS = 3650


def folder_of(user_id):
    folder = os.path.join(get_backup_folder(), str(user_id))
    os.makedirs(folder, exist_ok=True)
    return folder


def stored(user_id, name, age_days, *, row_age_days=None, status='completed'):
    """A stored backup of the given age with its history row."""
    path = os.path.join(folder_of(user_id), name)
    with open(path, 'wb') as handle:
        handle.write(b'archive bytes')
    modified = time.time() - age_days * DAY
    os.utime(path, (modified, modified))
    row = Backup(user_id=user_id, backup_type='manual', filename=name, filepath=path, status=status,
                 created_at=utc_naive_now() - timedelta(days=age_days if row_age_days is None else row_age_days))
    db.session.add(row)
    db.session.commit()
    return path


def names(user_id):
    return sorted(os.listdir(folder_of(user_id)))


def history(user_id):
    db.session.expire_all()
    return sorted(row.filename or '(no file)' for row in Backup.query.filter_by(user_id=user_id))


def settings(user_id, max_backups, retention_days, **extra):
    db.session.add(BackupSchedule(user_id=user_id, max_backups=max_backups, retention_days=retention_days, **extra))
    db.session.commit()


def manual_run(app, client, auth_headers, user_id, max_backups, retention_days):
    settings(user_id, max_backups, retention_days, enabled=False)
    response = client.post('/api/backup/run-now', headers=auth_headers(user_id), json={'include_attachments': False})
    assert response.status_code == 200, response.json


def timed_run(app, client, auth_headers, user_id, max_backups, retention_days):
    now = datetime.now(timezone.utc)
    settings(user_id, max_backups, retention_days, enabled=True, frequency='weekly', day_of_week=now.weekday(),
             hour=now.hour, notify_on_success=False)
    services.process_scheduled_backups(app)
    assert BackupSchedule.query.filter_by(user_id=user_id).one().last_status == 'completed'


RUNS = pytest.mark.parametrize('run', [manual_run, timed_run], ids=['back up now', 'scheduled'])


def new_archive(user_id, before):
    created = [name for name in names(user_id) if name not in before]
    assert len(created) == 1
    return created[0]


@RUNS
def test_age_limit_removes_older_files_and_their_history(app, client, auth_headers, run):
    with app.app_context():
        user = _make_user()
        stored(user.id, 'eight-days.zip', 8)
        stored(user.id, 'six-days.gcb', 6)
        before = names(user.id)
        run(app, client, auth_headers, user.id, GENEROUS_COUNT, 7)
        fresh = new_archive(user.id, before)
        assert names(user.id) == sorted([fresh, 'six-days.gcb'])
        assert history(user.id) == sorted([fresh, 'six-days.gcb'])


@RUNS
def test_a_year_of_retention_keeps_a_91_day_file_and_its_history(app, client, auth_headers, run):
    with app.app_context():
        user_id = _make_user().id
        stored(user_id, 'ninety-one-days.zip', 91)
        stored(user_id, 'four-hundred-days.gcb', 400)
        before = names(user_id)
        run(app, client, auth_headers, user_id, GENEROUS_COUNT, 365)
    cleanup_old_data(app)
    with app.app_context():
        fresh = new_archive(user_id, before)
        assert names(user_id) == sorted([fresh, 'ninety-one-days.zip'])
        assert history(user_id) == sorted([fresh, 'ninety-one-days.zip'])


@RUNS
def test_count_limit_follows_the_files_not_the_order_of_the_rows(app, client, auth_headers, run):
    with app.app_context():
        user = _make_user()
        # The rows were recorded in the opposite order to the files' ages.
        stored(user.id, 'newest.zip', 1, row_age_days=4)
        stored(user.id, 'middle.gcb', 2, row_age_days=3)
        stored(user.id, 'older.zip', 3, row_age_days=2)
        stored(user.id, 'oldest.zip', 4, row_age_days=1)
        before = names(user.id)
        run(app, client, auth_headers, user.id, 3, GENEROUS_DAYS)
        fresh = new_archive(user.id, before)
        assert names(user.id) == sorted([fresh, 'newest.zip', 'middle.gcb'])
        assert history(user.id) == sorted([fresh, 'newest.zip', 'middle.gcb'])


def test_the_newest_backup_is_kept_even_when_it_is_too_old(app):
    with app.app_context():
        user = _make_user()
        stored(user.id, 'only-copy.zip', 400)
        stored(user.id, 'older-copy.zip', 500)
        assert apply_retention(user.id, GENEROUS_COUNT, 7, folder_of(user.id)) == {'deleted': 1, 'failed': 0}
        db.session.commit()
        assert names(user.id) == ['only-copy.zip'] and history(user.id) == ['only-copy.zip']


def test_a_backup_waiting_for_delivery_or_still_running_is_not_removed(app):
    with app.app_context():
        user = _make_user()
        stored(user.id, 'newest.zip', 1)
        stored(user.id, 'waiting.zip', 20)
        stored(user.id, 'running.zip', 30, status='in_progress')
        stored(user.id, 'expired.zip', 40)
        waiting = Backup.query.filter_by(filename='waiting.zip').one()
        now = utc_naive_now()
        db.session.add(ScheduledEffect(
            user_id=user.id, job_name='process_scheduled_backups', occurrence_at=now, effect_key='k' * 64, kind='backup',
            payload=encrypt_field(json.dumps({'backup_id': waiting.id, 'schedule_id': 1})), status='retry',
            attempts=1, next_attempt_at=now, created_at=now))
        db.session.commit()

        assert apply_retention(user.id, GENEROUS_COUNT, 7, folder_of(user.id)) == {'deleted': 1, 'failed': 0}
        db.session.commit()
        assert names(user.id) == ['newest.zip', 'running.zip', 'waiting.zip']
        assert history(user.id) == ['newest.zip', 'running.zip', 'waiting.zip']

        # Once delivered, the next pass removes it.
        ScheduledEffect.query.update({'status': 'sent'})
        db.session.commit()
        assert apply_retention(user.id, GENEROUS_COUNT, 7, folder_of(user.id))['deleted'] == 1
        db.session.commit()
        assert names(user.id) == ['newest.zip', 'running.zip']


def test_a_file_that_cannot_be_removed_keeps_its_history_and_is_reported(app, monkeypatch, caplog):
    with app.app_context():
        user = _make_user()
        stored(user.id, 'newest.zip', 1)
        stuck = stored(user.id, 'stuck.zip', 20)
        stored(user.id, 'expired.zip', 30)
        rename = os.rename

        # An expired file is first set aside by a rename (FIX-240); that is the step a read-only share refuses.
        def refuse_one(path, new_path):
            if path == stuck:
                raise PermissionError('read-only share')
            rename(path, new_path)

        monkeypatch.setattr(os, 'rename', refuse_one)
        assert apply_retention(user.id, GENEROUS_COUNT, 7, folder_of(user.id)) == {'deleted': 1, 'failed': 1}
        db.session.commit()
        assert names(user.id) == ['newest.zip', 'stuck.zip'] and history(user.id) == ['newest.zip', 'stuck.zip']
        assert 'could not remove a stored backup' in caplog.text


def test_other_owners_cloud_copies_and_missing_files_are_left_alone(app):
    with app.app_context():
        user, neighbour = _make_user(), _make_user('neighbour@example.com')
        stored(user.id, 'newest.zip', 1)
        stored(user.id, 'expired.zip', 30)
        stored(neighbour.id, 'expired.zip', 30)
        stored(neighbour.id, 'older.zip', 60)
        old = utc_naive_now() - timedelta(days=30)
        db.session.add_all([
            Backup(user_id=user.id, backup_type='manual', filename='cloud-only.zip', cloud_file_id='drive-1', created_at=old),
            Backup(user_id=user.id, backup_type='manual', filename='file-already-gone.zip', created_at=old),
            Backup(user_id=user.id, backup_type='manual', status='failed', created_at=old),
            Backup(user_id=user.id, backup_type='manual', status='failed', created_at=utc_naive_now()),
        ])
        db.session.commit()

        assert apply_retention(user.id, GENEROUS_COUNT, 7, folder_of(user.id)) == {'deleted': 1, 'failed': 0}
        db.session.commit()
        assert names(user.id) == ['newest.zip']
        # The old failed run with no file goes; the recent one, the cloud copy and the unexplained row stay.
        assert history(user.id) == ['(no file)', 'cloud-only.zip', 'file-already-gone.zip', 'newest.zip']
        assert names(neighbour.id) == ['expired.zip', 'older.zip'] and len(history(neighbour.id)) == 2


@pytest.mark.parametrize('max_backups, retention_days', [(0, 0), (-3, None), ('many', 'long'), (None, -1)])
def test_an_unusable_saved_limit_falls_back_to_the_defaults(app, max_backups, retention_days):
    with app.app_context():
        user = _make_user()
        for age in range(12):
            stored(user.id, f'day-{age:02d}.zip', age)
        stored(user.id, 'too-old.zip', 91)
        assert apply_retention(user.id, max_backups, retention_days, folder_of(user.id)) == {'deleted': 3, 'failed': 0}
        db.session.commit()
        assert names(user.id) == [f'day-{age:02d}.zip' for age in range(10)]


def test_equal_times_are_ranked_by_name_so_the_choice_is_repeatable():
    archives = [('/b/second.zip', 100.0), ('/b/first.zip', 100.0), ('/b/third.zip', 100.0)]
    ranked = sorted(archives, key=lambda archive: (archive[1], archive[0]), reverse=True)
    assert expired_archives(ranked, 2, GENEROUS_DAYS, 200.0) == ['/b/first.zip']


# FIX-240: an expired backup leaves the folder only when the transaction that retired it commits.
def test_a_rolled_back_run_keeps_the_expired_file_with_its_history(app):
    with app.app_context():
        user = _make_user()
        stored(user.id, 'newest.zip', 1)
        expired = stored(user.id, 'expired.zip', 30)

        assert apply_retention(user.id, GENEROUS_COUNT, 7, folder_of(user.id)) == {'deleted': 1, 'failed': 0}
        db.session.rollback()

        assert names(user.id) == ['expired.zip', 'newest.zip'] and history(user.id) == ['expired.zip', 'newest.zip']
        with open(expired, 'rb') as handle:
            assert handle.read() == b'archive bytes'

        assert apply_retention(user.id, GENEROUS_COUNT, 7, folder_of(user.id)) == {'deleted': 1, 'failed': 0}
        db.session.commit()
        assert names(user.id) == ['newest.zip'] and history(user.id) == ['newest.zip']


@pytest.mark.parametrize('committed, kept', [(False, ['expired.zip', 'newest.zip']), (True, ['newest.zip'])])
def test_a_file_left_set_aside_by_a_process_that_ended_is_settled_by_the_next_run(app, committed, kept):
    from app.services.backup_retention import RETIRED_PREFIX
    with app.app_context():
        user = _make_user()
        stored(user.id, 'newest.zip', 1)
        expired = stored(user.id, 'expired.zip', 30)
        # What the process left: the file under its hidden name, and the history as its transaction ended.
        os.rename(expired, os.path.join(folder_of(user.id), RETIRED_PREFIX + 'expired.zip'))
        if committed:
            Backup.query.filter_by(user_id=user.id, filename='expired.zip').delete()
            db.session.commit()

        apply_retention(user.id, GENEROUS_COUNT, GENEROUS_DAYS, folder_of(user.id))
        db.session.commit()

        assert names(user.id) == kept and history(user.id) == kept


def test_a_file_set_aside_is_not_counted_as_a_stored_backup(app):
    from app.services.backup_retention import RETIRED_PREFIX, stored_archives
    with app.app_context():
        user = _make_user()
        kept = stored(user.id, 'newest.zip', 1)
        os.rename(stored(user.id, 'expired.zip', 30), os.path.join(folder_of(user.id), RETIRED_PREFIX + 'expired.zip'))

        assert [path for path, _ in stored_archives(folder_of(user.id))] == [kept]


# FIX-048: Back up now applies the default limits when the account never saved backup settings.
def run_without_settings(client, auth_headers, user_id):
    before = set(names(user_id))
    response = client.post('/api/backup/run-now', headers=auth_headers(user_id), json={'include_attachments': False})
    assert response.status_code == 200, response.json
    return new_archive(user_id, before)


def test_without_saved_settings_the_age_limit_is_ninety_days(app, client, auth_headers):
    with app.app_context():
        user = _make_user()
        stored(user.id, 'day-90.zip', 89.9)
        stored(user.id, 'day-91.zip', 91)

        created = run_without_settings(client, auth_headers, user.id)

        assert names(user.id) == sorted(['day-90.zip', created]) and history(user.id) == sorted(['day-90.zip', created])
        assert BackupSchedule.query.filter_by(user_id=user.id).count() == 0


def test_without_saved_settings_the_eleventh_file_goes_and_a_waiting_one_stays(app, client, auth_headers):
    with app.app_context():
        user = _make_user()
        for age in range(1, 11):
            stored(user.id, f'day-{age:02d}.zip', age)
        stored(user.id, 'still-running.zip', 60, status='in_progress')

        created = run_without_settings(client, auth_headers, user.id)

        kept = sorted([*(f'day-{age:02d}.zip' for age in range(1, 10)), 'still-running.zip', created])
        assert names(user.id) == kept and history(user.id) == kept
        assert BackupSchedule.query.filter_by(user_id=user.id).count() == 0
