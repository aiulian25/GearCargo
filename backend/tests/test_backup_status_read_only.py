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
