"""Which files in the attachments folder no attachment needs, so maintenance cleanup may remove them.

Audit N-06: an upload writes its file under a temporary name, saves the attachment, then gives the
file its final name. Cleanup used to remove every file whose name no attachment held. A temporary
name never matched one, and the attachments were read before the files were listed, so a cleanup
that ran beside an upload removed its file. The upload still answered that it had worked.
"""
from datetime import timedelta
import os
import time

from app import db
from app.models import Attachment

UPLOAD_TEMPORARY_SUFFIX = '.tmp'
# Far longer than an upload can stay unfinished: the server ends a request after GUNICORN_TIMEOUT,
# 360 seconds unless set.
ABANDONED_UPLOAD_AGE = timedelta(hours=1)


def publish_staged(filepath):
    """Give a saved upload its final name if it is still waiting under its temporary one (FIX-042).

    The record is committed before the file gets its final name. When that last step failed, or the
    process ended before it, the upload had already answered that it worked, yet every read looked
    for the final name and found nothing; only the scan worker repaired it, and only for files it
    scans. Anything that needs the file calls this first. Safe to repeat and to call from several
    places at once: the rename is atomic and a file that already has its name is left alone.
    Returns whether the file is at its final name now.
    """
    if not filepath:
        return False
    if os.path.lexists(filepath):
        return True
    try:
        os.rename(filepath + UPLOAD_TEMPORARY_SUFFIX, filepath)
    except OSError:
        return os.path.lexists(filepath)  # another caller published it, or it is not there in either form
    return True


def _stored_names():
    # R4-18: every stored name in ONE query, compared whole. A `filepath LIKE '%name'` per file was
    # unindexed, and it took a file whose name ended a stored one for that attachment's file.
    # An attachment is stored at `<user folder>/<name>`, so the basename is the name on disk.
    stored_paths = db.session.query(Attachment.filepath).filter(Attachment.filepath.isnot(None))
    return {os.path.basename(path) for (path,) in stored_paths}


def _written_before(path, moment):
    try:
        return os.path.getmtime(path) < moment
    except OSError:
        return False  # gone since the folder was listed: its upload gave it its final name


def _is_orphan(path, name, stored_names, abandoned_before):
    name_once_saved = name.removesuffix(UPLOAD_TEMPORARY_SUFFIX)
    if name_once_saved in stored_names:
        # A temporary file here is the only copy of a saved attachment until it gets its final name.
        return False
    is_temporary = name != name_once_saved
    if not is_temporary:
        return True
    return _written_before(path, abandoned_before)


def orphaned_files(attachments_folder):
    """Paths of the files in the folder that belong to no attachment and to no upload in progress."""
    # Listed before the attachments are read: a file listed here whose upload has finished then has
    # its attachment in what is read next.
    files = [(os.path.join(folder, name), name)
             for folder, _, names in os.walk(attachments_folder) for name in names]
    stored_names = _stored_names()
    abandoned_before = time.time() - ABANDONED_UPLOAD_AGE.total_seconds()
    return [path for path, name in files if _is_orphan(path, name, stored_names, abandoned_before)]
