#!/command/with-contenv bash
# Oneshot: prepare the embedded PostgreSQL 16 cluster on every boot.
#
# Skipped entirely when an external DATABASE_URL is configured (EMBEDDED_DB=false).
#
# The app connects with an ordinary role (audit M-8), parsed from DATABASE_URL in
# env.sh: it owns its database and may create databases (system restore checks an
# upload in a temporary one), but it is not a superuser. The superuser is postgres:
# it has no password, so it is reachable only through the local socket, as the
# container's postgres account (peer). Loopback TCP requires the password. A fresh
# cluster is created empty; the app schema is applied by the separate `migrate`
# service (flask db upgrade). A cluster made by an earlier image, where the app's
# role was the superuser, is switched over once (take_superuser_from_app).
set -eu
. /etc/gearcargo/env.sh

if [ "$EMBEDDED_DB" != "true" ]; then
    echo "[postgres-setup] External database configured ($GC_DB_HOST) — skipping embedded initdb."
    exit 0
fi

SUPERUSER=postgres
MIGRATION_ROLE=gearcargo_role_migration
# Written once the app's role and database are known to exist. A cluster without it is checked
# on the next start: initdb alone leaves a valid-looking cluster with neither (FIX-106).
SETUP_COMPLETE_MARKER="$PGDATA/gearcargo-setup-complete"
SERVER_SETTINGS_HEADING='# --- GearCargo single-image overrides ---'
export PGHOST=/tmp PGPORT="$GC_DB_PORT"

sql() {  # sql ROLE DATABASE [psql options] < statements
    local role=$1 database=$2
    shift 2
    s6-setuidgid postgres psql -U "$role" -d "$database" -v ON_ERROR_STOP=1 -qtA "$@"
}

start_on_socket() {
    s6-setuidgid postgres pg_ctl -D "$PGDATA" -w \
        -o "-c listen_addresses='' -c unix_socket_directories='/tmp' -c port=${GC_DB_PORT}" start
}

stop_server() {
    s6-setuidgid postgres pg_ctl -D "$PGDATA" -m fast -w stop
}

write_access_rules() {
    cat > "$PGDATA/pg_hba.conf" <<HBA
# GearCargo single-image — loopback-only access. The app role signs in with its
# password; the superuser only through the socket, as the container's postgres account.
local   all   all                 peer
host    all   all   127.0.0.1/32  scram-sha-256
host    all   all   ::1/128       scram-sha-256
HBA
    chown postgres:postgres "$PGDATA/pg_hba.conf"
}

refuse_superuser_name() {
    if [ "$GC_DB_USER" = "$SUPERUSER" ]; then
        echo "[postgres-setup] ERROR: DATABASE_URL uses the role name '$SUPERUSER', which belongs to the database superuser. Choose another user name." >&2
        exit 1
    fi
}

write_server_settings() {
    grep -qF -- "$SERVER_SETTINGS_HEADING" "$PGDATA/postgresql.conf" && return 0
    # Loopback-only, sane defaults (tunable via env at build/run time).
    cat >> "$PGDATA/postgresql.conf" <<CONF

$SERVER_SETTINGS_HEADING
listen_addresses = '127.0.0.1'
port = ${GC_DB_PORT}
unix_socket_directories = '/tmp'
shared_buffers = '${PG_SHARED_BUFFERS:-128MB}'
max_connections = ${PG_MAX_CONNECTIONS:-100}
CONF
    chown postgres:postgres "$PGDATA/postgresql.conf"
}

mark_setup_complete() {
    : > "$SETUP_COMPLETE_MARKER"
    chown postgres:postgres "$SETUP_COMPLETE_MARKER"
}

init_cluster() {
    refuse_superuser_name
    echo "[postgres-setup] Initialising new PostgreSQL 16 cluster at $PGDATA ..."

    # initdb refuses a non-empty dir; a bind-mount can contain a stray lost+found.
    chown postgres:postgres "$PGDATA"
    chmod 700 "$PGDATA"

    # Collation C keeps restored dumps and index/collation behaviour consistent.
    s6-setuidgid postgres initdb \
        --pgdata="$PGDATA" \
        --username="$SUPERUSER" \
        --auth-local=peer \
        --auth-host=scram-sha-256 \
        --encoding=UTF8 --lc-collate=C --lc-ctype=C

    write_server_settings
    write_access_rules

    echo "[postgres-setup] Creating role '$GC_DB_USER' and database '$GC_DB_NAME' ..."
    start_on_socket
    # The password travels in the environment, never on a command line.
    GC_APP_PASSWORD="$GC_DB_PASS" sql "$SUPERUSER" postgres \
        -v app_role="$GC_DB_USER" -v app_database="$GC_DB_NAME" <<'SQL'
\getenv app_password GC_APP_PASSWORD
CREATE ROLE :"app_role" LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEROLE CREATEDB;
CREATE DATABASE :"app_database" OWNER :"app_role";
SQL
    stop_server
    mark_setup_complete
    echo "[postgres-setup] Cluster initialised."
}

# complete: the app's role and database exist. unfinished: a cluster with no database and no role
# of anyone's, which is what an interrupted first start leaves. Anything else is someone's data.
setup_state() {
    sql "$SUPERUSER" postgres -v app_role="$GC_DB_USER" -v app_database="$GC_DB_NAME" <<'SQL'
SELECT CASE
    WHEN EXISTS (SELECT FROM pg_roles WHERE rolname = :'app_role')
     AND EXISTS (SELECT FROM pg_database WHERE datname = :'app_database') THEN 'complete'
    WHEN NOT EXISTS (SELECT FROM pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1'))
     AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname !~ '^pg_' AND rolname NOT IN (current_user, :'app_role'))
        THEN 'unfinished'
    ELSE 'ambiguous'
END;
SQL
}

finish_first_setup() {
    refuse_superuser_name
    echo "[postgres-setup] The first start stopped before the app's role and database existed — finishing it ..."
    GC_APP_PASSWORD="$GC_DB_PASS" sql "$SUPERUSER" postgres \
        -v app_role="$GC_DB_USER" -v app_database="$GC_DB_NAME" <<'SQL'
\getenv app_password GC_APP_PASSWORD
SELECT format('CREATE ROLE %I', :'app_role') WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'app_role') \gexec
ALTER ROLE :"app_role" LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEROLE CREATEDB;
CREATE DATABASE :"app_database" OWNER :"app_role";
SQL
}

# For a cluster that has never been confirmed: finish an interrupted first start, accept a
# finished one, and stop without changing anything when the data is not recognisably either.
confirm_existing_cluster() {
    local state
    write_server_settings
    start_on_socket
    state=$(setup_state) || state=unverifiable
    case "$state" in
        complete) ;;
        unfinished) finish_first_setup ;;
        unverifiable)
            stop_server
            echo "[postgres-setup] WARNING: could not sign in as '$SUPERUSER' to check that the role '$GC_DB_USER' and the database '$GC_DB_NAME' exist; continuing as before." >&2
            return 0 ;;
        *)
            stop_server
            echo "[postgres-setup] ERROR: $PGDATA holds a PostgreSQL cluster with data in it, but not both the role '$GC_DB_USER' and the database '$GC_DB_NAME' that DATABASE_URL names. Nothing was changed. If DATABASE_URL was edited, restore the user and database name this installation was created with; see DEPLOY.md, \"The database does not match DATABASE_URL\"." >&2
            exit 1 ;;
    esac
    stop_server
    mark_setup_complete
}

app_role_is_superuser() {
    [ "$(sql "$GC_DB_USER" postgres <<<'SELECT rolsuper FROM pg_roles WHERE rolname = current_user')" = t ]
}

role_exists() {
    [ "$(sql "$GC_DB_USER" postgres -v role="$1" <<<"SELECT count(*) FROM pg_roles WHERE rolname = :'role'")" = 1 ]
}

take_superuser_from_app() {
    # PostgreSQL 16 never removes SUPERUSER from the bootstrap role, so that role is
    # renamed to postgres and loses its password, and the app's name and password move
    # to a new ordinary role that takes over the database and its objects. A session
    # cannot rename its own role, hence the short-lived helper superuser. The switch is
    # one transaction: a crash before COMMIT leaves the cluster as it was.
    sql "$GC_DB_USER" postgres -v helper="$MIGRATION_ROLE" <<'SQL'
DROP ROLE IF EXISTS :"helper";
CREATE ROLE :"helper" SUPERUSER LOGIN;
SQL
    GC_APP_PASSWORD="$GC_DB_PASS" sql "$MIGRATION_ROLE" "$GC_DB_NAME" -v app_role="$GC_DB_USER" \
        -v app_database="$GC_DB_NAME" -v superuser="$SUPERUSER" <<'SQL'
\getenv app_password GC_APP_PASSWORD
BEGIN;
ALTER ROLE :"app_role" RENAME TO :"superuser";
ALTER ROLE :"superuser" PASSWORD NULL;
CREATE ROLE :"app_role" LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEROLE CREATEDB;
ALTER DATABASE :"app_database" OWNER TO :"app_role";
SET LOCAL gearcargo.app_role = :'app_role';
DO $$
DECLARE
    app_role text := current_setting('gearcargo.app_role');
    item record;
BEGIN
    -- Tables before sequences: a column's sequence moves with its table.
    FOR item IN
        SELECT CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW'
                              WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END AS kind,
               n.nspname AS schema_name, c.relname AS object_name
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relowner = 10 AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
          AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\_%'
        ORDER BY c.relkind = 'S'
    LOOP
        EXECUTE format('ALTER %s %I.%I OWNER TO %I', item.kind, item.schema_name, item.object_name, app_role);
    END LOOP;
    -- A temporary database left by an interrupted system restore must stay droppable.
    FOR item IN SELECT datname FROM pg_database WHERE datdba = 10 AND datname ~ '^gc_restore_[0-9a-f]{32}$' LOOP
        EXECUTE format('ALTER DATABASE %I OWNER TO %I', item.datname, app_role);
    END LOOP;
END
$$;
COMMIT;
SQL
    echo "[postgres-setup] '$GC_DB_USER' is an ordinary role now; the superuser is '$SUPERUSER'."
}

switch_over() {
    app_role_is_superuser || return 0  # an earlier, interrupted run already committed
    if role_exists "$SUPERUSER"; then
        echo "[postgres-setup] WARNING: a role named '$SUPERUSER' already exists, so '$GC_DB_USER' keeps superuser rights." >&2
        return 0
    fi
    take_superuser_from_app
}

if [ ! -s "$PGDATA/PG_VERSION" ]; then
    init_cluster
    exit 0
fi

if ! grep -qE '^local[[:space:]].*[[:space:]]trust$' "$PGDATA/pg_hba.conf"; then
    echo "[postgres-setup] Existing cluster found (PG_VERSION=$(cat "$PGDATA/PG_VERSION")) — no initdb."
    [ -e "$SETUP_COMPLETE_MARKER" ] || confirm_existing_cluster
    exit 0
fi

# A cluster from an earlier image: socket logins needed no password, and the app's
# role was the superuser. Switch it over once, on the socket only.
echo "[postgres-setup] Existing cluster from an earlier image — switching the app to an ordinary role ..."
start_on_socket
switch_over
if role_exists "$MIGRATION_ROLE"; then
    sql "$SUPERUSER" postgres -v helper="$MIGRATION_ROLE" <<<'DROP ROLE :"helper";'
fi
write_access_rules
stop_server
# Only a cluster that already served the app was ever set up this way.
mark_setup_complete
