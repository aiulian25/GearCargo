"""setup.sh writes its secrets into files only their owner can read (audit L-11).

Before, `cp .env.example .env` gave .env the mode of the umask, usually 0644, so every local user could
read the signing keys, the encryption key and the database and Redis passwords written into it.
Runs the real setup.sh in a scratch folder with a stand-in for docker.
"""
import os
from pathlib import Path
import posixpath
import shutil
import stat
import subprocess

ROOT = Path(__file__).resolve().parents[2]
INSTALL_FILES = ('setup.sh', '.env.example', 'docker-compose.yml')
OWNER_ONLY = 0o600
READABLE_BY_ALL = 0o644
USUAL_UMASK = '022'
DEFAULT_ANSWERS = '\n\n\n'  # app URL, port, reverse proxy on this machine
TIGHTEN_HINT = 'chmod 600 .env'
BACKUP_PASSPHRASE_SECRET = '/run/secrets/backup_passphrase'
KEEP_A_COPY = 'Keep a copy of it somewhere else'
COMPOSE_FILES = ('docker-compose.yml', 'docker-compose.dev.yml')
COMPOSE_SECRET_FILE = 'file: ./secrets/'
APP_UID = 1000
ROOT_UID = 0
OTHER_UID = 1001
CHOWN_HINT = f'sudo chown -R {APP_UID}:{APP_UID} secrets'
FAKE_ID = '''#!/bin/sh
[ "$1" = "-u" ] && {{ echo {uid}; exit 0; }}
exec /usr/bin/id "$@"
'''
FAKE_CHOWN = '''#!/bin/sh
echo "$@" >> "$GC_CHOWN_LOG"
'''
GENERATED = {
    'SECRET_KEY': 'fixture-secret-key', 'JWT_SECRET_KEY': 'fixture-jwt-key', 'WTF_CSRF_SECRET_KEY': 'fixture-csrf-key',
    'ENCRYPTION_KEY': 'fixture-fernet-key=', 'DB_PASSWORD': 'fixture-db-password',
    'REDIS_PASSWORD': 'fixture-redis-password', 'BACKUP_PASSPHRASE': 'fixture-backup-passphrase',
    'VAPID_PRIVATE_KEY': 'fixture-vapid-private',
    'VAPID_PUBLIC_KEY': 'fixture-vapid-public',
}
FAKE_DOCKER = '''#!/bin/sh
case "$1 $2" in
  "compose version"|"compose up") exit 0 ;;
  "compose ps") echo fixture-container; exit 0 ;;
esac
case "$1" in
  pull) exit 0 ;;
  run) cat "$GC_FAKE_SECRETS" ;;
  inspect) echo healthy ;;
esac
'''


def run_setup(folder, uid=None):
    """Runs setup.sh; with `uid`, `id -u` answers that and `chown` only records its arguments."""
    for name in INSTALL_FILES:
        shutil.copy(ROOT / name, folder / name)
    tools = folder / 'fake-bin'
    tools.mkdir()
    fakes = {'docker': FAKE_DOCKER}
    if uid is not None:
        fakes.update({'id': FAKE_ID.format(uid=uid), 'chown': FAKE_CHOWN})
    for name, script in fakes.items():
        (tools / name).write_text(script)
        (tools / name).chmod(0o755)
    generated = folder / 'fake-secrets'
    generated.write_text(''.join(f'{key}={value}\n' for key, value in GENERATED.items()))
    env = {**os.environ, 'PATH': f'{tools}:{os.environ["PATH"]}', 'GC_FAKE_SECRETS': str(generated),
           'GC_CHOWN_LOG': str(folder / 'chown.log')}
    return subprocess.run(['bash', '-c', f'umask {USUAL_UMASK} && exec bash ./setup.sh'], cwd=folder, env=env,
                          input=DEFAULT_ANSWERS, capture_output=True, text=True, timeout=60)


def mode(path):
    return stat.S_IMODE(path.stat().st_mode)


def existing_env(folder, permissions):
    """An earlier install's .env: the template with its secrets filled in."""
    env_file = folder / '.env'
    env_file.write_text((ROOT / '.env.example').read_text().replace('SECRET_KEY=\n', 'SECRET_KEY=already-set\n'))
    env_file.chmod(permissions)
    return env_file, env_file.read_text()


def test_a_new_install_keeps_its_secrets_to_the_owner(tmp_path):
    result = run_setup(tmp_path)

    assert result.returncode == 0, result.stdout + result.stderr
    env_file = tmp_path / '.env'
    assert f"SECRET_KEY={GENERATED['SECRET_KEY']}" in env_file.read_text()
    assert mode(env_file) == OWNER_ONLY
    assert mode(tmp_path / 'secrets' / 'vapid_private_key') == OWNER_ONLY


def test_an_existing_env_readable_by_others_is_reported_not_changed(tmp_path):
    # Its owner may run docker compose as another user, so setup.sh only says what to do.
    env_file, content = existing_env(tmp_path, READABLE_BY_ALL)

    result = run_setup(tmp_path)

    assert result.returncode == 0, result.stdout + result.stderr
    assert TIGHTEN_HINT in result.stdout
    assert env_file.read_text() == content and mode(env_file) == READABLE_BY_ALL
    assert not (tmp_path / 'secrets' / 'backup_passphrase').exists()  # an existing install keeps its setting


def test_an_existing_private_env_gets_no_warning(tmp_path):
    existing_env(tmp_path, OWNER_ONLY)

    result = run_setup(tmp_path)

    assert result.returncode == 0, result.stdout + result.stderr
    assert TIGHTEN_HINT not in result.stdout


def test_a_new_install_encrypts_its_system_backups(tmp_path):
    # Audit L-16: the passphrase is generated with the other secrets and the backups use it.
    result = run_setup(tmp_path)

    assert result.returncode == 0, result.stdout + result.stderr
    passphrase = tmp_path / 'secrets' / 'backup_passphrase'
    assert passphrase.read_text() == GENERATED['BACKUP_PASSPHRASE'] and mode(passphrase) == OWNER_ONLY
    assert f'BACKUP_PASSPHRASE_FILE={BACKUP_PASSPHRASE_SECRET}' in (tmp_path / '.env').read_text()
    assert KEEP_A_COPY in result.stdout


def test_run_as_root_a_new_install_hands_secrets_to_the_app_user(tmp_path):
    # With sudo the files would belong to root, mode 600, and the app could read neither.
    result = run_setup(tmp_path, uid=ROOT_UID)

    assert result.returncode == 0, result.stdout + result.stderr
    assert (tmp_path / 'chown.log').read_text() == f'-R {APP_UID}:{APP_UID} secrets\n'
    assert CHOWN_HINT not in result.stdout


def test_another_user_is_told_to_hand_secrets_over(tmp_path):
    result = run_setup(tmp_path, uid=OTHER_UID)

    assert result.returncode == 0, result.stdout + result.stderr
    assert not (tmp_path / 'chown.log').exists()
    assert CHOWN_HINT in result.stdout


def test_the_compose_files_start_without_the_secret_files():
    # Compose refuses to start when a secret's file is missing, and an install can lack secrets/vapid_private_key or
    # secrets/backup_passphrase (made before audit L-16). A read-only mount of the folder, at /run/secrets where the
    # app reads both, needs neither.
    secrets_mount = f'- ./secrets:{posixpath.dirname(BACKUP_PASSPHRASE_SECRET)}:ro'
    for name in COMPOSE_FILES:
        lines = [line.strip() for line in (ROOT / name).read_text().splitlines()]
        assert secrets_mount in lines, name
        assert not [line for line in lines if line.startswith(COMPOSE_SECRET_FILE)], name
