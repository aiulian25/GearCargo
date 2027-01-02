"""Which stored files a database refers to, and which of them a set of folders lacks (FIX-105).

A system archive holds the database and the media folders. Nothing else ties the two together,
so an archive written while a receipt was away looked complete and a restore replaced a folder
that still had the receipt. A record may also name a file that never existed here: a restore of
a personal backup without files keeps the document's details and no bytes. The database cannot
tell the two apart, which is why a gap is reported at export and refused at restore only when
this installation still holds the file.
"""
from pathlib import Path, PurePosixPath

from sqlalchemy import text

ATTACHMENTS = 'attachments'
UPLOADS = 'uploads'
UPLOADS_REFERENCE_PREFIX = '/uploads/'
REFERENCE_QUERIES = (
    (ATTACHMENTS, 'SELECT filepath FROM attachments WHERE filepath IS NOT NULL'),
    (UPLOADS, 'SELECT photo FROM vehicles WHERE photo IS NOT NULL'),
    (UPLOADS, 'SELECT avatar FROM users WHERE avatar IS NOT NULL'),
)


def _stays_inside(relative):
    return bool(relative.parts) and not relative.is_absolute() and '..' not in relative.parts


def _attachment_path(value, attachment_root):
    path = Path(value)
    if not path.is_absolute():
        return PurePosixPath(path.as_posix())
    try:
        return PurePosixPath(path.relative_to(attachment_root).as_posix())
    except ValueError:
        # Stored under another root than this installation's: not something this check can place.
        return None


def _upload_path(value):
    if not value.startswith(UPLOADS_REFERENCE_PREFIX):
        return None
    return PurePosixPath(value[len(UPLOADS_REFERENCE_PREFIX):])


def referenced_files(connection, attachment_root):
    """(storage, relative path) of every original the database names: documents, vehicle photos, avatars."""
    found = set()
    for storage, query in REFERENCE_QUERIES:
        for (value,) in connection.execute(text(query)):
            relative = _attachment_path(value, Path(attachment_root)) if storage == ATTACHMENTS else _upload_path(value)
            if relative is not None and _stays_inside(relative):
                found.add((storage, str(relative)))
    return found


def missing_from(references, folders):
    """The references with no file in `folders`, a mapping of storage name to folder."""
    return sorted(reference for reference in references
                  if not (Path(folders[reference[0]]) / reference[1]).is_file())


def attachment_root_of_records(connection, attachment_root, archived_attachments):
    """The folder the records of a backup keep their documents under, when it is not `attachment_root`.

    A record stores its document's full path. Restoring records written under one folder onto an
    installation that keeps documents under another puts the bytes in the new folder and leaves every
    record pointing at the old one: the restore succeeds and no document opens (FIX-241). Only a
    record whose file is in the archive counts; one that points nowhere was already broken at the source.
    Returns None when every such record is under `attachment_root`.
    """
    attachment_root, archived_attachments = Path(attachment_root), Path(archived_attachments)
    for (value,) in connection.execute(text(REFERENCE_QUERIES[0][1])):
        stored = Path(value)
        if not stored.is_absolute() or stored.is_relative_to(attachment_root):
            continue
        # The archive holds a document by its path below the attachment folder: find where that part starts.
        for depth in range(1, len(stored.parts)):
            if (archived_attachments / Path(*stored.parts[-depth:])).is_file():
                return str(Path(*stored.parts[:-depth]))
    return None
