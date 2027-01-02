"""M-6: what one account keeps on the server — attachments plus stored backups — stays within one limit.

Administrators are not limited. Nothing is deleted to make room: a new file that would go over is refused.
"""
from contextlib import contextmanager
import fcntl
import os

from flask import current_app

from app.services.restore_transaction import state_root

BYTES_PER_MEGABYTE = 1024 * 1024
ACCOUNT_FOLDER_SETTINGS = ('UPLOAD_FOLDER', 'BACKUP_FOLDER')
LIMIT_REACHED_CODE = 'STORAGE_LIMIT_REACHED'
LOCK_FILE_NAME = 'storage-{user_id}.lock'
LOCK_FILE_MODE = 0o600
LOCK_FOLDER_MODE = 0o700
# A file can be renamed or removed while the folders are being counted; the count is then taken again.
COUNT_ATTEMPTS = 5


class StorageLimitReached(Exception):
    def __init__(self, used, limit):
        from app.routes.backup import format_file_size
        super().__init__(f'Storage limit reached: this account keeps {format_file_size(used)} of '
                         f'{format_file_size(limit)} in attachments and stored backups. '
                         'Delete stored backups or attachments to make room.')
        self.used, self.limit = used, limit


def limit_for(user):
    """Bytes this account may keep; 0 when it is not limited."""
    if user.is_admin:
        return 0
    return max(current_app.config['USER_STORAGE_LIMIT_MB'], 0) * BYTES_PER_MEGABYTE


def _file_size(path):
    try:
        return os.lstat(path).st_size
    except FileNotFoundError:
        return 0  # removed while counting


def _count_once(user_id):
    """The bytes found, and whether every listed file was still there when it was measured."""
    folders = (os.path.join(current_app.config[setting], str(user_id)) for setting in ACCOUNT_FOLDER_SETTINGS)
    total, complete = 0, True
    for folder in folders:
        for root, _, names in os.walk(folder):
            for name in names:
                try:
                    total += os.lstat(os.path.join(root, name)).st_size
                except FileNotFoundError:
                    complete = False
    return total, complete


def used_bytes(user_id):
    """Every file in the account's attachment and backup folders, files still being written included.

    An upload gets its final name outside the account's lock. A count that listed the temporary name
    and measured it after the rename would miss the file under both names, so a count that lost a
    file is taken again; if that keeps happening the largest count stands, which refuses rather
    than admits.
    """
    largest = 0
    for _ in range(COUNT_ATTEMPTS):
        total, complete = _count_once(user_id)
        if complete:
            return total
        largest = max(largest, total)
    return largest


@contextmanager
def _account_lock(user_id):
    """One writer per account at a time, across web workers, the scheduler and queue workers.

    The lock file sits beside the restore lock, in the folder every process shares. flock belongs to
    the opened file, so each call opens its own: writers in one process then exclude each other too.
    """
    folder = state_root()
    folder.mkdir(parents=True, exist_ok=True, mode=LOCK_FOLDER_MODE)
    # ponytail: a deleted account's empty lock file stays; removing one that a writer holds would split the lock.
    lock_path = folder / LOCK_FILE_NAME.format(user_id=user_id)
    descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR, LOCK_FILE_MODE)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        os.close(descriptor)


def _ensure_room(user_id, limit, new_bytes, replacing):
    replaced = _file_size(replacing) if replacing else 0
    additional = new_bytes - replaced
    if additional <= 0:
        return
    used = used_bytes(user_id)
    if used + additional > limit:
        raise StorageLimitReached(used, limit)


@contextmanager
def reserved_room(user, new_bytes, replacing=None):
    """Admit a new file, then hold the account's lock while the block writes it into the account's folders.

    Raises StorageLimitReached when the file would take the account over its limit; `replacing` names a
    file it overwrites. Audit C-01: admission reads what is on disk, so writers that all checked before any
    of them wrote would all pass. Under the lock each one sees the files the previous one wrote.
    Not reentrant: a block that reserves room for the same account again waits for itself.
    """
    limit = limit_for(user)
    if not limit:
        yield
        return
    with _account_lock(user.id):
        _ensure_room(user.id, limit, new_bytes, replacing)
        yield


def confirm_within_limit(user):
    """Refuse a file that was stored at a size its reservation could not know.

    A photo is converted after its upload was admitted and the result can be larger than what was
    sent. Call this once the result is in the account's folder and what it replaces is gone: it
    raises StorageLimitReached when the account now keeps more than its limit, and the caller
    removes the result.
    """
    limit = limit_for(user)
    if not limit:
        return
    with _account_lock(user.id):
        used = used_bytes(user.id)
    if used > limit:
        raise StorageLimitReached(used, limit)
