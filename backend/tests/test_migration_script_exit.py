"""Exercise the real migration shell flow without touching a database/service."""
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tarfile

import pytest
from alembic.script import ScriptDirectory


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / 'docker/rootfs/etc/gearcargo/scripts/migrate.sh'
CRYPTO = ROOT / 'backend' / 'backup_crypto.py'


def run_migration(tmp_path, *, upgrade=0, recovery=0, schema=False,
                  schema_failure='', readiness_failures=0, env_failure=False,
                  missing_cwd=False, pending='', pending_failure=False, dump_failure=False,
                  dump_switched_off=False, passphrase_file=None):
    bindir = tmp_path / 'bin'; bindir.mkdir()
    envfile = tmp_path / 'env.sh'
    envfile.write_text('return 17\n' if env_failure else
                      'GC_DB_HOST=disposable\nGC_DB_PORT=5432\nDATABASE_URL=disposable\n')
    events = tmp_path / 'events'
    events.write_text('')
    # The real heredoc is executed for schema sync, with only the app/SQL
    # boundary replaced. This catches swallowed individual ALTER failures too.
    stub = tmp_path / 'python3_stub.py'
    stub.write_text(r'''
import contextlib, os, sys, types
from pathlib import Path
if sys.argv[1:2] and sys.argv[1].endswith('backup_crypto.py'):
    # The real encryption tool, so the test can decrypt what migrate.sh stored.
    with open(os.environ['GC_TEST_EVENTS'], 'a') as stream: stream.write('encrypt\n')
    os.execv(sys.executable, [sys.executable, os.environ['GC_TEST_CRYPTO'], *sys.argv[2:]])
source = sys.stdin.read()
events = Path(os.environ['GC_TEST_EVENTS'])
def record(value):
    with events.open('a') as stream: stream.write(value + '\n')
if 'gearcargo-pre-migration-check' in source:
    print(os.environ['GC_TEST_PENDING'])
    sys.exit(1 if os.environ['GC_TEST_PENDING_FAILURE'] else 0)
if not os.environ.get('GC_TEST_AS_APP'):
    record('readiness')
    count = events.read_text().splitlines().count('readiness')
    sys.exit(1 if count <= int(os.environ['GC_TEST_READINESS_FAILURES']) else 0)
record('schema')
failure = os.environ['GC_TEST_SCHEMA_FAILURE']
def fail(stage):
    if failure == stage: raise RuntimeError('synthetic ' + stage + ' failure')
def execute(sql):
    record('alter'); fail('alter')
def commit():
    record('commit'); fail('commit')
def rollback(): record('rollback')
column = types.SimpleNamespace(name='added_column', nullable=True,
    type=types.SimpleNamespace(compile=lambda _: 'INTEGER'))
class Columns(dict):
    def __iter__(self): return iter(self.values())
table = types.SimpleNamespace(name='fixture_table', columns=Columns(added_column=column))
db = types.SimpleNamespace(create_all=lambda: fail('create_all'),
    engine=types.SimpleNamespace(dialect=None), metadata=types.SimpleNamespace(tables={'fixture_table': table}),
    session=types.SimpleNamespace(execute=execute, commit=commit, rollback=rollback))
app = types.ModuleType('app')
app.create_app = lambda: types.SimpleNamespace(app_context=contextlib.nullcontext)
app.db = db
sqlalchemy = types.ModuleType('sqlalchemy')
def inspect(_):
    fail('inspect')
    return types.SimpleNamespace(get_table_names=lambda: ['fixture_table'], get_columns=lambda _: [])
sqlalchemy.inspect = inspect
sqlalchemy.text = lambda sql: sql
sys.modules.update(app=app, sqlalchemy=sqlalchemy)
exec(compile(source, '<schema-sync-heredoc>', 'exec'))
''')
    # A shell wrapper, not a #! line: the interpreter's path may contain a space (audit L-18).
    (bindir / 'python3').write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(str(stub))} "$@"\n')
    (bindir / 'flask').write_text('''#!/bin/sh
case "$*" in
 recover-restores) echo recovery >> "$GC_TEST_EVENTS"; exit "$GC_TEST_RECOVERY" ;;
 'db upgrade') echo upgrade >> "$GC_TEST_EVENTS"; exit "$GC_TEST_UPGRADE" ;;
 *) exit 99 ;;
esac
''')
    (bindir / 's6-setuidgid').write_text('#!/bin/sh\nshift\nGC_TEST_AS_APP=1 exec "$@"\n')
    (bindir / 'pg_dump').write_text('''#!/bin/sh
echo dump >> "$GC_TEST_EVENTS"
[ -z "$GC_TEST_DUMP_FAILURE" ] || exit 1
for argument in "$@"; do case "$argument" in --file=*) printf 'dump' > "${argument#--file=}" ;; esac; done
''')
    (bindir / 'sleep').write_text('#!/bin/sh\nexit 0\n')
    for path in bindir.iterdir(): path.chmod(0o755)
    script = tmp_path / 'migrate.sh'
    cwd = tmp_path / 'missing' if missing_cwd else tmp_path
    script.write_text(SCRIPT.read_text().replace('. /etc/gearcargo/env.sh', '. '+shlex.quote(str(envfile)))
                      .replace('cd /app', 'cd '+shlex.quote(str(cwd))))
    result = subprocess.run(['bash', str(script)], capture_output=True, text=True, timeout=20,
        env={**os.environ, 'PATH': str(bindir)+':'+os.environ['PATH'],
             'DB_SCHEMA_SYNC': 'true' if schema else 'false',
             'GC_TEST_EVENTS': str(events), 'GC_TEST_RECOVERY': str(recovery),
             'GC_TEST_UPGRADE': str(upgrade), 'GC_TEST_SCHEMA_FAILURE': schema_failure,
             'GC_TEST_READINESS_FAILURES': str(readiness_failures), 'GC_TEST_AS_APP': '',
             'GC_TEST_PENDING': pending, 'GC_TEST_PENDING_FAILURE': '1' if pending_failure else '',
             'GC_TEST_DUMP_FAILURE': '1' if dump_failure else '', 'BACKUP_FOLDER': str(tmp_path / 'backups'),
             'PRE_MIGRATION_DUMP': 'false' if dump_switched_off else '',
             'BACKUP_PASSPHRASE_FILE': str(passphrase_file or ''), 'GC_TEST_CRYPTO': str(CRYPTO)})
    return result, events.read_text().splitlines()


def test_successful_upgrade_completes_without_schema_sync(tmp_path):
    result, events = run_migration(tmp_path)
    assert result.returncode == 0, result.stderr
    assert events == ['readiness', 'recovery', 'upgrade']
    assert 'Database setup complete.' in result.stdout


@pytest.mark.parametrize('schema', [False, True])
def test_failed_upgrade_blocks_completion_and_schema_sync(tmp_path, schema):
    result, events = run_migration(tmp_path, upgrade=42, schema=schema)
    assert result.returncode != 0
    assert events == ['readiness', 'recovery', 'upgrade']
    assert 'migration failed' in result.stderr.lower()
    assert 'Database setup complete.' not in result.stdout


def test_readiness_retries_are_expected_not_fatal(tmp_path):
    result, events = run_migration(tmp_path, readiness_failures=2)
    assert result.returncode == 0, result.stderr
    assert events == ['readiness'] * 3 + ['recovery', 'upgrade']


def test_readiness_timeout_never_attempts_recovery_or_upgrade(tmp_path):
    result, events = run_migration(tmp_path, readiness_failures=60)
    assert result.returncode != 0
    assert events == ['readiness'] * 60
    assert 'database never became ready' in result.stderr
    assert 'Database setup complete.' not in result.stdout


def test_restore_recovery_failure_still_blocks_upgrade(tmp_path):
    result, events = run_migration(tmp_path, recovery=17, schema=True)
    assert result.returncode != 0
    assert events == ['readiness', 'recovery']
    assert 'refusing schema changes' in result.stderr
    assert 'Database setup complete.' not in result.stdout


def test_optional_schema_sync_success_completes(tmp_path):
    result, events = run_migration(tmp_path, schema=True)
    assert result.returncode == 0, result.stderr
    assert events == ['readiness', 'recovery', 'upgrade', 'schema', 'alter', 'commit']
    assert 'Schema verification complete.' in result.stdout
    assert 'Database setup complete.' in result.stdout


@pytest.mark.parametrize('failure', ['create_all', 'inspect', 'alter', 'commit'])
def test_optional_schema_sync_failure_blocks_completion(tmp_path, failure):
    result, events = run_migration(tmp_path, schema=True, schema_failure=failure)
    assert result.returncode != 0
    assert events[:4] == ['readiness', 'recovery', 'upgrade', 'schema']
    if failure in ('alter', 'commit'):
        assert events[-1] == 'rollback'
    assert 'schema synchronization failed' in result.stderr.lower()
    assert 'Schema verification complete.' not in result.stdout
    assert 'Database setup complete.' not in result.stdout


@pytest.mark.parametrize('setup_failure', ['env_failure', 'missing_cwd'])
def test_required_environment_or_app_directory_failure_stops_early(tmp_path, setup_failure):
    result, events = run_migration(tmp_path, **{setup_failure: True})
    assert result.returncode != 0
    assert events == []
    assert 'Database setup complete.' not in result.stdout


def test_s6_dependents_require_migration_success():
    tree = ROOT / 'docker/rootfs/etc/s6-overlay/s6-rc.d'
    assert (tree / 'migrate/type').read_text().strip() == 'oneshot'
    assert '/etc/gearcargo/scripts/migrate.sh' in (tree / 'migrate/up').read_text()
    for service in ('gunicorn', 'cron', 'scheduler', 'ocr-1', 'ocr-2'):
        assert (tree / service / 'dependencies.d/migrate').is_file()
    assert 'S6_BEHAVIOUR_IF_STAGE2_FAILS=2' in (ROOT / 'Dockerfile').read_text()


# Audit L-16: a dump before pending migrations, the newest three kept, and no migration without it.
PENDING_REVISION = 'gc028_backup_protection'
KEPT_DUMPS = 3


def dumps(tmp_path):
    return sorted(path.name for path in (tmp_path / 'backups' / 'pre-migration').glob('*'))


def test_pending_migrations_are_dumped_first(tmp_path):
    result, events = run_migration(tmp_path, pending=PENDING_REVISION)

    assert result.returncode == 0, result.stderr
    assert events == ['readiness', 'recovery', 'dump', 'upgrade']
    (dump,) = dumps(tmp_path)
    assert dump.startswith('pre-migration-') and dump.endswith(f'-{PENDING_REVISION}.dump')
    assert (tmp_path / 'backups' / 'pre-migration' / dump).stat().st_mode & 0o777 == 0o600


def test_a_failed_dump_stops_before_any_schema_change(tmp_path):
    result, events = run_migration(tmp_path, pending=PENDING_REVISION, dump_failure=True)

    assert result.returncode != 0
    assert events == ['readiness', 'recovery', 'dump']
    assert 'pre-migration dump failed' in result.stderr
    assert dumps(tmp_path) == []


def test_an_unknown_migration_state_stops_before_any_schema_change(tmp_path):
    result, events = run_migration(tmp_path, pending_failure=True)

    assert result.returncode != 0
    assert events == ['readiness', 'recovery']


def test_only_the_newest_dumps_are_kept(tmp_path):
    folder = tmp_path / 'backups' / 'pre-migration'
    folder.mkdir(parents=True)
    for month in range(1, KEPT_DUMPS + 2):
        (folder / f'pre-migration-2026{month:02d}01T000000Z-older.dump').write_text('old')

    result, _ = run_migration(tmp_path, pending=PENDING_REVISION)

    assert result.returncode == 0, result.stderr
    kept = dumps(tmp_path)
    assert len(kept) == KEPT_DUMPS and kept[-1].endswith(f'-{PENDING_REVISION}.dump')
    assert 'pre-migration-20260101T000000Z-older.dump' not in kept


def test_nothing_pending_writes_no_dump(tmp_path):
    result, events = run_migration(tmp_path)

    assert result.returncode == 0, result.stderr
    assert 'dump' not in events and not (tmp_path / 'backups' / 'pre-migration').exists()


def test_the_dump_can_be_switched_off(tmp_path):
    result, events = run_migration(tmp_path, pending=PENDING_REVISION, dump_switched_off=True)

    assert result.returncode == 0, result.stderr
    assert events == ['readiness', 'recovery', 'upgrade']
    assert 'PRE_MIGRATION_DUMP=false' in result.stdout


# With system-backup encryption on, the dump is kept only encrypted.
PASSPHRASE = 'pre-migration test passphrase'
ENCRYPTED_SUFFIX = '.dump.tar.gz.gcb'


def passphrase_file(tmp_path):
    path = tmp_path / 'backup_passphrase'
    path.write_text(PASSPHRASE)
    path.chmod(0o600)
    return path


def test_with_encryption_on_the_dump_is_kept_only_encrypted(tmp_path):
    key = passphrase_file(tmp_path)

    result, events = run_migration(tmp_path, pending=PENDING_REVISION, passphrase_file=key)

    assert result.returncode == 0, result.stderr
    assert events == ['readiness', 'recovery', 'dump', 'encrypt', 'upgrade']
    (stored,) = dumps(tmp_path)
    assert stored.endswith(f'-{PENDING_REVISION}{ENCRYPTED_SUFFIX}')
    archive = tmp_path / 'backups' / 'pre-migration' / stored
    assert archive.stat().st_mode & 0o777 == 0o600
    # The documented restore: decrypt, unpack, and the dump pg_dump wrote is back under its own name.
    unpacked = tmp_path / 'restore.tar.gz'
    decrypted = subprocess.run([sys.executable, str(CRYPTO), 'decrypt', '--passphrase-file', str(key),
                                '--input', str(archive), '--output', str(unpacked)],
                               capture_output=True, text=True, timeout=60)
    assert decrypted.returncode == 0, decrypted.stderr
    with tarfile.open(unpacked) as bundle:
        (member,) = bundle.getmembers()
        assert member.name == stored.removesuffix('.tar.gz.gcb')
        assert bundle.extractfile(member).read() == b'dump'


def test_a_failed_encryption_stops_before_any_schema_change(tmp_path):
    result, events = run_migration(tmp_path, pending=PENDING_REVISION, passphrase_file=tmp_path / 'missing')

    assert result.returncode != 0
    assert events == ['readiness', 'recovery', 'dump', 'encrypt']
    assert 'encrypting the pre-migration dump failed' in result.stderr
    assert dumps(tmp_path) == []  # no plaintext left behind


def test_plain_and_encrypted_dumps_share_the_newest_three(tmp_path):
    folder = tmp_path / 'backups' / 'pre-migration'
    folder.mkdir(parents=True)
    for month, suffix in ((1, '.dump'), (2, ENCRYPTED_SUFFIX), (3, '.dump'), (4, ENCRYPTED_SUFFIX)):
        (folder / f'pre-migration-2026{month:02d}01T000000Z-older{suffix}').write_text('old')

    result, _ = run_migration(tmp_path, pending=PENDING_REVISION, passphrase_file=passphrase_file(tmp_path))

    assert result.returncode == 0, result.stderr
    assert dumps(tmp_path)[:2] == ['pre-migration-20260301T000000Z-older.dump',
                                   f'pre-migration-20260401T000000Z-older{ENCRYPTED_SUFFIX}']
    assert len(dumps(tmp_path)) == KEPT_DUMPS and dumps(tmp_path)[-1].endswith(ENCRYPTED_SUFFIX)


# The real pending check from migrate.sh, run on this repository's migrations with a stand-in database.
MIGRATIONS = ROOT / 'backend' / 'migrations'
CHECK_MARKER = '# gearcargo-pre-migration-check'
STAND_IN_PSYCOPG2 = '''
import os

class Cursor:
    def __enter__(self): return self
    def __exit__(self, *exc): return False
    def execute(self, sql): pass
    def fetchone(self): return (bool(os.environ['GC_TEST_SCHEMA']),)
    def fetchall(self): return [(revision,) for revision in os.environ['GC_TEST_REVISIONS'].split(',') if revision]

class Connection:
    def __enter__(self): return self
    def __exit__(self, *exc): return False
    def cursor(self): return Cursor()

def connect(url): return Connection()
'''


def pending_check(tmp_path, *, schema=True, revisions=()):
    source = SCRIPT.read_text()
    start = source.index(CHECK_MARKER)
    stand_in = tmp_path / 'stand-in'; stand_in.mkdir(exist_ok=True)
    (stand_in / 'psycopg2.py').write_text(STAND_IN_PSYCOPG2)
    result = subprocess.run([sys.executable, '-'], input=source[start:source.index('\nPY\n', start)],
        cwd=MIGRATIONS.parent, capture_output=True, text=True, timeout=60,
        env={**os.environ, 'PYTHONPATH': str(stand_in), 'DATABASE_URL': 'disposable',
             'GC_TEST_SCHEMA': '1' if schema else '', 'GC_TEST_REVISIONS': ','.join(revisions)})
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


def migration_history():
    directory = ScriptDirectory(str(MIGRATIONS))
    head = directory.get_current_head()
    older = next(script.revision for script in directory.walk_revisions() if script.revision != head)
    return head, older


def test_the_check_names_the_revision_of_a_database_this_image_updates(tmp_path):
    _, older = migration_history()
    assert pending_check(tmp_path, revisions=[older]) == older


def test_the_check_names_nothing_for_a_new_or_current_database(tmp_path):
    head, _ = migration_history()
    assert pending_check(tmp_path, schema=False) == ''
    assert pending_check(tmp_path, revisions=[head]) == ''


def test_a_database_from_a_newer_release_is_not_dumped(tmp_path):
    assert pending_check(tmp_path, revisions=['a_newer_release']) == ''
