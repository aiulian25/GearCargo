"""FIX-135 and FIX-136: avatar history survives a fresh read, and an avatar is published before it is recorded."""
import io
import os
from urllib.parse import urlparse

import pytest

from app import db
from app.models import User

PNG = b'\x89PNG\r\n\x1a\n' + b'\x00' * 32
MAX_HISTORY = 10


@pytest.fixture
def avatars(app, tmp_path, monkeypatch):
    """Avatar files go under a temporary folder; returns that account folder's path builder."""
    monkeypatch.setattr(app, 'root_path', str(tmp_path / 'app'))
    return lambda user_id: tmp_path / 'uploads' / 'avatars' / str(user_id)


def upload(client, auth_headers, user_id, number):
    data = {'avatar': (io.BytesIO(PNG + bytes([number])), f'face-{number}.png', 'image/png')}
    return client.post('/api/auth/avatar', headers=auth_headers(user_id), data=data, content_type='multipart/form-data')


def path_of(url):
    return urlparse(url).path


def fresh(client, auth_headers, user_id):
    """The avatars as a new request reads them, with no state kept from earlier requests."""
    db.session.remove()
    body = client.get('/api/auth/avatars', headers=auth_headers(user_id)).get_json()
    return path_of(body['current_avatar'] or ''), [path_of(url) for url in body['avatar_history']]


def test_history_survives_a_fresh_read_through_uploads_choices_and_removal(client, user, auth_headers, avatars):
    user_id = user.id
    first = path_of(upload(client, auth_headers, user_id, 1).get_json()['avatar_url'])
    second = path_of(upload(client, auth_headers, user_id, 2).get_json()['avatar_url'])
    assert fresh(client, auth_headers, user_id) == (second, [first])

    assert client.put('/api/auth/avatar/select', headers=auth_headers(user_id), json={'avatar_url': first}).status_code == 200
    assert fresh(client, auth_headers, user_id) == (first, [second])

    assert client.delete('/api/auth/avatar', headers=auth_headers(user_id)).status_code == 200
    current, history = fresh(client, auth_headers, user_id)
    assert current == '' and set(history) == {first, second}


def test_twelve_uploads_keep_ten_in_history_and_on_disk(client, user, auth_headers, avatars):
    user_id = user.id
    urls = [path_of(upload(client, auth_headers, user_id, number).get_json()['avatar_url']) for number in range(12)]

    current, history = fresh(client, auth_headers, user_id)

    assert current == urls[-1]
    assert history == list(reversed(urls[1:-1]))[:MAX_HISTORY]
    assert sorted(os.listdir(avatars(user_id))) == sorted(os.path.basename(url) for url in [current, *history])


def test_a_deleted_history_entry_stays_deleted(client, user, auth_headers, avatars):
    user_id = user.id
    first = path_of(upload(client, auth_headers, user_id, 1).get_json()['avatar_url'])
    upload(client, auth_headers, user_id, 2)

    assert client.delete(f'/api/auth/avatar/{os.path.basename(first)}', headers=auth_headers(user_id)).status_code == 200

    assert first not in fresh(client, auth_headers, user_id)[1]


def test_a_file_that_cannot_be_published_keeps_the_previous_avatar(client, user, auth_headers, avatars, monkeypatch):
    user_id = user.id
    first = path_of(upload(client, auth_headers, user_id, 1).get_json()['avatar_url'])
    real_replace = os.replace
    monkeypatch.setattr(os, 'replace', lambda *args: (_ for _ in ()).throw(OSError('disk refused')))

    answer = upload(client, auth_headers, user_id, 2)

    monkeypatch.setattr(os, 'replace', real_replace)
    assert answer.status_code == 500
    assert fresh(client, auth_headers, user_id) == (first, [])
    assert (avatars(user_id) / os.path.basename(first)).exists()


def test_a_failed_commit_leaves_no_unreferenced_avatar(client, user, auth_headers, avatars, monkeypatch):
    user_id = user.id
    first = path_of(upload(client, auth_headers, user_id, 1).get_json()['avatar_url'])
    real_commit = db.session.commit
    calls = {'count': 0}

    def failing_commit():
        # Only the commit carrying the account's new avatar fails; the request's other commits go through.
        if not any(isinstance(row, User) for row in db.session.dirty):
            return real_commit()
        calls['count'] += 1
        raise RuntimeError('database unavailable')
    monkeypatch.setattr(db.session, 'commit', failing_commit)

    answer = upload(client, auth_headers, user_id, 2)

    monkeypatch.setattr(db.session, 'commit', real_commit)
    assert answer.status_code == 500 and calls['count'] == 1
    assert fresh(client, auth_headers, user_id) == (first, [])
    published = [name for name in os.listdir(avatars(user_id)) if not name.endswith('.tmp')]
    assert published == [os.path.basename(first)]
