"""A second copy of every finished backup, in a folder the operator mounts.

The app only copies files into BACKUP_MIRROR_FOLDER: it opens no connection, stores no
credentials and takes no address from anyone, so there is nothing to point at the home network.
"""
import contextlib
import errno
import io
import json
import os
import posixpath
import shutil
import uuid
from datetime import timedelta
from pathlib import Path

from flask import current_app

from app.services import backup_encryption as backup_crypto
from app.services.backup_notices import notify_mirror_failing
from app.services.restore_transaction import digest, guarded_app_context
from app.utils.timeutils import isoformat_utc, naive_utc, utc_naive_now

# The operator creates this file on the mounted share. Without it nothing is written, so an
# unmounted share cannot make copies land on the server's own disk.
MIRROR_MARKER_NAME = '.gearcargo-backup-mirror'
STATUS_FILE_NAME = '.mirror-status.json'
VERIFIED_FILE_NAME = '.mirror-verified.json'
# Copies a person asked to remove while the mirror was away, kept until it is back (FIX-047).
PENDING_REMOVALS_FILE_NAME = '.mirror-pending-removals.json'
# Hidden, so neither a listing nor pruning takes a copy still being checked for a backup.
UNVERIFIED_PREFIX = '.unverified-'
# The app names each mirror folder once. A mounted marker says a share is there, not which one.
DESTINATION_FILE_NAME = '.gearcargo-mirror-id'
ARTIFACT_SUFFIXES = ('.zip', '.gcb', '.tar.gz')
MIRROR_FOLDER_MODE = 0o700

STATE_WAITING = 'waiting'
STATE_CURRENT = 'current'
STATE_UNAVAILABLE = 'unavailable'
STATE_FAILED = 'failed'
FAILING_STATES = (STATE_UNAVAILABLE, STATE_FAILED)
# A storage that is off overnight is not worth a notice; a day without copies is.
NOTICE_DELAY = timedelta(hours=24)


class MirrorDestinationUnknown(Exception):
    """Nothing records which mirror folder held the copies; a person has to look."""


class MirrorDestinationChanged(Exception):
    """The mounted mirror folder is not the one the copies went to."""


def mirror_root():
    folder = current_app.config.get('BACKUP_MIRROR_FOLDER')
    return Path(folder) if folder else None


def _backup_root():
    return Path(current_app.config['BACKUP_FOLDER'])


def _is_mounted(mirror):
    return (mirror / MIRROR_MARKER_NAME).is_file()


def _is_artifact(path):
    return (not path.name.startswith('.') and path.name.lower().endswith(ARTIFACT_SUFFIXES)
            and not path.is_symlink())


def _artifacts(root):
    """Finished backup files under root by relative path, and the folders that could not be read."""
    found, unreadable = {}, []
    for directory, folder_names, file_names in os.walk(root, onerror=unreadable.append):
        folder_names[:] = [name for name in folder_names
                           if not name.startswith('.') and not Path(directory, name).is_symlink()]
        for path in (Path(directory, name) for name in file_names):
            if not _is_artifact(path):
                continue
            # Retention can rotate a file away while this listing runs.
            with contextlib.suppress(FileNotFoundError):
                found[path.relative_to(root).as_posix()] = path.stat()
    return found, [Path(failure.filename).relative_to(root).as_posix() for failure in unreadable]


def _mirror_path(mirror, relative):
    """Where a backup lives in the mirror; refused when a link would take it outside."""
    path = mirror / relative
    if mirror.resolve() not in path.resolve().parents:
        raise ValueError('Backup mirror path leaves its folder')
    return path


def _fingerprint(details):
    return [details.st_size, details.st_mtime_ns]


def _copy(source, details, target):
    """Replace the copy only with bytes proven equal to the original; a failure keeps what was there."""
    target.parent.mkdir(mode=MIRROR_FOLDER_MODE, parents=True, exist_ok=True)
    unverified = target.with_name(UNVERIFIED_PREFIX + target.name)
    try:
        with open(source, 'rb') as stream:
            backup_crypto.atomic_write(stream, unverified)
        # Retention compares these times. A share that refuses to set them only prunes later.
        with contextlib.suppress(OSError):
            os.utime(unverified, ns=(details.st_atime_ns, details.st_mtime_ns))
        if digest(unverified) != digest(source):
            raise OSError('The mirrored backup does not match its original')
        if _fingerprint(source.stat()) != _fingerprint(details):
            raise OSError('The backup changed while it was copied')
        os.replace(unverified, target)
    finally:
        unverified.unlink(missing_ok=True)


def _has_verified_copy(source, details, target, copy, recorded):
    if copy is None or copy.st_size != details.st_size:
        return False
    if recorded == _fingerprint(details):
        return True
    # No record of this original: it was replaced since, or copied before records were kept.
    return digest(target) == digest(source)


def _prune(mirror, local, mirrored):
    """Follow local retention without trusting an empty or damaged local folder.

    A copy goes only when its original is gone and it is older than every backup still kept
    locally in the same folder. A folder with no local backups left is never pruned.
    """
    oldest_kept = {}
    for relative, details in local.items():
        folder = posixpath.dirname(relative)
        oldest_kept[folder] = min(oldest_kept.get(folder, details.st_mtime_ns), details.st_mtime_ns)
    for relative, details in mirrored.items():
        oldest = oldest_kept.get(posixpath.dirname(relative))
        if relative in local or oldest is None or details.st_mtime_ns >= oldest:
            continue
        _mirror_path(mirror, relative).unlink(missing_ok=True)


def _destination(mirror):
    """The name this mirror folder was given, or None when it has none yet."""
    path = mirror / DESTINATION_FILE_NAME
    return path.read_text().strip() if path.exists() else None


def _named_destination(mirror):
    if _destination(mirror) is None:
        backup_crypto.atomic_write(io.BytesIO(uuid.uuid4().hex.encode()), mirror / DESTINATION_FILE_NAME)
    return _destination(mirror)


def _recorded_originals(destination):
    """The originals with a proven copy in this destination. Another folder's records prove nothing."""
    records = _read_json(_verified_path())
    return records.get('originals', {}) if records.get('destination') == destination else {}


def known_destination():
    """The mirror folder the copies have been going to, also while it is away. None before the first run."""
    return _read_json(_verified_path()).get('destination')


def _mirror_originals(mirror, backups, local, recorded, verified):
    """Copy every original without a verified copy. Fills `verified`; returns how many were copied."""
    mirrored, _ = _artifacts(mirror)
    copied = 0
    for relative, details in local.items():
        source, target = backups / relative, _mirror_path(mirror, relative)
        if not _has_verified_copy(source, details, target, mirrored.get(relative), recorded.get(relative)):
            _copy(source, details, target)
            copied += 1
        verified[relative] = _fingerprint(details)
    return copied


def _synchronise(mirror):
    """Copy what the mirror lacks, then prune. Returns how many files were copied."""
    backups = _backup_root()
    destination = _named_destination(mirror)
    local, unreadable_folders = _artifacts(backups)
    recorded, verified = _recorded_originals(destination), {}
    try:
        copied = _mirror_originals(mirror, backups, local, recorded, verified)
    finally:
        # Also after a failure, so the copies already proven are not read again on the next run.
        _save_verified(destination, {**recorded, **verified})
    _remove_pending(mirror, destination, local)
    _prune(mirror, local, _artifacts(mirror)[0])
    # Copy what can be read first, then say that something could not be.
    for folder in unreadable_folders:
        current_app.logger.warning('Backup mirror cannot read the backup folder %s', folder)
    if unreadable_folders:
        raise PermissionError(errno.EACCES, 'A backup folder is not readable')
    return copied


def _verified_path():
    return _backup_root() / VERIFIED_FILE_NAME


def _save_verified(destination, verified):
    """Which originals have a proven copy and where, by size and time, so an unchanged one is not read again."""
    records = {'destination': destination,
               'originals': {relative: fingerprint for relative, fingerprint in verified.items()
                             if (_backup_root() / relative).is_file()}}
    if records == _read_json(_verified_path()):
        return
    try:
        backup_crypto.atomic_write(io.BytesIO(json.dumps(records).encode()), _verified_path())
    except OSError as failure:
        current_app.logger.warning('Backup mirror records could not be saved (%s)', type(failure).__name__)


def _status_path():
    return _backup_root() / STATUS_FILE_NAME


def _read_json(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return {}


def _read_status():
    return _read_json(_status_path())


def _failure_streak(state, previous, now):
    """Since when copies have been failing, and whether the administrators have been told.

    `notified` turns true once the failure has lasted NOTICE_DELAY. Recovery drops both, so
    the next failure starts a new streak with its own notice.
    """
    if state not in FAILING_STATES:
        return {}
    failing_since = naive_utc(previous.get('failing_since')) or now
    return {'failing_since': isoformat_utc(failing_since),
            'notified': bool(previous.get('notified')) or now - failing_since >= NOTICE_DELAY}


def _record(state, copied=0):
    previous = _read_status()
    now = utc_naive_now()
    status = {'state': state,
              'last_copied_at': isoformat_utc(now) if copied else previous.get('last_copied_at'),
              **_failure_streak(state, previous, now)}
    if status == previous:
        return
    try:
        backup_crypto.atomic_write(io.BytesIO(json.dumps(status).encode()), _status_path())
    except OSError as failure:
        current_app.logger.warning('Backup mirror status could not be saved (%s)', type(failure).__name__)
        return
    # Only after the save: a status that cannot be written would repeat the notice on every run.
    if status.get('notified') and not previous.get('notified'):
        notify_mirror_failing()
    if copied:
        current_app.logger.info('Backup mirror: copied %s file(s)', copied)
    if state == previous.get('state'):
        return
    # WARNING at most: an ERROR would mark the scheduled job failed and eventually stop it.
    log = current_app.logger.info if state == STATE_CURRENT else current_app.logger.warning
    log('Backup mirror is now %s', state)


def mirror_backups(app):
    """Scheduled job. An unreachable or failing mirror becomes a state, never an exception."""
    with guarded_app_context(app):
        mirror = mirror_root()
        if mirror is None:
            return
        if not _is_mounted(mirror):
            _record(STATE_UNAVAILABLE)
            return
        try:
            copied = _synchronise(mirror)
        except (OSError, ValueError) as failure:
            current_app.logger.warning('Backup mirror copy failed (%s)', type(failure).__name__)
            _record(STATE_FAILED)
            return
        _record(STATE_CURRENT, copied)


def mirror_status():
    """What the Backup screen shows, or None when no mirror is configured. Never a path."""
    if mirror_root() is None:
        return None
    status = _read_status()
    return {'state': status.get('state', STATE_WAITING), 'last_copied_at': status.get('last_copied_at')}


def _pending_removals_path():
    return _backup_root() / PENDING_REMOVALS_FILE_NAME


def _save_pending_removals(pending):
    try:
        backup_crypto.atomic_write(io.BytesIO(json.dumps(pending).encode()), _pending_removals_path())
    except OSError as failure:
        current_app.logger.warning('Backup mirror removals could not be saved (%s)', type(failure).__name__)


def _remember_removal(relative):
    """Note a copy to remove when the mirror is back: which folder it went to and how large it was.

    Only a copy this installation proved it made is noted. Pruning cannot do this job: a folder
    whose last backup was deleted is never pruned, so the copy would stay for good.
    """
    records = _read_json(_verified_path())
    proven = records.get('originals', {}).get(relative)
    if not proven or not records.get('destination'):
        return
    pending = _read_json(_pending_removals_path())
    pending[relative] = {'destination': records['destination'], 'size': proven[0]}
    _save_pending_removals(pending)


def _remove_pending(mirror, destination, local):
    """Remove the copies noted while the mirror was away, each only if it is still that copy.

    A note for another mirror folder waits for that folder. A note for a name that has a backup
    again, or for a copy of another size, is dropped without removing anything.
    """
    pending = _read_json(_pending_removals_path())
    for_this_folder = {relative: noted for relative, noted in pending.items() if noted.get('destination') == destination}
    if not for_this_folder:
        return
    for relative, noted in for_this_folder.items():
        target = _mirror_path(mirror, relative)
        is_that_copy = relative not in local and target.is_file() and target.stat().st_size == noted.get('size')
        if is_that_copy:
            target.unlink()
    _save_pending_removals({relative: noted for relative, noted in pending.items() if relative not in for_this_folder})


def remove_mirrored_file(relative):
    """After a person deletes a stored backup: remove its copy now, or note it for when the mirror is back."""
    mirror = mirror_root()
    if mirror is None:
        return
    if not _is_mounted(mirror):
        _remember_removal(relative)
        return
    try:
        _mirror_path(mirror, relative).unlink(missing_ok=True)
    except (OSError, ValueError) as failure:
        current_app.logger.warning('Backup mirror copy could not be removed (%s)', type(failure).__name__)
        _remember_removal(relative)


def remove_mirrored_account(user_id, destination):
    """Remove a deleted account's copies from the mirror folder they went to.

    Raises while that folder is away, switched off or replaced by another, so cleanup keeps the
    task: the same account number in a different folder belongs to somebody else's installation.
    """
    mirror = mirror_root()
    if mirror is None or not _is_mounted(mirror):
        raise OSError('Backup mirror is unavailable')
    if destination is None:
        raise MirrorDestinationUnknown()
    if _destination(mirror) != destination:
        raise MirrorDestinationChanged()
    folder = _mirror_path(mirror, str(user_id))
    if folder.is_dir():
        shutil.rmtree(folder)
