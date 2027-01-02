"""M-9: the scheduled system backup stages on the backups volume — never in /tmp, which is RAM in the container —
and the administrators hear when its last attempt fails."""
from datetime import datetime
import os
from pathlib import Path
import shlex
import subprocess
import tarfile
import time

import pytest
from sqlalchemy import update

from app import db
from app.models import JobRun, User
from app.services import backup_notices
from app.services.scheduler_ownership import MAX_ATTEMPTS, run_due_job
from tests.test_scheduler_coordination import definition

SCRIPT = Path(__file__).resolve().parents[2] / 'scripts/docker-backup.sh'
STAGING_PREFIX = '.staging.'
OCCURRENCE = '20280101_030000'
DAY_SECONDS = 24 * 60 * 60
MINUTE_SECONDS = 60
TIMEOUT_SECONDS = 30
JOB_NAME = 'system_backup_daily'
POSTGRESQL_URL = 'postgresql://gearcargo:fixture@127.0.0.1:5432/gearcargo'
ARCHIVE_MEMBERS = {'manifest.json', 'database/database.sql.gz', 'media/attachments/receipt.pdf',
                   'media/uploads/vehicles/car.jpg'}
# Records where tempfile would put its files, and stands in for encryption and verification.
CRYPTO_STUB = '''import os, shutil, sys, tempfile
operation = sys.argv[1]
with open(os.environ["GC_TEST_TEMP_RECORD"], "a") as record:
    record.write(operation + " " + tempfile.gettempdir() + "\\n")
if operation == "encrypt":
    shutil.copyfile(sys.argv[sys.argv.index("--input") + 1], sys.argv[sys.argv.index("--output") + 1])
'''


def run_backup(tmp_path, script=SCRIPT, *, fail_upload_copy=False, prepare=None, frequency='manual', **settings):
    """One run of the real script; pg_dump is a stub and every cp call is recorded.

    `prepare` changes the media folders after the fixture files are in place; the run's result is then
    returned as it is, for the test to judge.
    """
    binaries = tmp_path / 'bin'
    binaries.mkdir(exist_ok=True)
    copies = tmp_path / 'copies'
    (binaries / 'pg_dump').write_text('#!/bin/sh\nprintf "SELECT 1;\\n"\n')
    (binaries / 'cp').write_text(
        f'#!/bin/sh\nprintf "%s\\n" "$*" >> {shlex.quote(str(copies))}\n'
        + ('case "$*" in *"/media/uploads/"*) echo "upload copy failed" >&2; exit 1;; esac\n'
           if fail_upload_copy else '')
        + 'exec /bin/cp "$@"\n')
    for stub in binaries.iterdir():
        stub.chmod(0o755)
    attachments, vehicles = tmp_path / 'attachments', tmp_path / 'uploads' / 'vehicles'
    attachments.mkdir(exist_ok=True)
    vehicles.mkdir(parents=True, exist_ok=True)
    (attachments / 'receipt.pdf').write_bytes(b'%PDF-1.4 fixture')
    (vehicles / 'car.jpg').write_bytes(b'photo fixture')
    environment = {name: value for name, value in os.environ.items() if name != 'TMPDIR'}
    environment.update(PATH=f'{binaries}{os.pathsep}{os.environ["PATH"]}', BACKUP_ROOT=str(tmp_path / 'archives'),
                       ATTACHMENTS_DIR=str(attachments), UPLOADS_DIR=str(tmp_path / 'uploads'),
                       **{'KEEP_LAST': '7', **settings})
    if prepare:
        prepare(attachments, tmp_path / 'uploads')
    result = subprocess.run(['sh', str(script), frequency], env=environment, capture_output=True, text=True,
                            timeout=TIMEOUT_SECONDS)
    if prepare:
        return result
    if fail_upload_copy:
        assert result.returncode != 0 and 'upload copy failed' in result.stderr
    else:
        assert result.returncode == 0, result.stderr
    return copies.read_text().splitlines()


def test_the_backup_stages_beside_its_archives_and_cleans_up(tmp_path):
    archives = tmp_path / 'archives'

    copies = run_backup(tmp_path)

    assert copies and all(f'{archives}/{STAGING_PREFIX}' in copy for copy in copies)
    (archive,) = archives.glob('manual/gearcargo_manual_*.tar.gz')
    with tarfile.open(archive) as members:
        assert ARCHIVE_MEMBERS <= set(members.getnames())
    assert not list(archives.glob(STAGING_PREFIX + '*'))


def test_backup_excludes_only_generated_vehicle_thumbnails(tmp_path):
    uploads = tmp_path / 'uploads'
    cache = uploads / 'vehicle-thumbnails'
    (cache / 'staging').mkdir(parents=True)
    (cache / 'ready-128.webp').write_bytes(b'generated')
    (cache / 'staging' / '640.webp').write_bytes(b'partial')
    nested = uploads / 'other folder' / 'vehicle-thumbnails'
    nested.mkdir(parents=True)
    (nested / 'photo.webp').write_bytes(b'original')
    (uploads / '.hidden').write_bytes(b'hidden')
    (uploads / 'link').symlink_to('missing')

    copies = run_backup(tmp_path)

    assert not any(str(cache) in copy for copy in copies)
    (archive,) = (tmp_path / 'archives').glob('manual/gearcargo_manual_*.tar.gz')
    with tarfile.open(archive) as members:
        assert ARCHIVE_MEMBERS <= set(members.getnames())
        assert not any(name.startswith('media/uploads/vehicle-thumbnails') for name in members.getnames())
        assert members.extractfile('media/uploads/other folder/vehicle-thumbnails/photo.webp').read() == b'original'
        assert members.extractfile('media/uploads/.hidden').read() == b'hidden'
        # FIX-105: the restore refuses an archive that holds a link, so the writer leaves it out.
        assert 'media/uploads/link' not in members.getnames()


def test_upload_copy_failure_aborts_archive_and_cleans_up(tmp_path):
    run_backup(tmp_path, fail_upload_copy=True)
    archives = tmp_path / 'archives'
    assert not list(archives.glob(STAGING_PREFIX + '*'))
    assert not list((archives / 'manual').iterdir())


def test_encryption_and_verification_keep_their_temporary_files_in_the_staging_folder(tmp_path):
    archives, record = tmp_path / 'archives', tmp_path / 'temporary-folders'
    (tmp_path / 'scripts').mkdir()
    script = tmp_path / 'scripts' / 'docker-backup.sh'
    script.write_text(SCRIPT.read_text())
    (tmp_path / 'backup_crypto.py').write_text(CRYPTO_STUB)
    (tmp_path / 'key').write_text('fixture passphrase\n')
    settings = dict(BACKUP_PASSPHRASE_FILE=str(tmp_path / 'key'), GC_TEST_TEMP_RECORD=str(record),
                    BACKUP_OCCURRENCE=OCCURRENCE)

    run_backup(tmp_path, script=script, **settings)
    run_backup(tmp_path, script=script, **settings)

    folders = [line.split(' ', 1) for line in record.read_text().splitlines()]
    used = {operation: folder for operation, folder in folders if operation in ('encrypt', 'verify')}
    assert set(used) == {'encrypt', 'verify'}
    assert all(folder.startswith(f'{archives}/{STAGING_PREFIX}') for folder in used.values())
    assert not list(archives.glob(STAGING_PREFIX + '*'))


def test_a_staging_folder_left_by_a_killed_run_goes_after_a_day(tmp_path):
    archives = tmp_path / 'archives'
    killed, running = archives / f'{STAGING_PREFIX}killed', archives / f'{STAGING_PREFIX}running'
    (killed / 'media').mkdir(parents=True)
    running.mkdir()
    over_a_day_ago = time.time() - DAY_SECONDS - MINUTE_SECONDS
    os.utime(killed, (over_a_day_ago, over_a_day_ago))

    run_backup(tmp_path)

    assert not killed.exists() and running.exists()


def test_the_administrators_hear_when_the_last_attempt_of_a_scheduled_backup_fails(app, user, monkeypatch):
    from app.services.system_backup import daily_backup
    administrator = User(username='administrator', email='administrator@example.invalid', is_active=True,
                         is_admin=True)
    administrator.set_password('TestOnlyPassword123!')
    db.session.add(administrator)
    db.session.commit()
    administrator_id = administrator.id
    monkeypatch.setitem(app.config, 'SQLALCHEMY_DATABASE_URI', POSTGRESQL_URL)
    attempts = []

    def failing_backup(command, **options):
        attempts.append(command)
        raise subprocess.CalledProcessError(1, command)

    monkeypatch.setattr('app.services.system_backup.subprocess.run', failing_backup)
    notices = []
    monkeypatch.setattr(backup_notices, '_send', lambda person, notice: notices.append((person.id, notice)))
    jobs = definition(app, daily_backup, name=JOB_NAME)

    for attempt in range(1, MAX_ATTEMPTS + 1):
        assert not run_due_job(app, JOB_NAME, jobs)
        expected = [(administrator_id, backup_notices.SYSTEM_BACKUP_FAILED)] if attempt == MAX_ATTEMPTS else []
        assert notices == expected, attempt
        with db.engine.begin() as connection:
            connection.execute(update(JobRun).values(next_attempt_at=datetime(2000, 1, 1)))

    assert len(attempts) == MAX_ATTEMPTS
    db.session.remove()
    assert db.session.get(JobRun, JOB_NAME).status == 'failed'


# FIX-105: an archive that lacks a media folder used to be published as complete and to rotate
# the last complete archive away.

def _earlier_archive(tmp_path):
    """A complete archive of an earlier night, old enough to be the one rotation removes."""
    run_backup(tmp_path, frequency='daily', BACKUP_OCCURRENCE='20261101_030000')
    (earlier,) = (tmp_path / 'archives' / 'daily').iterdir()
    long_ago = time.time() - 86400
    os.utime(earlier, (long_ago, long_ago))
    return earlier


def _remove(folder):
    for path in sorted(folder.rglob('*'), reverse=True):
        path.rmdir() if path.is_dir() else path.unlink()
    folder.rmdir()


def _staged(archive, tmp_path):
    """The files the application's own reader takes from the archive."""
    from app.routes.backup import _stage_system_archive
    from app.services.system_restore_budget import Budget

    staging = tmp_path / f'staged-{archive.name}'
    staging.mkdir()
    budget = Budget()
    budget.validate_sql = lambda _dump: None
    _, _, attachments, uploads = _stage_system_archive(str(archive), staging, budget)
    return sorted(path.relative_to(staging).as_posix() for folder in (attachments, uploads)
                  for path in folder.rglob('*') if path.is_file())


@pytest.mark.parametrize('lose', [
    lambda attachments, uploads: _remove(attachments),
    lambda attachments, uploads: _remove(uploads),
    lambda attachments, uploads: attachments.chmod(0o000),
], ids=['no attachments folder', 'no uploads folder', 'unreadable attachments folder'])
def test_an_unusable_media_folder_fails_the_backup_and_keeps_the_earlier_archive(tmp_path, lose):
    if os.geteuid() == 0:
        pytest.skip('root can read every folder')
    earlier = _earlier_archive(tmp_path)

    try:
        result = run_backup(tmp_path, frequency='daily', prepare=lose, KEEP_LAST='1',
                            BACKUP_OCCURRENCE='20261102_030000')
    finally:
        (tmp_path / 'attachments').exists() and (tmp_path / 'attachments').chmod(0o700)

    assert result.returncode != 0
    assert 'No archive was written' in result.stderr
    assert sorted((tmp_path / 'archives' / 'daily').iterdir()) == [earlier]
    assert not list((tmp_path / 'archives').glob(STAGING_PREFIX + '*'))


def test_a_link_among_the_uploads_is_left_out_and_the_archive_restores(app, tmp_path):
    earlier = _earlier_archive(tmp_path)

    result = run_backup(tmp_path, frequency='daily', KEEP_LAST='1', BACKUP_OCCURRENCE='20261102_030000',
                        prepare=lambda attachments, uploads: (uploads / 'link').symlink_to('vehicles/car.jpg'))

    assert result.returncode == 0, result.stderr
    assert 'left out, not a file: media/uploads/link' in result.stderr
    (replacement,) = (tmp_path / 'archives' / 'daily').iterdir()
    assert replacement != earlier
    with app.app_context():
        assert _staged(replacement, tmp_path) == ['attachments/receipt.pdf', 'uploads/vehicles/car.jpg']


def test_empty_media_folders_are_a_complete_backup(app, tmp_path):
    """A new installation has both folders and nothing in them."""
    def empty(attachments, uploads):
        (attachments / 'receipt.pdf').unlink()
        (uploads / 'vehicles' / 'car.jpg').unlink()

    result = run_backup(tmp_path, prepare=empty)

    assert result.returncode == 0, result.stderr
    (archive,) = (tmp_path / 'archives' / 'manual').iterdir()
    with app.app_context():
        assert _staged(archive, tmp_path) == []
