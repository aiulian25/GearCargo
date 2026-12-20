"""Only a request presenting an access token that verifies takes the exclusive restore lease, once its body arrived.

Before, the import, restore and permanent-delete routes took the app-wide exclusive lease before authentication and
read the request body under it: an anonymous client sending a slow upload to /api/backup/import made every other
request answer 503 until the worker timed out, again and again. Now an anonymous request takes the shared lease like
any other and is refused by its route, and a signed-in one receives its whole body before taking the exclusive lease.
"""
import io
import os
import threading
from datetime import datetime, timedelta, timezone

import jwt
import pytest
from werkzeug.datastructures import FileStorage
from werkzeug.test import encode_multipart

from app.services import restore_transaction as tx
from test_busy_permanent_deletes import hold_lease_elsewhere

IMPORT_URL = '/api/backup/import'
ORDINARY_URL = '/api/vehicles'
EXCLUSIVE_REQUESTS = [
    ('POST', '/api/backup/import'),
    ('POST', '/api/backup/import/lubelog'),
    ('POST', '/api/backup/system/import'),
    ('POST', '/api/backup/external/restore'),
    ('POST', '/api/backup/restore/backup.zip'),
    ('DELETE', '/api/vehicles/1?hard=true'),
    ('DELETE', '/api/auth/account'),
    ('DELETE', '/api/admin/users/1'),
    ('DELETE', '/api/attachments/1'),
]
ANSWERED = 200
REFUSED_UNSIGNED = 401
SHORT_WAIT_SECONDS = 0.5
BODY_TIMEOUT_SECONDS = 5
FORGED_SECRET = 'not-the-server-secret-but-long-enough-for-hs256'
EXPIRED_BY = timedelta(minutes=5)
BACKUP_FILE = ('backup.json', b'{"version": "4.8"}')


def multipart_body(file_name, content):
    boundary, body = encode_multipart({'merge_mode': 'merge',
                                       'file': FileStorage(io.BytesIO(content), filename=file_name)})
    return body, f'multipart/form-data; boundary={boundary}'


def access_token(secret, expires_at):
    return jwt.encode({'user_id': 1, 'type': 'access', 'jti': 'forged-session', 'exp': expires_at},
                      secret, algorithm='HS256')


def anonymous_credentials(app, kind):
    now = datetime.now(timezone.utc)
    if kind == 'forged':
        return {'Authorization': f'Bearer {access_token(FORGED_SECRET, now + EXPIRED_BY)}'}
    if kind == 'expired':
        return {'Authorization': f"Bearer {access_token(app.config['JWT_SECRET_KEY'], now - EXPIRED_BY)}"}
    return {}


class HeldBody(io.BytesIO):
    """A request body that arrives only when the test lets it, as a slow client's would."""

    def __init__(self, content):
        super().__init__(content)
        self.reading = threading.Event()
        self.released = threading.Event()

    def readinto(self, buffer):
        self.reading.set()
        self.released.wait(BODY_TIMEOUT_SECONDS)
        return super().readinto(buffer)


@pytest.mark.parametrize('credentials', ['none', 'forged', 'expired'])
@pytest.mark.parametrize('method,url', EXCLUSIVE_REQUESTS)
def test_an_unsigned_request_never_waits_for_the_exclusive_lease(app, client, monkeypatch, credentials, method, url):
    monkeypatch.setattr(tx, 'EXCLUSIVE_REQUEST_WAIT_SECONDS', SHORT_WAIT_SECONDS)
    running_request = hold_lease_elsewhere(app)
    try:
        answer = client.open(url, method=method, headers=anonymous_credentials(app, credentials))
    finally:
        os.close(running_request)

    # Waiting for the exclusive lease would have ended in 503 while another request holds the shared one.
    assert answer.status_code == REFUSED_UNSIGNED, answer.get_json()


def test_a_signed_in_upload_has_arrived_before_the_exclusive_lease(app, client, user, auth_headers, monkeypatch):
    body, content_type = multipart_body(*BACKUP_FILE)
    stream = io.BytesIO(body)
    received_when_exclusive = []
    exclusive_guard = tx.activity_guard

    def recording_guard(**options):
        if options.get('exclusive'):
            received_when_exclusive.append(stream.tell())
        return exclusive_guard(**options)

    monkeypatch.setattr(tx, 'activity_guard', recording_guard)

    client.post(IMPORT_URL, input_stream=stream, content_type=content_type, content_length=len(body),
                headers=auth_headers(user.id))

    assert received_when_exclusive, 'the signed-in import never asked for the exclusive lease'
    assert received_when_exclusive[0] == len(body)


@pytest.mark.parametrize('signed_in', [False, True], ids=['anonymous', 'signed in'])
def test_a_slow_upload_keeps_no_other_request_waiting(app, user, auth_headers, signed_in):
    body, content_type = multipart_body(*BACKUP_FILE)
    held = HeldBody(body)
    headers = auth_headers(user.id)
    upload_headers = headers if signed_in else {}
    upload = threading.Thread(target=lambda: app.test_client().post(
        IMPORT_URL, input_stream=held, content_type=content_type, content_length=len(body), headers=upload_headers))
    upload.start()
    try:
        assert held.reading.wait(BODY_TIMEOUT_SECONDS), 'the upload never started to send its body'
        answer = app.test_client().get(ORDINARY_URL, headers=headers)
    finally:
        held.released.set()
        upload.join(BODY_TIMEOUT_SECONDS)

    assert answer.status_code == ANSWERED, answer.get_json()
