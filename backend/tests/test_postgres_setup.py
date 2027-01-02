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
MARKER = 'gearcargo-setup-complete'
CURRENT_RULES = 'local   all   all                 peer\n'
FINISH_FIRST_SETUP = "SELECT format('CREATE ROLE %I', :'app_role')"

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
    *"THEN 'unfinished'"*) [ "$GC_TEST_STATE" = unreachable ] && exit 2; echo "$GC_TEST_STATE" ;;
    *"CREATE DATABASE"*) [ -z "${GC_TEST_CREATION_FAILS:-}" ] || exit 42 ;;
    *"rolname = current_user"*) echo "$GC_TEST_APP_SUPERUSER" ;;
    *"rolname = :'role'"*) case " $GC_TEST_ROLES " in *" $role "*) echo 1 ;; *) echo 0 ;; esac ;;
esac
''',
}


def run_setup(tmp_path, *, rules=None, app_is_superuser='t', roles=APP_ROLE, state='complete', confirmed=False,
              creation_fails=False, expected_exit=0):
    """Run the setup once; `rules` makes it an existing cluster with that pg_hba.conf.

    `state` is what the cluster answers when asked whether the app's role and database exist, and
    `confirmed` gives it the marker of an earlier successful setup. A second run reuses the folders.
    """
    data = tmp_path / 'data'
    data.mkdir(parents=True, exist_ok=True)
    if rules is not None:
        (data / 'PG_VERSION').write_text('16\n')
        (data / 'pg_hba.conf').write_text(rules)
        (data / 'postgresql.conf').touch()
    if confirmed:
        (data / MARKER).touch()
    bindir = tmp_path / 'bin'
    bindir.mkdir(exist_ok=True)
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
                   'GC_TEST_SECRET': SECRET, 'GC_TEST_APP_SUPERUSER': app_is_superuser, 'GC_TEST_ROLES': roles,
                   'GC_TEST_STATE': state, 'GC_TEST_CREATION_FAILS': '1' if creation_fails else ''}
    result = subprocess.run(['bash', str(script)], stdin=subprocess.DEVNULL, capture_output=True, text=True,
                            env=environment, timeout=TIMEOUT_SECONDS)
    assert result.returncode == expected_exit, result.stderr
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


def test_a_confirmed_cluster_starts_without_touching_roles(tmp_path):
    events, _, _ = run_setup(tmp_path, rules=CURRENT_RULES, confirmed=True)

    assert command_lines(events) == []


# FIX-106: a cluster is not a finished setup until the app's role and database are known to exist.
def setup_is_confirmed(tmp_path):
    return (tmp_path / 'data' / MARKER).exists()


def test_new_and_converted_clusters_are_recorded_as_set_up(tmp_path):
    run_setup(tmp_path / 'new')
    run_setup(tmp_path / 'earlier', rules=LEGACY_RULES)

    assert setup_is_confirmed(tmp_path / 'new') and setup_is_confirmed(tmp_path / 'earlier')


def test_a_first_start_that_failed_while_creating_the_database_is_finished_on_the_next_start(tmp_path):
    _, _, failed = run_setup(tmp_path, creation_fails=True, expected_exit=42)
    assert not setup_is_confirmed(tmp_path)

    events, rules, result = run_setup(tmp_path, state='unfinished')

    assert not any(line.startswith('initdb ') for line in command_lines(events))
    assert FINISH_FIRST_SETUP in events and 'CREATE DATABASE :"app_database" OWNER :"app_role";' in events
    assert 'NOSUPERUSER NOCREATEROLE CREATEDB' in events and PASSWORD_IN_ENVIRONMENT in events
    assert not any(SECRET in line for line in command_lines(events))
    assert 'finishing it' in result.stdout and setup_is_confirmed(tmp_path)
    assert [line.split()[-1] for line in command_lines(events) if line.startswith('pg_ctl ')] == ['start', 'stop']


def test_a_bare_cluster_left_by_initdb_alone_gets_its_settings_role_and_database(tmp_path):
    events, _, _ = run_setup(tmp_path, rules=CURRENT_RULES, state='unfinished')

    settings = (tmp_path / 'data' / 'postgresql.conf').read_text()
    assert "listen_addresses = '127.0.0.1'" in settings and "unix_socket_directories = '/tmp'" in settings
    assert FINISH_FIRST_SETUP in events and setup_is_confirmed(tmp_path)


def test_an_existing_complete_cluster_is_confirmed_once_and_left_alone(tmp_path):
    events, _, _ = run_setup(tmp_path, rules=CURRENT_RULES, state='complete')
    assert 'CREATE' not in events and setup_is_confirmed(tmp_path)
    settings = (tmp_path / 'data' / 'postgresql.conf').read_text()

    again, _, _ = run_setup(tmp_path)

    assert command_lines(again) == []
    assert (tmp_path / 'data' / 'postgresql.conf').read_text() == settings


def test_a_cluster_with_other_data_stops_with_instructions_and_changes_nothing(tmp_path):
    events, rules, result = run_setup(tmp_path, rules=CURRENT_RULES, state='ambiguous', expected_exit=1)

    assert 'CREATE' not in events and 'ALTER' not in events
    assert 'Nothing was changed' in result.stderr and 'DEPLOY.md' in result.stderr
    assert not setup_is_confirmed(tmp_path) and rules == CURRENT_RULES
    assert [line.split()[-1] for line in command_lines(events) if line.startswith('pg_ctl ')] == ['start', 'stop']


def test_a_cluster_whose_superuser_cannot_be_reached_continues_as_before(tmp_path):
    events, _, result = run_setup(tmp_path, rules=CURRENT_RULES, state='unreachable')

    assert 'CREATE' not in events and 'continuing as before' in result.stderr
    assert not setup_is_confirmed(tmp_path)
