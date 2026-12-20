"""Audit N-07: an external restore takes no more of the remote file than the largest backup this server restores."""
import gzip
from pathlib import Path

import pytest

from app.routes import backup
from app.services.limited_download import CONTENT_LENGTH_HEADER, READ_PIECE_BYTES
from tests.streamed_response import CountedBody, streamed_response

RESTORE_URL = '/api/backup/external/restore'
REMOTE_NAME = 'remote.zip'
RESTORE_REQUEST = {'filename': REMOTE_NAME, 'url': 'https://backup.invalid', 'api_key': 'user:app-password'}
LIMIT_SETTING = 'MAX_UPLOAD_SIZE'
KIBIBYTE = 1024
LIMIT_BYTES = 16 * KIBIBYTE
# Far more than the limit plus one piece of reading, so a test can tell where the reading stopped.
OVERSIZED_FILE = bytes(1024 * KIBIBYTE)
SIZE_NOT_A_NUMBER = 'unknown'
CONTENT_ENCODING_HEADER = 'Content-Encoding'
GZIP = 'gzip'
TOO_LARGE = 413
OK = 200
DOCUMENTATION_ADDRESS = '192.0.2.10'  # RFC 5737: never a real host


def _size_declared(content):
    return {CONTENT_LENGTH_HEADER: str(len(content))}


def _size_not_declared(content):
    return {}


def _size_not_a_number(content):
    return {CONTENT_LENGTH_HEADER: SIZE_NOT_A_NUMBER}


def _compressed_and_size_declared(content):
    return {**_size_declared(content), CONTENT_ENCODING_HEADER: GZIP}


RESTORE_OR_PREVIEW = pytest.mark.parametrize('preview', [False, True], ids=['restore', 'preview'])
SIZE_DECLARED_OR_NOT = pytest.mark.parametrize(
    'headers_for', [_size_declared, _size_not_declared], ids=['size declared', 'no size declared'])
SIZE_UNKNOWN = pytest.mark.parametrize(
    'headers_for', [_size_not_declared, _size_not_a_number], ids=['no size declared', 'size not a number'])


@pytest.fixture(autouse=True)
def small_limit(app):
    app.config[LIMIT_SETTING] = LIMIT_BYTES


@pytest.fixture()
def signed_in(user, auth_headers):
    return auth_headers(user.id)


@pytest.fixture()
def archive(user):
    return backup.create_backup_zip(user)[0].getvalue()


def _serve(monkeypatch, content, headers_for):
    """Have the remote server answer with `content`; returns the body, which counts what is taken of it.

    Only name resolution and sending are faked, so _safe_webdav_request reads the answer with its own limits.
    """
    body = CountedBody(content)
    # Built here and kept for the whole test: a response nobody holds any more is closed by Python
    # itself, which would hide a restore that left its connection open.
    response = streamed_response(body, headers_for(content))
    monkeypatch.setattr(backup, '_resolve_public_ips', lambda host, port=443: [DOCUMENTATION_ADDRESS])
    monkeypatch.setattr(backup.requests.Session, 'request', lambda session, method, url, **kwargs: response)
    return body


def _restore(client, signed_in, **options):
    return client.post(RESTORE_URL, headers=signed_in, json={**RESTORE_REQUEST, **options})


def _local_copy(app, user):
    return Path(app.config['BACKUP_FOLDER']) / str(user.id) / REMOTE_NAME


@RESTORE_OR_PREVIEW
def test_a_remote_file_declared_over_the_limit_is_refused_unread(client, signed_in, monkeypatch, preview):
    body = _serve(monkeypatch, OVERSIZED_FILE, _size_declared)

    response = _restore(client, signed_in, preview=preview)

    assert response.status_code == TOO_LARGE, response.json
    assert body.bytes_taken == 0


@RESTORE_OR_PREVIEW
@SIZE_UNKNOWN
def test_reading_a_remote_file_stops_once_it_passes_the_limit(client, signed_in, monkeypatch, headers_for, preview):
    body = _serve(monkeypatch, OVERSIZED_FILE, headers_for)

    response = _restore(client, signed_in, preview=preview)

    assert response.status_code == TOO_LARGE, response.json
    assert body.bytes_taken <= LIMIT_BYTES + READ_PIECE_BYTES


def test_a_compressed_answer_that_unpacks_past_the_limit_is_refused(client, signed_in, monkeypatch):
    sent = gzip.compress(OVERSIZED_FILE)
    assert len(sent) < LIMIT_BYTES
    _serve(monkeypatch, sent, _compressed_and_size_declared)

    response = _restore(client, signed_in)

    assert response.status_code == TOO_LARGE, response.json


def test_the_refusal_names_the_limit(client, signed_in, monkeypatch):
    _serve(monkeypatch, OVERSIZED_FILE, _size_declared)

    response = _restore(client, signed_in)

    assert backup.format_file_size(LIMIT_BYTES) in response.json['error']


def test_a_refused_remote_file_is_not_kept(app, client, user, signed_in, monkeypatch):
    _serve(monkeypatch, OVERSIZED_FILE, _size_not_declared)

    _restore(client, signed_in)

    assert not _local_copy(app, user).exists()


@SIZE_DECLARED_OR_NOT
def test_the_connection_of_a_refused_remote_file_is_closed(client, signed_in, monkeypatch, headers_for):
    body = _serve(monkeypatch, OVERSIZED_FILE, headers_for)

    _restore(client, signed_in)

    assert body.closed


@SIZE_DECLARED_OR_NOT
def test_a_remote_backup_of_exactly_the_limit_is_restored(app, client, user, signed_in, monkeypatch, archive,
                                                         headers_for):
    app.config[LIMIT_SETTING] = len(archive)
    _serve(monkeypatch, archive, headers_for)

    response = _restore(client, signed_in)

    assert response.status_code == OK, response.json
    assert _local_copy(app, user).read_bytes() == archive


@SIZE_DECLARED_OR_NOT
def test_a_remote_backup_one_byte_over_the_limit_is_refused(app, client, signed_in, monkeypatch, archive,
                                                           headers_for):
    app.config[LIMIT_SETTING] = len(archive) - 1
    _serve(monkeypatch, archive, headers_for)

    response = _restore(client, signed_in)

    assert response.status_code == TOO_LARGE, response.json
