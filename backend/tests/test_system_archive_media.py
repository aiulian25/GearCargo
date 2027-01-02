"""FIX-105: a system archive is checked against the files its own records name."""
import gzip
import json
import os
import tarfile
from io import BytesIO
from pathlib import Path

import pytest

from app import db
from app.models import Attachment, Vehicle
from app.routes import backup
from app.services import system_archive_media

EXPORT_URL = '/api/backup/system/export'
UNAVAILABLE_HEADER = 'X-Backup-Unavailable-Files'
EARLIER_ARCHIVES = 3


@pytest.fixture()
def media(app, user, tmp_path, monkeypatch):
    """Both media folders, a receipt and a photo on disk, and the records that name them."""
    attachments, uploads = Path(app.config['UPLOAD_FOLDER']), tmp_path / 'uploads'
    (attachments / str(user.id)).mkdir(parents=True, exist_ok=True)
    (uploads / 'vehicles').mkdir(parents=True)
    monkeypatch.setattr(backup, 'get_uploads_folder', lambda: str(uploads))
    monkeypatch.setattr(backup, '_run_pg_dump_bytes', lambda: gzip.compress(b'SELECT 1;'))
    receipt = attachments / str(user.id) / 'receipt.pdf'
    receipt.write_bytes(b'receipt')
    (attachments / str(user.id) / 'sibling.pdf').write_bytes(b'sibling')
    (uploads / 'vehicles' / 'car.jpg').write_bytes(b'photo')
    vehicle = Vehicle(user_id=user.id, name='Car', photo='/uploads/vehicles/car.jpg')
    db.session.add(vehicle)
    db.session.flush()
    for name in ('receipt.pdf', 'sibling.pdf'):
        db.session.add(Attachment(user_id=user.id, vehicle_id=vehicle.id, filename=name,
                                  filepath=str(attachments / str(user.id) / name)))
    user.is_admin = True
    db.session.commit()
    return {'attachments': attachments, 'uploads': uploads, 'receipt': receipt}


def test_the_records_name_documents_photos_and_avatars_inside_the_media_folders(app, user, media):
    user.avatar = f'/uploads/avatars/{user.id}/me.png'
    outside = [Attachment(user_id=user.id, filename='elsewhere.pdf', filepath='/another/installation/elsewhere.pdf'),
               Attachment(user_id=user.id, filename='escape.pdf', filepath='../escape.pdf')]
    db.session.add_all([*outside, Vehicle(user_id=user.id, name='Preset picture', photo='/static/car.svg')])
    db.session.commit()

    references = system_archive_media.referenced_files(db.session.connection(), media['attachments'])

    assert references == {('attachments', f'{user.id}/receipt.pdf'), ('attachments', f'{user.id}/sibling.pdf'),
                          ('uploads', 'vehicles/car.jpg'), ('uploads', f'avatars/{user.id}/me.png')}
    assert system_archive_media.missing_from(references, media) == [('uploads', f'avatars/{user.id}/me.png')]


def test_an_export_says_how_many_named_files_it_could_not_include(client, user, auth_headers, media):
    media['receipt'].unlink()

    response = client.post(EXPORT_URL, headers=auth_headers(user.id, is_admin=True), json={'encrypt': False})

    assert response.status_code == 200, response.json
    assert response.headers[UNAVAILABLE_HEADER] == '1'
    with tarfile.open(fileobj=BytesIO(response.data), mode='r:gz') as archive:
        assert json.load(archive.extractfile('manifest.json'))['media']['unavailable_files'] == 1
        assert f'media/attachments/{user.id}/sibling.pdf' in archive.getnames()


def test_a_complete_export_reports_none_missing(client, user, auth_headers, media):
    response = client.post(EXPORT_URL, headers=auth_headers(user.id, is_admin=True), json={'encrypt': False})

    assert response.status_code == 200, response.json
    assert response.headers[UNAVAILABLE_HEADER] == '0'


@pytest.mark.parametrize('folder', ['attachments', 'uploads'])
def test_an_export_without_a_media_folder_writes_nothing_and_rotates_nothing(client, user, auth_headers, media, folder):
    system_folder = Path(backup.get_system_backup_folder())
    system_folder.mkdir(parents=True, exist_ok=True)
    earlier = sorted(system_folder / f'{backup.SYSTEM_BACKUP_PREFIX}_manual_2026110{day}_030000.tar.gz'
                     for day in range(1, EARLIER_ARCHIVES + 1))
    for archive in earlier:
        archive.write_bytes(b'an earlier complete archive')
    os.rename(media[folder], str(media[folder]) + '.away')

    response = client.post(EXPORT_URL, headers=auth_headers(user.id, is_admin=True), json={'encrypt': False})

    assert response.status_code == 500
    assert folder in response.json['error']
    assert sorted(system_folder.iterdir()) == earlier
