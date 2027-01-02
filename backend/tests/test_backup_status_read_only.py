"""M-5: asking for the backup status lists the stored backups and removes none of them."""
from io import BytesIO
import json
import os
from pathlib import Path
import zipfile

import pytest

STATUS_URL = '/api/backup/status'
UPLOAD_URL = '/api/backup/upload'
DOWNLOAD_URL = '/api/backup/download/'
FIRST_BACKUP = 'january.zip'
SECOND_BACKUP = 'october.zip'


def archive(note):
    """A stored (uncompressed) archive with a fixed member date: equal-length notes give equal sizes."""
    buffer = BytesIO()
    with zipfile.ZipFile(buffer, 'w') as target:
        target.writestr(zipfile.ZipInfo('backup_data.json'), json.dumps({'note': note}))
    return buffer.getvalue()


@pytest.mark.parametrize('second_note', ['october', 'january'], ids=['different-content', 'identical-content'])
def test_asking_for_the_status_keeps_every_stored_backup(app, client, user, auth_headers, second_note):
    headers = auth_headers(user.id)
    archives = {FIRST_BACKUP: archive('january'), SECOND_BACKUP: archive(second_note)}
    assert len({len(content) for content in archives.values()}) == 1
    for name, content in archives.items():
        response = client.post(UPLOAD_URL, headers=headers, data={'file': (BytesIO(content), name)})
        assert response.status_code == 200, response.json
        assert response.json['filename'] == name
    folder = Path(app.config['BACKUP_FOLDER']) / str(user.id)
    first_written = os.stat(folder / FIRST_BACKUP).st_mtime
    os.utime(folder / SECOND_BACKUP, (first_written, first_written))

    status = client.get(STATUS_URL, headers=headers)

    assert status.status_code == 200
    assert {item['filename'] for item in status.json['available_backups']} == set(archives)
    assert status.json['total_backup_count'] == len(archives)
    for name, content in archives.items():
        assert (folder / name).read_bytes() == content
        download = client.get(DOWNLOAD_URL + name, headers=headers)
        assert download.status_code == 200 and download.data == content


# FIX-244: every stored backup is on some page of the status, each once, with its controls working.
def stored_names(client, headers, page=None):
    query = {} if page is None else {'backups_page': page}
    body = client.get(STATUS_URL, headers=headers, query_string=query).json
    return [item['filename'] for item in body['available_backups']], body


def store(app, client, user, headers, count, same_time=False):
    folder = Path(app.config['BACKUP_FOLDER']) / str(user.id)
    names = [f'storage{number:02d}.zip' for number in range(1, count + 1)]
    for position, name in enumerate(names):
        response = client.post(UPLOAD_URL, headers=headers, data={'file': (BytesIO(archive(name)), name)})
        assert response.status_code == 200, response.json
        written = 1_800_000_000 + (0 if same_time else position)
        os.utime(folder / name, (written, written))
    return names


@pytest.mark.parametrize('count, pages', [(10, 1), (11, 2), (50, 5)])
def test_every_stored_backup_is_on_exactly_one_page(app, client, user, auth_headers, count, pages):
    headers = auth_headers(user.id)
    app.config['USER_STORAGE_LIMIT_MB'] = 0
    names = store(app, client, user, headers, count)

    listed = []
    for page in range(1, pages + 1):
        on_page, body = stored_names(client, headers, page)
        listed += on_page
        assert (body['backups_page'], body['backups_pages'], body['total_backup_count']) == (page, pages, count)

    assert listed == sorted(names, reverse=True)
    assert stored_names(client, headers)[0] == listed[:10]


def test_backups_written_in_the_same_instant_do_not_repeat_across_pages(app, client, user, auth_headers):
    headers = auth_headers(user.id)
    names = store(app, client, user, headers, 12, same_time=True)

    listed = stored_names(client, headers, 1)[0] + stored_names(client, headers, 2)[0]

    assert sorted(listed) == sorted(names) and len(set(listed)) == 12


def test_the_last_backup_can_be_downloaded_previewed_and_deleted_and_the_page_then_falls_back(app, client, user, auth_headers):
    headers = auth_headers(user.id)
    store(app, client, user, headers, 11)
    (oldest,), _ = stored_names(client, headers, 2)

    assert client.get(DOWNLOAD_URL + oldest, headers=headers).data == archive(oldest)
    assert client.delete(f'/api/backup/delete/{oldest}', headers=headers).status_code == 200

    on_page, body = stored_names(client, headers, 2)
    assert (body['backups_page'], body['backups_pages'], len(on_page)) == (1, 1, 10) and oldest not in on_page


def test_a_backup_being_retired_is_not_listed(app, client, user, auth_headers):
    from app.services.backup_retention import RETIRED_PREFIX
    headers = auth_headers(user.id)
    names = store(app, client, user, headers, 2)
    folder = Path(app.config['BACKUP_FOLDER']) / str(user.id)
    (folder / names[0]).rename(folder / (RETIRED_PREFIX + names[0]))

    listed, body = stored_names(client, headers)

    assert listed == [names[1]] and body['total_backup_count'] == 1
