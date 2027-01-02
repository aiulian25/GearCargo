"""FIX-237: two backups made on request in the same second each keep their own file."""
import json
import threading
import zipfile
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path

import pytest

from app import db
from app.models import Backup, Vehicle
from app.routes import backup

RUN_NOW_URL = '/api/backup/run-now'
ONE_SECOND = datetime(2026, 11, 14, 9, 30, 0, tzinfo=timezone.utc)
PARALLEL_WRITERS = 6


class FrozenClock(datetime):
    @classmethod
    def now(cls, tz=None):
        return ONE_SECOND


@pytest.fixture()
def one_second(monkeypatch):
    monkeypatch.setattr(backup, 'datetime', FrozenClock)


def _vehicle_names(archive_bytes):
    with zipfile.ZipFile(BytesIO(archive_bytes)) as archive:
        return sorted(vehicle['name'] for vehicle in json.loads(archive.read('backup_data.json'))['vehicles'])


def _add_vehicle(user, name):
    db.session.add(Vehicle(user_id=user.id, name=name))
    db.session.commit()


def test_two_backups_in_one_second_are_two_files_that_download_and_restore(
        app, client, user, auth_headers, one_second):
    headers = auth_headers(user.id)
    _add_vehicle(user, 'First car')
    first = client.post(RUN_NOW_URL, headers=headers, json={'include_attachments': False})
    _add_vehicle(user, 'Second car')
    second = client.post(RUN_NOW_URL, headers=headers, json={'include_attachments': False})

    assert (first.status_code, second.status_code) == (200, 200), (first.json, second.json)
    rows = Backup.query.filter_by(user_id=user.id, status='completed').order_by(Backup.id).all()
    names = [row.filename for row in rows]
    assert len(set(names)) == 2
    assert all(Path(row.filepath).stat().st_size == row.file_size for row in rows)
    downloads = [client.get(f'/api/backup/download/{name}', headers=headers) for name in names]
    assert [_vehicle_names(download.data) for download in downloads] == [['First car'], ['First car', 'Second car']]

    Vehicle.query.filter_by(user_id=user.id).delete()
    db.session.commit()
    restored = client.post('/api/backup/import', headers=headers,
                           data={'file': (BytesIO(downloads[0].data), names[0])})

    assert restored.status_code == 200, restored.json
    assert [vehicle.name for vehicle in Vehicle.query.filter_by(user_id=user.id)] == ['First car']


def test_writers_at_the_same_moment_never_share_a_file(app, user, one_second):
    written, failures = [], []

    def write(number):
        with app.app_context():
            try:
                written.append(backup.save_backup_to_disk(user_for_threads, BytesIO(b'backup %d' % number))[1])
            except Exception as failure:  # reported below, with the thread's own traceback lost otherwise
                failures.append(failure)

    user_for_threads = db.session.get(type(user), user.id)
    db.session.expunge(user_for_threads)
    writers = [threading.Thread(target=write, args=(number,)) for number in range(PARALLEL_WRITERS)]
    for writer in writers:
        writer.start()
    for writer in writers:
        writer.join()

    assert failures == []
    assert len(set(written)) == PARALLEL_WRITERS
    assert sorted(Path(path).read_bytes() for path in written) == sorted(b'backup %d' % n for n in range(PARALLEL_WRITERS))


def test_a_backup_that_cannot_be_written_leaves_no_claimed_name(app, user, one_second, monkeypatch):
    def full_disk(_source, _destination, _before_publish=None):
        raise OSError(28, 'No space left on device')

    monkeypatch.setattr(backup.backup_crypto, 'atomic_write', full_disk)

    with pytest.raises(OSError):
        backup.save_backup_to_disk(user, BytesIO(b'backup'))

    assert list((Path(backup.get_backup_folder()) / str(user.id)).iterdir()) == []
