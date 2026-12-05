"""M-8: the embedded PostgreSQL gives the app an ordinary role, and switches clusters made by earlier images over once.

Runs the real postgres-setup.sh with PostgreSQL's commands replaced by recorders; the end-to-end proof with a real
PostgreSQL 16 is in the audit report (released image with this script mounted).
"""
from pathlib import Path
import os
import shlex
import subprocess

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / 'docker/rootfs/etc/gearcargo/scripts/postgres-setup.sh'
ENV_LINE = '. /etc/gearcargo/env.sh'
SECRET = 'fixture-database-password'
APP_ROLE = 'gearcargo'
HELPER_ROLE = 'gearcargo_role_migration'
LEGACY_RULES = 'local   all   all                 trust\nhost    all   all   127.0.0.1/32  scram-sha-256\n'
SWITCH_OVER = 'RENAME TO :"superuser"'
PASSWORD_IN_ENVIRONMENT = 'password via environment'
TIMEOUT_SECONDS = 20

STUBS = {
    's6-setuidgid': 'shift\nexec "$@"\n',
    'chown': 'exit 0\n',
    'chmod': 'exit 0\n',
    'pg_ctl': 'printf "pg_ctl %s\\n" "$*" >> "$GC_TEST_EVENTS"\n',
    'initdb': '''printf "initdb %s\\n" "$*" >> "$GC_TEST_EVENTS"
for argument in "$@"; do case "$argument" in --pgdata=*) data=${argument#--pgdata=} ;; esac; done
echo 16 > "$data/PG_VERSION"
: > "$data/postgresql.conf"
''',
    'psql': '''input=$(cat)
role=
for argument in "$@"; do case "$argument" in role=*) role=${argument#role=} ;; esac; done
printf "psql %s\\n%s\\n" "$*" "$input" >> "$GC_TEST_EVENTS"
if [ "${GC_APP_PASSWORD:-}" = "$GC_TEST_SECRET" ]; then echo "password via environment" >> "$GC_TEST_EVENTS"; fi
case "$input" in
    *"rolname = current_user"*) echo "$GC_TEST_APP_SUPERUSER" ;;
    *"rolname = :'role'"*) case " $GC_TEST_ROLES " in *" $role "*) echo 1 ;; *) echo 0 ;; esac ;;
esac
''',
}


def run_setup(tmp_path, *, rules=None, app_is_superuser='t', roles=APP_ROLE):
    """Run the setup once; `rules` makes it an existing cluster with that pg_hba.conf."""
    data = tmp_path / 'data'
    data.mkdir()
    if rules is not None:
        (data / 'PG_VERSION').write_text('16\n')
        (data / 'pg_hba.conf').write_text(rules)
    bindir = tmp_path / 'bin'
    bindir.mkdir()
    for name, body in STUBS.items():
        (bindir / name).write_text('#!/bin/sh\n' + body)
        (bindir / name).chmod(0o755)
    envfile = tmp_path / 'env.sh'
    envfile.write_text(f'EMBEDDED_DB=true\nGC_DB_HOST=127.0.0.1\nGC_DB_PORT=5432\nGC_DB_USER={APP_ROLE}\n'
                       f'GC_DB_PASS={SECRET}\nGC_DB_NAME=gearcargo\nPGDATA={shlex.quote(str(data))}\n')
    script = tmp_path / 'postgres-setup.sh'
    script.write_text(SCRIPT.read_text().replace(ENV_LINE, '. ' + shlex.quote(str(envfile))))
    events = tmp_path / 'events'
    events.write_text('')
    environment = {**os.environ, 'PATH': f'{bindir}{os.pathsep}{os.environ["PATH"]}', 'GC_TEST_EVENTS': str(events),
                   'GC_TEST_SECRET': SECRET, 'GC_TEST_APP_SUPERUSER': app_is_superuser, 'GC_TEST_ROLES': roles}
    result = subprocess.run(['bash', str(script)], stdin=subprocess.DEVNULL, capture_output=True, text=True,
                            env=environment, timeout=TIMEOUT_SECONDS)
    assert result.returncode == 0, result.stderr
    return events.read_text(), (data / 'pg_hba.conf').read_text(), result


def command_lines(events):
    return [line for line in events.splitlines() if line.startswith(('initdb ', 'psql ', 'pg_ctl '))]


def test_a_new_cluster_gives_the_app_an_ordinary_role(tmp_path):
    events, rules, _ = run_setup(tmp_path)

    (initdb,) = [line for line in command_lines(events) if line.startswith('initdb ')]
    assert '--username=postgres' in initdb and '--auth-local=peer' in initdb and '--pwfile' not in initdb
    assert 'trust' not in rules and 'local   all   all                 peer' in rules
    assert 'CREATE ROLE :"app_role" LOGIN PASSWORD :\'app_password\' NOSUPERUSER NOCREATEROLE CREATEDB;' in events
    assert 'CREATE DATABASE :"app_database" OWNER :"app_role";' in events
    assert PASSWORD_IN_ENVIRONMENT in events
    assert not any(SECRET in line for line in command_lines(events))


def test_a_cluster_from_an_earlier_image_is_switched_over_once(tmp_path):
    events, rules, _ = run_setup(tmp_path, rules=LEGACY_RULES)

    assert f'CREATE ROLE :"helper" SUPERUSER LOGIN;' in events
    switch_over = events[events.index('BEGIN;'):events.index('COMMIT;')]
    assert 'ALTER ROLE :"app_role" RENAME TO :"superuser";' in switch_over
    assert 'ALTER ROLE :"superuser" PASSWORD NULL;' in switch_over
    assert 'NOSUPERUSER NOCREATEROLE CREATEDB' in switch_over
    assert 'ALTER DATABASE :"app_database" OWNER TO :"app_role";' in switch_over
    assert 'ALTER %s %I.%I OWNER TO %I' in switch_over
    assert f'psql -U {HELPER_ROLE} -d gearcargo' in events and PASSWORD_IN_ENVIRONMENT in events
    assert not any(SECRET in line for line in command_lines(events))
    assert 'trust' not in rules and 'peer' in rules


def test_a_switch_over_interrupted_after_its_commit_only_finishes(tmp_path):
    events, rules, _ = run_setup(tmp_path, rules=LEGACY_RULES, app_is_superuser='f',
                                 roles=f'{APP_ROLE} postgres {HELPER_ROLE}')

    assert SWITCH_OVER not in events
    assert 'DROP ROLE :"helper";' in events
    assert 'trust' not in rules


def test_an_existing_postgres_role_keeps_the_app_superuser_but_ends_password_free_socket_logins(tmp_path):
    events, rules, result = run_setup(tmp_path, rules=LEGACY_RULES, roles=f'{APP_ROLE} postgres')

    assert SWITCH_OVER not in events
    assert 'keeps superuser rights' in result.stderr
    assert 'trust' not in rules


def test_a_switched_cluster_starts_without_touching_roles(tmp_path):
    events, _, _ = run_setup(tmp_path, rules='local   all   all                 peer\n')

    assert command_lines(events) == []
