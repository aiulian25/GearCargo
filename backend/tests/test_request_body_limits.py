"""M-12: a request may send only what its route takes — 2 MB, more only for backup files and pictures or documents."""
from io import BytesIO
import json
import os

import pytest
from flask import request
from werkzeug.exceptions import RequestEntityTooLarge
from werkzeug.test import EnvironBuilder

from app import db
from app.models import Attachment
from app.routes import backup

MEGABYTE = 1024 * 1024
BODY_LIMIT = 2 * MEGABYTE
ATTACHMENT_LIMIT_MESSAGE = 'File too large. Maximum size is 10 MB.'
OVERSIZED_ATTACHMENT = 12 * MEGABYTE
LOGIN_URL = '/api/auth/login'
UPLOAD_URL = '/api/backup/upload'
ATTACHMENTS_URL = '/api/attachments'


def sign_in_body(padding):
    return json.dumps({'email': 'nobody@example.invalid', 'password': 'wrong', 'padding': 'a' * padding})


def large_backup(user, folder):
    """A real backup archive that a receipt makes larger than the body limit."""
    receipt = folder / 'receipt.pdf'
    receipt.write_bytes(b'%PDF-1.4\n' + os.urandom(BODY_LIMIT + MEGABYTE))
    db.session.add(Attachment(user_id=user.id, filename='receipt.pdf', filepath=str(receipt)))
    db.session.commit()
    archive, _ = backup.create_backup_zip(user)
    content = archive.getvalue()
    assert len(content) > BODY_LIMIT
    return content


@pytest.mark.parametrize('extra, refused', [(0, False), (1, True)], ids=['exactly-the-limit', 'one-byte-over'])
def test_an_anonymous_body_over_two_megabytes_is_refused_unread(client, extra, refused):
    body = sign_in_body(BODY_LIMIT - len(sign_in_body(0)) + extra)

    response = client.post(LOGIN_URL, data=body, content_type='application/json')

    assert (response.status_code == 413) == refused, response.json
    assert ('2 MB' in response.json['error']) == refused


def test_a_body_without_content_length_is_cut_at_the_limit(app):
    environ = EnvironBuilder(path=LOGIN_URL, method='POST').get_environ()
    environ.pop('CONTENT_LENGTH', None)
    environ.update({'wsgi.input': BytesIO(sign_in_body(BODY_LIMIT + MEGABYTE).encode()), 'wsgi.input_terminated': True})

    with app.request_context(environ):
        assert len(request.get_data()) == BODY_LIMIT
        with pytest.raises(RequestEntityTooLarge):
            request.stream.read(1)


def test_a_backup_file_larger_than_the_body_limit_is_still_stored(client, user, auth_headers, tmp_path):
    content = large_backup(user, tmp_path)

    response = client.post(UPLOAD_URL, headers=auth_headers(user.id), data={'file': (BytesIO(content), 'large.zip')})

    assert response.status_code == 200, response.json


def test_backup_files_follow_max_upload_size_mb(app, client, user, auth_headers, tmp_path):
    content = large_backup(user, tmp_path)
    app.config['MAX_UPLOAD_SIZE'] = MEGABYTE

    response = client.post(UPLOAD_URL, headers=auth_headers(user.id), data={'file': (BytesIO(content), 'large.zip')})

    assert response.status_code == 413


def test_an_attachment_keeps_its_own_limit_and_message(client, user, auth_headers):
    response = client.post(ATTACHMENTS_URL, headers=auth_headers(user.id),
                           data={'file': (BytesIO(b'%PDF-1.4\n' + bytes(OVERSIZED_ATTACHMENT)), 'receipt.pdf')})

    assert response.status_code == 413
    assert response.json['error'] == ATTACHMENT_LIMIT_MESSAGE
