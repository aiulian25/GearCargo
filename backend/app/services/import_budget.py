"""Ceilings for the imports any account may run: personal backups (JSON or ZIP) and LubeLogger archives.

The upload limit (MAX_UPLOAD_SIZE_MB) does not bound what parsing an upload costs: opening a ZIP parses its
whole file list, JSON becomes Python objects 20 to 50 times its size, and a LubeLogger database is scanned byte
by byte. Each ceiling here is checked before the step it protects, from the archive's end record, a member's
declared size or a count over the raw bytes. Sized on 2026-12-20: 8,000 records import in about 90 s and 94 MB,
a worker answers within 360 s, and imports take the exclusive restore lease, so one runs at a time.
"""
import hashlib
import json
import time
import zipfile

from app.services.backup_schema import ENTRY_COLLECTIONS, MODELS, BackupSchemaError
from app.services.system_restore_budget import CHUNK

MEGABYTE = 1024 * 1024

MAX_IMPORT_RECORDS = 20_000
MAX_JSON_DOCUMENT_BYTES = 16 * MEGABYTE
# A backup record holds about 25 JSON values; crafted JSON fits one in 3 bytes and costs about 70 bytes parsed.
MAX_JSON_VALUES = 600_000
MAX_JSON_DEPTH = 32
MAX_ARCHIVE_MEMBERS = 20_000
MAX_CENTRAL_DIRECTORY_BYTES = 4 * MEGABYTE
MAX_MEMBER_BYTES = 100 * MEGABYTE
MAX_TOTAL_UNCOMPRESSED_BYTES = 2 * 1024 * MEGABYTE
MAX_COMPRESSION_RATIO = 200
COMPRESSION_RATIO_CHECKED_FROM_BYTES = MEGABYTE
MAX_LUBELOG_DATABASE_BYTES = 32 * MEGABYTE
MAX_LUBELOG_DOCUMENTS = 40_000
LUBELOG_SCAN_SECONDS = 60

ARCHIVE_PATH = 'archive'
RECORDS_PATH = 'backup'
LUBELOG_DATABASE_PATH = 'database'
JSON_ENCODING = 'utf-8'

NOT_A_ZIP = ('This file is not a complete ZIP backup. If it was downloaded, the download may have stopped early: '
             'download it again and choose the new copy.')
TOO_MANY_FILES = 'The archive lists more files than an import takes ({limit:,}).'
MEMBER_TOO_LARGE = 'A file in the archive is too large to import (over {limit:,} MB).'
MEMBER_TOO_COMPRESSED = 'A file in the archive expands more than {limit:,} times its stored size.'
ARCHIVE_EXPANDS_TOO_FAR = 'The archive expands beyond the {limit:,} MB an import takes.'
FILE_TOO_LARGE = 'This file is larger than an import reads at once ({limit:,} MB).'
TOO_MANY_VALUES = 'The backup data holds more values than an import reads ({limit:,}).'
NESTED_TOO_DEEPLY = 'The backup data is nested too deeply.'
TOO_MANY_RECORDS = 'The backup holds more records than one import takes ({limit:,}).'
LUBELOG_TOO_MANY_DOCUMENTS = 'The LubeLogger database holds more records than one import takes ({limit:,}).'
LUBELOG_SCAN_TOO_SLOW = 'The LubeLogger database could not be read within {limit:,} seconds.'
NOT_RESTORABLE = ('This backup could not be restored by an import: {reason} It was not stored or sent, and earlier '
                  'backups were kept. Export your records as CSV to keep a copy, or remove records you no longer need.')
NOT_RESTORABLE_CODE = 'not_restorable'
EXPORT_NOT_RESTORABLE = 'A copy of your data, not a backup an import takes: {reason}'


class NotAZipBackup(BackupSchemaError, zipfile.BadZipFile):
    """A file that is not a readable ZIP. An input problem every selector answers with 400; still a
    BadZipFile for handlers that look for one. It escaped as a server error from two selectors (FIX-248)."""


class NotRestorable(BackupSchemaError):
    """A backup that the import of this same installation would refuse (FIX-038)."""


def open_archive(stream):
    """The ZIP in a seekable `stream`, opened only after its file list is known to be small enough to parse.

    ZipFile parses the whole central directory when it opens an archive, so the directory's size and entry
    count are read first from the end record, with the helper ZipFile itself uses for those numbers.
    """
    stream.seek(0)
    try:
        end_record = zipfile._EndRecData(stream)
    except OSError:
        end_record = None
    if not end_record:
        raise NotAZipBackup(NOT_A_ZIP, ARCHIVE_PATH)
    listed_files = end_record[zipfile._ECD_ENTRIES_TOTAL]
    file_list_bytes = end_record[zipfile._ECD_SIZE]
    if listed_files > MAX_ARCHIVE_MEMBERS or file_list_bytes > MAX_CENTRAL_DIRECTORY_BYTES:
        raise BackupSchemaError(TOO_MANY_FILES.format(limit=MAX_ARCHIVE_MEMBERS), ARCHIVE_PATH)
    try:
        archive = zipfile.ZipFile(stream)
    except zipfile.BadZipFile as damaged:
        raise NotAZipBackup(NOT_A_ZIP, ARCHIVE_PATH) from damaged
    try:
        _check_members(archive.infolist())
    except BaseException:
        archive.close()
        raise
    return archive


def _check_members(members):
    if len(members) > MAX_ARCHIVE_MEMBERS:
        raise BackupSchemaError(TOO_MANY_FILES.format(limit=MAX_ARCHIVE_MEMBERS), ARCHIVE_PATH)
    expanded = 0
    for member in members:
        if member.file_size > MAX_MEMBER_BYTES:
            raise BackupSchemaError(MEMBER_TOO_LARGE.format(limit=MAX_MEMBER_BYTES // MEGABYTE), ARCHIVE_PATH)
        if _expands_like_a_bomb(member):
            raise BackupSchemaError(MEMBER_TOO_COMPRESSED.format(limit=MAX_COMPRESSION_RATIO), ARCHIVE_PATH)
        expanded += member.file_size
        if expanded > MAX_TOTAL_UNCOMPRESSED_BYTES:
            raise BackupSchemaError(ARCHIVE_EXPANDS_TOO_FAR.format(limit=MAX_TOTAL_UNCOMPRESSED_BYTES // MEGABYTE),
                                    ARCHIVE_PATH)


def _expands_like_a_bomb(member):
    if member.file_size <= COMPRESSION_RATIO_CHECKED_FROM_BYTES:
        return False
    return member.file_size > member.compress_size * MAX_COMPRESSION_RATIO


def member_digest(archive, name):
    """SHA-256 and size of an archive member, read in chunks rather than whole."""
    checksum = hashlib.sha256()
    size = 0
    with archive.open(name) as member:
        while chunk := member.read(CHUNK):
            checksum.update(chunk)
            size += len(chunk)
    return checksum.hexdigest(), size


def read_member(archive, name, limit, path):
    """A member that is parsed whole, read only when its declared size is within `limit` bytes.

    ZipFile stops a member at its declared size and checks its CRC, so the declared size bounds the read.
    """
    if archive.getinfo(name).file_size > limit:
        raise BackupSchemaError(FILE_TOO_LARGE.format(limit=limit // MEGABYTE), path)
    return archive.read(name)


def load_json(raw, path):
    """Parse an import's JSON document, refused before parsing when it is too large or holds too many values."""
    _check_document_size(raw, path)
    try:
        document = json.loads(raw.decode(JSON_ENCODING))
    except RecursionError:
        raise BackupSchemaError(NESTED_TOO_DEEPLY, path) from None
    _check_nesting(document, path)
    return document


def _check_document_size(raw, path):
    if len(raw) > MAX_JSON_DOCUMENT_BYTES:
        raise BackupSchemaError(FILE_TOO_LARGE.format(limit=MAX_JSON_DOCUMENT_BYTES // MEGABYTE), path)
    if _most_values(raw) > MAX_JSON_VALUES:
        raise BackupSchemaError(TOO_MANY_VALUES.format(limit=MAX_JSON_VALUES), path)


def import_refusal(data, raw):
    """Why an import would refuse this backup document, given as data and as the bytes written, or None.

    A writer asks before it counts a backup as made: one that cannot be read back is no recovery point,
    and storing it would rotate away backups that can.
    """
    try:
        _check_document_size(raw, RECORDS_PATH)
        _check_nesting(data, RECORDS_PATH)
        check_record_count(data)
    except BackupSchemaError as refusal:
        return str(refusal)
    return None


def _most_values(raw):
    # Each value in a list or object but its last is followed by a comma, and each list or object opens with a
    # bracket, so commas plus opening brackets plus the root bound the values; commas in strings only add.
    return raw.count(b',') + raw.count(b'[') + raw.count(b'{') + 1


def _check_nesting(document, path):
    pending = [(document, 1)]
    while pending:
        value, depth = pending.pop()
        if depth > MAX_JSON_DEPTH:
            raise BackupSchemaError(NESTED_TOO_DEEPLY, path)
        pending.extend((child, depth + 1) for child in _children(value))


def _children(value):
    if isinstance(value, dict):
        return value.values()
    if isinstance(value, list):
        return value
    return ()


def check_record_count(data):
    """Refuse a backup holding more records than one import takes, before any record is copied or written."""
    if _record_count(data) > MAX_IMPORT_RECORDS:
        raise BackupSchemaError(TOO_MANY_RECORDS.format(limit=MAX_IMPORT_RECORDS), RECORDS_PATH)


def _record_count(data):
    if not isinstance(data, dict):
        return 0
    vehicles = [vehicle for vehicle in _rows(data.get('vehicles')) if isinstance(vehicle, dict)]
    entries = sum(len(_rows(vehicle.get(kind))) for vehicle in vehicles for kind in ENTRY_COLLECTIONS)
    return entries + sum(len(_rows(data.get(kind))) for kind in MODELS)


def _rows(value):
    return value if isinstance(value, list) else []


def lubelog_scan_deadline():
    return time.monotonic() + LUBELOG_SCAN_SECONDS


def check_lubelog_scan_time(deadline):
    if time.monotonic() > deadline:
        raise BackupSchemaError(LUBELOG_SCAN_TOO_SLOW.format(limit=LUBELOG_SCAN_SECONDS), LUBELOG_DATABASE_PATH)


def check_lubelog_documents(documents_found):
    if documents_found > MAX_LUBELOG_DOCUMENTS:
        raise BackupSchemaError(LUBELOG_TOO_MANY_DOCUMENTS.format(limit=MAX_LUBELOG_DOCUMENTS),
                                LUBELOG_DATABASE_PATH)
