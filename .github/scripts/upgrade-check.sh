#!/usr/bin/env bash
# Installs the previous release the documented way, then starts the candidate image on the
# same data and requires it to come up ready with that data intact. When the candidate
# changed the schema, it then goes back the documented way (DEPLOY.md §10): the dump taken
# before the update is restored into a second database, the previous release must start on
# it, and the updated database must be found untouched afterwards.
#
# The publish workflow runs this before it pushes anything. 1.10.0 passed every test that
# starts from an empty database and still could not open an existing one.
#
# Usage: .github/scripts/upgrade-check.sh <previous image> <candidate image>
set -euo pipefail

previous_image="$1"
candidate_image="$2"

readonly CONTAINER_NAME=gearcargo-upgrade-check
readonly CHECK_PORT=5899
readonly HEALTH_TIMEOUT_SECONDS=300
readonly HEALTH_POLL_SECONDS=4
readonly FAILURE_LOG_LINES=60
readonly MARKER_TABLE=upgrade_check_marker
readonly MARKER_BEFORE_UPDATE=1
readonly MARKER_AFTER_UPDATE=2
readonly DUMP_FOLDER=/app/volumes/backups/pre-migration
readonly ROLLBACK_DATABASE=gearcargo_rollback
readonly ROLLBACK_FILE=docker-compose.rollback.yml
# The user the app runs as. The installer writes secrets/ as whoever runs it and tells
# anyone else to hand the folder to this user; a CI runner is such an "anyone else".
readonly APP_USER=1000:1000

work_folder="$(mktemp -d)"

cleanup() {
    (cd "$work_folder" && docker compose down --remove-orphans) >/dev/null 2>&1 || true
    # The data folders belong to the container's service users, so a container removes them.
    docker run --rm --entrypoint rm -v "$work_folder":/work "$candidate_image" -rf /work/volumes /work/secrets >/dev/null 2>&1 || true
    rm -rf "$work_folder"
}
trap cleanup EXIT

fail() {
    echo "upgrade-check: $1" >&2
    docker logs --tail "$FAILURE_LOG_LINES" "$CONTAINER_NAME" >&2 || true
    exit 1
}

use_image() {
    cat > "$work_folder/docker-compose.override.yml" <<YAML
services:
  gearcargo:
    image: $1
    container_name: $CONTAINER_NAME
YAML
}

wait_until_healthy() {
    local deadline=$((SECONDS + HEALTH_TIMEOUT_SECONDS))
    until [ "$(docker inspect -f '{{.State.Health.Status}}' "$CONTAINER_NAME" 2>/dev/null)" = healthy ]; do
        [ "$SECONDS" -lt "$deadline" ] || fail "$1 did not become healthy"
        sleep "$HEALTH_POLL_SECONDS"
    done
}

database() {
    docker exec "$CONTAINER_NAME" sh -c 'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atc "$1"' sh "$1"
}

marker() {
    database "SELECT present FROM $MARKER_TABLE"
}

# The newest file of the dump folder with this ending, or nothing.
newest_dump() {
    docker exec "$CONTAINER_NAME" sh -c 'ls -1 "$1"/*"$2" 2>/dev/null | sort | tail -n 1' sh "$DUMP_FOLDER" "$1"
}

# The commands below are the ones DEPLOY.md §10 gives an operator; keep the two in step.
unpack_encrypted_dump() {
    docker compose exec -T -u gearcargo gearcargo sh -c 'cd /app/volumes/backups/pre-migration && python /app/backup_crypto.py decrypt --passphrase-file "$BACKUP_PASSPHRASE_FILE" --input "$1" --output restore.tar.gz && tar -xzf restore.tar.gz && rm restore.tar.gz' sh "$1"
}

restore_into_second_database() {
    docker compose exec -T -u gearcargo gearcargo sh -c 'createdb --maintenance-db="$DATABASE_URL" gearcargo_rollback && pg_restore --exit-on-error --no-owner --dbname="${DATABASE_URL%/*}/gearcargo_rollback" "$1"' sh "$1"
}

write_rollback_file() {
    cat > "$work_folder/$ROLLBACK_FILE" <<YAML
services:
  gearcargo:
    image: $previous_image
    environment:
      DATABASE_URL: postgresql://gearcargo:\${DB_PASSWORD}@127.0.0.1:5432/$ROLLBACK_DATABASE
YAML
}

rehearse_the_way_back() {
    local encrypted_dump
    encrypted_dump="$(newest_dump .dump.tar.gz.gcb)"
    if [ -n "$encrypted_dump" ]; then
        unpack_encrypted_dump "$(basename "$encrypted_dump")" || fail "The dump taken before the update could not be unpacked"
    fi
    local dump
    dump="$(newest_dump .dump)"
    [ -n "$dump" ] || fail "The update changed the schema but left no dump to go back to"
    restore_into_second_database "$dump" || fail "The dump taken before the update did not restore into a second database"

    write_rollback_file
    docker compose -f docker-compose.yml -f docker-compose.override.yml -f "$ROLLBACK_FILE" up -d
    wait_until_healthy "The previous release ($previous_image), started on the restored dump,"
    docker exec "$CONTAINER_NAME" curl -fsS http://localhost:5000/health/ready >/dev/null \
        || fail "The previous release is running on the restored dump but not ready"
    [ "$(marker)" = "$MARKER_BEFORE_UPDATE" ] \
        || fail "The restored dump does not hold the data from before the update"

    docker compose up -d
    wait_until_healthy "The candidate ($candidate_image), started again after the way back,"
    [ "$(marker)" = "$MARKER_AFTER_UPDATE" ] \
        || fail "Going back changed the updated database"
    echo "upgrade-check: $previous_image starts on the dump taken before the update; the updated database is untouched"
}

cd "$work_folder"
docker run --rm "$previous_image" install > gearcargo-install.sh
sh gearcargo-install.sh >/dev/null
use_image "$previous_image"
# Answers to the installer: address, port, and "a reverse proxy runs here" (binds to loopback).
printf 'http://localhost:%s\n%s\ny\n' "$CHECK_PORT" "$CHECK_PORT" | ./setup.sh >/dev/null
# The installer's own instruction for a host user that is not the app's. Without it a release
# with migrations cannot encrypt its pre-migration dump and refuses to change the schema.
docker run --rm --entrypoint chown -v "$work_folder/secrets":/secrets "$previous_image" -R "$APP_USER" /secrets
wait_until_healthy "The previous release ($previous_image)"
database "CREATE TABLE $MARKER_TABLE AS SELECT $MARKER_BEFORE_UPDATE AS present" >/dev/null
revision_before_update="$(database 'SELECT version_num FROM alembic_version')"

use_image "$candidate_image"
docker compose up -d
wait_until_healthy "The candidate ($candidate_image), started on data from $previous_image,"
docker exec "$CONTAINER_NAME" curl -fsS http://localhost:5000/health/ready >/dev/null \
    || fail "The candidate is running but not ready"
[ "$(marker)" = "$MARKER_BEFORE_UPDATE" ] \
    || fail "The candidate started without the data written by $previous_image"
echo "upgrade-check: $candidate_image starts on data written by $previous_image"

if [ "$(database 'SELECT version_num FROM alembic_version')" = "$revision_before_update" ]; then
    echo "upgrade-check: $candidate_image changes no schema, so there is no way back to rehearse"
    exit 0
fi
database "UPDATE $MARKER_TABLE SET present = $MARKER_AFTER_UPDATE" >/dev/null
rehearse_the_way_back
