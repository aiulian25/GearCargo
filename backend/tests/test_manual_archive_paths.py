"""FIX-110: a manual system archive uses the folders the application and its scheduled archives use."""
import os
import shlex
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
PREPARE = ROOT / 'docker/rootfs/etc/gearcargo/scripts/cron-run.sh'
SCHEDULED = (ROOT / 'backend/app/services/system_backup.py').read_text()
DEFAULT_BACKUPS, DEFAULT_ATTACHMENTS = '/app/volumes/backups', '/app/volumes/attachments'


def prepared_environment(tmp_path, **settings):
    """Run the preparation step and return the environment it leaves for the manual archive command."""
    run_folder = tmp_path / 'run'
    bindir = tmp_path / 'bin'
    bindir.mkdir()
    (bindir / 'chown').write_text('#!/bin/sh\nexit 0\n')
    (bindir / 'chown').chmod(0o755)
    envfile = tmp_path / 'env.sh'
    envfile.write_text('GC_DB_PASS=fixture\nGC_DB_PORT=5432\nGC_DB_HOST=127.0.0.1\nGC_DB_USER=gearcargo\nGC_DB_NAME=gearcargo\n')
    script = tmp_path / 'cron-run.sh'
    script.write_text(PREPARE.read_text().replace('. /etc/gearcargo/env.sh', '. ' + shlex.quote(str(envfile)))
                      .replace('/run/gearcargo', str(run_folder)))
    environment = {'PATH': f'{bindir}{os.pathsep}{os.environ["PATH"]}', **settings}
    subprocess.run(['bash', str(script), '--prepare-only'], check=True, env=environment, timeout=20)
    shown = subprocess.run(['sh', '-c', f'. {shlex.quote(str(run_folder / "backup.env"))}; '
                            'printf "%s\\n" "$BACKUP_ROOT" "$ATTACHMENTS_DIR" "$UPLOADS_DIR" "$RESTORE_STATE_FOLDER"'],
                           check=True, capture_output=True, text=True, timeout=20)
    return dict(zip(('BACKUP_ROOT', 'ATTACHMENTS_DIR', 'UPLOADS_DIR', 'RESTORE_STATE_FOLDER'), shown.stdout.splitlines()))


def test_the_default_layout_is_unchanged(tmp_path):
    assert prepared_environment(tmp_path) == {
        'BACKUP_ROOT': f'{DEFAULT_BACKUPS}/system', 'ATTACHMENTS_DIR': DEFAULT_ATTACHMENTS,
        'UPLOADS_DIR': '/app/uploads', 'RESTORE_STATE_FOLDER': f'{DEFAULT_BACKUPS}/.restore'}


def test_custom_folders_are_used_for_the_archive_the_attachments_and_the_restore_marker(tmp_path):
    prepared = prepared_environment(tmp_path, BACKUP_FOLDER='/app/volumes/backups/custom archives',
                                    UPLOAD_FOLDER="/app/volumes/custom-media's")

    assert prepared == {
        'BACKUP_ROOT': '/app/volumes/backups/custom archives/system', 'ATTACHMENTS_DIR': "/app/volumes/custom-media's",
        'UPLOADS_DIR': '/app/uploads', 'RESTORE_STATE_FOLDER': '/app/volumes/backups/custom archives/.restore'}


def test_an_explicit_restore_state_folder_still_wins(tmp_path):
    prepared = prepared_environment(tmp_path, BACKUP_FOLDER='/custom/backups', RESTORE_STATE_FOLDER='/state')

    assert (prepared['RESTORE_STATE_FOLDER'], prepared['BACKUP_ROOT']) == ('/state', '/custom/backups/system')


def test_the_scheduled_archive_derives_the_same_two_folders_from_the_same_settings():
    assert "'BACKUP_ROOT': str(Path(app.config['BACKUP_FOLDER']) / 'system')" in SCHEDULED
    assert "'ATTACHMENTS_DIR': app.config['UPLOAD_FOLDER']" in SCHEDULED
