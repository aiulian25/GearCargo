"""One retention rule for a person's stored backups and their history (FIX-005).

A stored backup is removed when it is beyond the maximum count or older than
the retention days. The newest stored backup is always kept, whatever its age.
Back up now and the scheduled run both end with this pass, on the same
settings. A history row is removed together with the file it names, so the
list never points at a file this pass deleted, and a file never loses its row
while it is still on disk.

The pass runs inside its caller's transaction, which also holds the new backup.
An expired file is therefore only set aside under a hidden name until that
transaction has committed, and put back if it does not (FIX-240): removed
outright, a rollback left the history naming a file that was gone. A file still
set aside when the process ended is settled at the start of the next pass.
"""
import json
import os
import time
from datetime import timedelta

from flask import current_app
from sqlalchemy import event

from app import db
from app.models import Backup, ScheduledEffect
from app.utils.encryption import decrypt_field
from app.utils.timeutils import utc_naive_now

ARCHIVE_SUFFIXES = ('.zip', '.gcb')
DEFAULT_MAX_BACKUPS = 10
DEFAULT_RETENTION_DAYS = 90
ACTIVE_BACKUP_STATES = ('pending', 'in_progress')
UNDELIVERED_EFFECT_STATES = ('pending', 'retry', 'sending')
BACKUP_EFFECT_KIND = 'backup'
RETIRED_PREFIX = '.retired-'


def _positive(value, default):
    """A saved limit as a positive whole number; anything else falls back to the default."""
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return number if number >= 1 else default


def stored_archives(folder):
    """(path, modified time) of each stored backup, newest first. The name breaks a tie."""
    archives = []
    for name in os.listdir(folder):
        if name.startswith(RETIRED_PREFIX) or not name.lower().endswith(ARCHIVE_SUFFIXES):
            continue
        path = os.path.join(folder, name)
        try:
            archives.append((path, os.path.getmtime(path)))
        except OSError:
            continue
    return sorted(archives, key=lambda archive: (archive[1], archive[0]), reverse=True)


def expired_archives(archives, max_backups, retention_days, now_timestamp):
    """The archives the rule removes. The newest one is never among them."""
    oldest_kept = now_timestamp - timedelta(days=retention_days).total_seconds()
    return [path for position, (path, modified) in enumerate(archives)
            if position > 0 and (position >= max_backups or modified < oldest_kept)]


def _protected_paths(user_id):
    """Files a running backup is writing, or that a scheduled delivery has yet to send."""
    active = Backup.query.filter(Backup.user_id == user_id, Backup.status.in_(ACTIVE_BACKUP_STATES))
    protected = {row.filepath for row in active if row.filepath}
    undelivered = ScheduledEffect.query.filter(
        ScheduledEffect.user_id == user_id, ScheduledEffect.kind == BACKUP_EFFECT_KIND,
        ScheduledEffect.status.in_(UNDELIVERED_EFFECT_STATES))
    backup_ids = {json.loads(decrypt_field(effect.payload))['backup_id'] for effect in undelivered}
    if backup_ids:
        waiting = Backup.query.filter(Backup.user_id == user_id, Backup.id.in_(backup_ids))
        protected.update(row.filepath for row in waiting if row.filepath)
    return protected


def _local_rows(user_id):
    # A cloud-stored row is the only record of that copy and is never touched here.
    return Backup.query.filter(Backup.user_id == user_id, Backup.cloud_file_id.is_(None))


def _retired_path(path):
    return os.path.join(os.path.dirname(path), RETIRED_PREFIX + os.path.basename(path))


def _discard(retired):
    try:
        os.remove(retired)
    except FileNotFoundError:
        return
    except OSError as error:
        # Its history is gone with the commit; the next pass finds it set aside and removes it.
        current_app.logger.warning(f'Backup retention could not remove an expired backup: {error}')


def _put_back(retired, path):
    if os.path.lexists(retired) and not os.path.lexists(path):
        os.rename(retired, path)


def _settle_set_aside(folder, named_in_history):
    """Finish what an earlier pass could not: its transaction decides, as read from the history now."""
    for name in os.listdir(folder):
        if not name.startswith(RETIRED_PREFIX):
            continue
        original = name[len(RETIRED_PREFIX):]
        retired = os.path.join(folder, name)
        if original in named_in_history:
            _put_back(retired, os.path.join(folder, original))
        else:
            _discard(retired)


def _finish_with_the_transaction(set_aside):
    """Remove the files set aside once the caller commits; put them back if it rolls back."""
    if not set_aside:
        return
    session = db.session()
    # A listener cannot be removed while its event is being sent, so each acts once and then stays quiet
    # until the session is discarded with its request or job.
    pending = dict(set_aside)

    def committed(_session):
        while pending:
            _discard(pending.popitem()[1])

    def rolled_back(_session):
        while pending:
            path, retired = pending.popitem()
            _put_back(retired, path)

    event.listen(session, 'after_commit', committed)
    event.listen(session, 'after_rollback', rolled_back)


def apply_retention(user_id, max_backups, retention_days, folder):
    """Retire expired stored backups with their history rows. The caller commits.

    Returns {'deleted': files retired, 'failed': files that could not be set aside}.
    A file that cannot be set aside keeps its row and is tried again on the next run.
    A row naming a file that is already missing is left for review.
    """
    outcome = {'deleted': 0, 'failed': 0}
    if not os.path.isdir(folder):
        return outcome
    max_backups = _positive(max_backups, DEFAULT_MAX_BACKUPS)
    retention_days = _positive(retention_days, DEFAULT_RETENTION_DAYS)
    now = utc_naive_now()
    protected = _protected_paths(user_id)
    rows_by_name = {}
    for row in _local_rows(user_id):
        if row.filename:
            rows_by_name.setdefault(row.filename, []).append(row)
    _settle_set_aside(folder, rows_by_name)

    set_aside = {}
    for path in expired_archives(stored_archives(folder), max_backups, retention_days, time.time()):
        if path in protected:
            continue
        retired = _retired_path(path)
        try:
            os.rename(path, retired)
        except OSError as error:
            outcome['failed'] += 1
            current_app.logger.warning(f'Backup retention could not remove a stored backup of user {user_id}: {error}')
            continue
        set_aside[path] = retired
        outcome['deleted'] += 1
        for row in rows_by_name.get(os.path.basename(path), []):
            db.session.delete(row)
    _finish_with_the_transaction(set_aside)

    # A run that failed before it stored a file has only its history row.
    oldest_kept = now - timedelta(days=retention_days)
    for row in _local_rows(user_id).filter(Backup.filename.is_(None), Backup.created_at < oldest_kept,
                                           Backup.status.notin_(ACTIVE_BACKUP_STATES)):
        db.session.delete(row)
    return outcome
