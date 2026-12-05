"""M-6: what one account keeps on the server — attachments plus stored backups — stays within one limit.

Administrators are not limited. Nothing is deleted to make room: a new file that would go over is refused.
"""
import os

from flask import current_app

BYTES_PER_MEGABYTE = 1024 * 1024
ACCOUNT_FOLDER_SETTINGS = ('UPLOAD_FOLDER', 'BACKUP_FOLDER')
LIMIT_REACHED_CODE = 'STORAGE_LIMIT_REACHED'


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


def used_bytes(user_id):
    """Every file in the account's attachment and backup folders, files still being written included."""
    folders = (os.path.join(current_app.config[setting], str(user_id)) for setting in ACCOUNT_FOLDER_SETTINGS)
    return sum(_file_size(os.path.join(root, name))
               for folder in folders for root, _, names in os.walk(folder) for name in names)


def ensure_room(user, new_bytes, replacing=None):
    """Refuse a new file that would take the account over its limit; `replacing` names a file it overwrites."""
    limit = limit_for(user)
    replaced = _file_size(replacing) if replacing else 0
    additional = new_bytes - replaced
    if not limit or additional <= 0:
        return
    used = used_bytes(user.id)
    # ponytail: check, then write — simultaneous uploads can each pass once; a per-account lock if that matters.
    if used + additional > limit:
        raise StorageLimitReached(used, limit)
