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

import pytest

ROOT = Path(__file__).resolve().parents[2]
INSTALL_FILES = ('setup.sh', '.env.example', 'docker-compose.yml')
OWNER_ONLY = 0o600
READABLE_BY_ALL = 0o644
USUAL_UMASK = '022'
DEFAULT_ANSWERS = '\n\n\n'  # port, app URL, reverse proxy on this machine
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
  "compose version") exit 0 ;;
  "compose up") echo started >> "$GC_STARTS_LOG"; exit 0 ;;
  "compose ps") [ -f "$GC_NO_CONTAINER" ] || echo fixture-container; exit 0 ;;
  "compose exec")
    echo ready-check >> "$GC_READY_LOG"
    [ -f "$GC_NOT_READY" ] || exit 0
    left="$(cat "$GC_NOT_READY")"; [ "$left" = never ] && exit 22
    [ "$left" -gt 0 ] || exit 0
    echo $((left - 1)) > "$GC_NOT_READY"; exit 22 ;;
esac
case "$1" in
  pull) exit 0 ;;
  run) [ -f "$GC_GENERATION_FAILS" ] && exit 41; echo generated >> "$GC_GENERATIONS_LOG"; cat "$GC_FAKE_SECRETS" ;;
  inspect) [ -f "$GC_NEVER_HEALTHY" ] && echo starting || echo healthy ;;
esac
'''
GENERATION_FAILS = 'generation-fails'
NOT_READY = 'not-ready'
NO_CONTAINER = 'no-container'
NEVER_HEALTHY = 'never-healthy'
READY_POLLS = 30
RUNNING = '== GearCargo is running'
PUSH_KEY = 'secrets/vapid_private_key'
PASSPHRASE = 'secrets/backup_passphrase'
DATABASE_FILE = 'volumes/pgdata/PG_VERSION'
NAMED_IN_REFUSAL = {DATABASE_FILE: 'volumes/pgdata'}
STAGED_FILES = ('.env.setup', 'secrets/.vapid_private_key.setup', 'secrets/.backup_passphrase.setup')


def run_setup(folder, uid=None, answers=DEFAULT_ANSWERS):
    """Runs setup.sh; with `uid`, `id -u` answers that and `chown` only records its arguments."""
    for name in INSTALL_FILES:
        shutil.copy(ROOT / name, folder / name)
    tools = folder / 'fake-bin'
    tools.mkdir(exist_ok=True)
    fakes = {'docker': FAKE_DOCKER, 'sleep': '#!/bin/sh\nexit 0\n'}
    if uid is not None:
        fakes.update({'id': FAKE_ID.format(uid=uid), 'chown': FAKE_CHOWN})
    for name, script in fakes.items():
        (tools / name).write_text(script)
        (tools / name).chmod(0o755)
    generated = folder / 'fake-secrets'
    generated.write_text(''.join(f'{key}={value}\n' for key, value in GENERATED.items()))
    env = {**os.environ, 'PATH': f'{tools}:{os.environ["PATH"]}', 'GC_FAKE_SECRETS': str(generated),
           'GC_CHOWN_LOG': str(folder / 'chown.log'), 'GC_STARTS_LOG': str(folder / 'starts.log'),
           'GC_GENERATIONS_LOG': str(folder / 'generations.log'),
           'GC_GENERATION_FAILS': str(folder / GENERATION_FAILS), 'GC_NOT_READY': str(folder / NOT_READY),
           'GC_READY_LOG': str(folder / 'ready.log'), 'GC_NO_CONTAINER': str(folder / NO_CONTAINER),
           'GC_NEVER_HEALTHY': str(folder / NEVER_HEALTHY)}
    return subprocess.run(['bash', '-c', f'umask {USUAL_UMASK} && exec bash ./setup.sh'], cwd=folder, env=env,
                          input=answers, capture_output=True, text=True, timeout=60)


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


def _log_lines(folder, name):
    log = folder / name
    return log.read_text().splitlines() if log.exists() else []


def _left_behind(folder, *names):
    for name in names:
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_text(f'from the earlier installation: {name}')


@pytest.mark.parametrize('kept', [(PUSH_KEY,), (PASSPHRASE,), (PUSH_KEY, PASSPHRASE), (DATABASE_FILE,)],
                         ids=['push key', 'backup passphrase', 'both secrets', 'database'])
def test_a_folder_that_lost_its_env_is_refused_and_keeps_what_it_has(tmp_path, kept):
    """FIX-091: with no .env the script took this for a new install and wrote new secrets over both files."""
    _left_behind(tmp_path, *kept)

    result = run_setup(tmp_path)

    assert result.returncode != 0
    assert all(NAMED_IN_REFUSAL.get(name, name) in result.stderr for name in kept)
    assert all((tmp_path / name).read_text() == f'from the earlier installation: {name}' for name in kept)
    assert not (tmp_path / '.env').exists()
    assert _log_lines(tmp_path, 'generations.log') == [] and _log_lines(tmp_path, 'starts.log') == []


def test_a_failed_generation_leaves_nothing_and_the_next_run_installs(tmp_path):
    """FIX-091: the failure used to leave a copy of the template as .env, and the retry started with it."""
    (tmp_path / GENERATION_FAILS).touch()

    failed = run_setup(tmp_path)

    assert failed.returncode != 0
    assert not (tmp_path / '.env').exists()
    assert not any((tmp_path / name).exists() for name in (PUSH_KEY, PASSPHRASE, *STAGED_FILES))
    assert _log_lines(tmp_path, 'starts.log') == []

    (tmp_path / GENERATION_FAILS).unlink()
    retried = run_setup(tmp_path)

    assert retried.returncode == 0, retried.stdout + retried.stderr
    assert f"SECRET_KEY={GENERATED['SECRET_KEY']}" in (tmp_path / '.env').read_text()
    assert (tmp_path / PASSPHRASE).read_text() == GENERATED['BACKUP_PASSPHRASE']
    assert _log_lines(tmp_path, 'starts.log') == ['started']


def test_an_unfilled_template_left_as_env_is_refused(tmp_path):
    """What an interrupted run of an earlier setup.sh left behind."""
    shutil.copy(ROOT / '.env.example', tmp_path / '.env')

    result = run_setup(tmp_path)

    assert result.returncode != 0
    assert (tmp_path / '.env').read_text() == (ROOT / '.env.example').read_text()
    assert _log_lines(tmp_path, 'generations.log') == [] and _log_lines(tmp_path, 'starts.log') == []


def test_a_second_run_generates_nothing_and_keeps_every_file(tmp_path):
    first = run_setup(tmp_path)
    (tmp_path / DATABASE_FILE).parent.mkdir(parents=True, exist_ok=True)
    (tmp_path / DATABASE_FILE).write_text('16')
    kept = {name: (tmp_path / name).read_text() for name in ('.env', PUSH_KEY, PASSPHRASE)}

    second = run_setup(tmp_path)

    assert (first.returncode, second.returncode) == (0, 0), second.stdout + second.stderr
    assert {name: (tmp_path / name).read_text() for name in kept} == kept
    assert _log_lines(tmp_path, 'generations.log') == ['generated']
    assert _log_lines(tmp_path, 'starts.log') == ['started', 'started']
    assert not any((tmp_path / name).exists() for name in STAGED_FILES)


# FIX-092: success is reported only once the app answers /health/ready; otherwise setup.sh fails.
def test_setup_waits_for_readiness_before_reporting_success(tmp_path):
    (tmp_path / NOT_READY).write_text('3')

    result = run_setup(tmp_path)

    assert result.returncode == 0, result.stdout + result.stderr
    assert RUNNING in result.stdout
    assert len((tmp_path / 'ready.log').read_text().splitlines()) == 4


@pytest.mark.parametrize('trouble, said', [
    (NOT_READY, 'not ready to serve requests'),
    (NEVER_HEALTHY, "didn't report healthy in time"),
    (NO_CONTAINER, 'container is not running'),
])
def test_setup_fails_when_the_app_never_gets_ready(tmp_path, trouble, said):
    (tmp_path / trouble).write_text('never')

    result = run_setup(tmp_path)

    assert result.returncode != 0
    assert said in result.stderr and RUNNING not in result.stdout
    if trouble == NOT_READY:
        assert len((tmp_path / 'ready.log').read_text().splitlines()) == READY_POLLS


# FIX-107: the suggested direct URL follows the chosen port; a URL that is typed is kept.
@pytest.mark.parametrize('answers, port, origin', [
    ('\n\n\n', '5000', 'http://localhost:5000'),
    ('5050\n\n\n', '5050', 'http://localhost:5050'),
    ('5050\nhttp://localhost:5050\n\n', '5050', 'http://localhost:5050'),
    ('5050\nhttps://cars.example.test\ny\n', '5050', 'https://cars.example.test'),
])
def test_the_direct_url_follows_the_chosen_port(tmp_path, answers, port, origin):
    result = run_setup(tmp_path, answers=answers)

    assert result.returncode == 0, result.stdout + result.stderr
    settings = dict(line.split('=', 1) for line in (tmp_path / '.env').read_text().splitlines() if '=' in line and not line.startswith('#'))
    assert (settings['APP_PORT'], settings['APP_URL'], settings['CORS_ORIGINS']) == (port, origin, origin)
    assert 'Open: ' in result.stdout and origin in result.stdout
    # The sign-in page at that address gets the proof it needs to sign in.
    from tests.test_documented_sign_in_origins import token_status
    assert token_status(settings, origin) == 200
