#!/usr/bin/env bash
# B02. Run from a Linux checkout with the locked backend environment active.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../backend"
python=${PYTHON:-python}
export PYTHONDONTWRITEBYTECODE=1
unset DATABASE_URL TEST_DATABASE_URL B02_RESULTS P04C_RESULTS
case "${1:-}" in
    '') suite=b02; tests=(tests/test_benchmark_api.py tests/benchmark_api.py) ;;
    --fuel-status) suite=p04c; tests=(tests/benchmark_fuel_status.py) ;;
    *) echo "Usage: $0 [--fuel-status]" >&2; exit 2 ;;
esac
out=$(mktemp -d "/tmp/gearcargo-$suite.XXXXXXXX")
echo "${suite^^} results: $out"
name=$(basename "$out" | tr '[:upper:]' '[:lower:]')
label="gearcargo.$suite=$name"
mkdir "$out/socket" "$out/results"

cleanup_benchmark() {
    status=$?
    trap - EXIT
    set +e
    cid=$(docker ps -aq --no-trunc --filter "label=$label")
    if [[ -s "$out/cid" ]]; then cid=$(cat "$out/cid"); fi
    if [[ -n "$cid" ]] && docker container inspect "$cid" >/dev/null 2>&1; then
        docker logs "$cid" > "$out/postgres.log" 2>&1
        docker stop -t 5 "$cid" >/dev/null || docker rm -fv "$cid" >/dev/null
        # Automatic removal can finish just after the stop command returns.
        for attempt in {1..30}; do
            docker container inspect "$cid" >/dev/null 2>&1 || break
            sleep 0.1
        done
    fi
    # No Docker volumes, published ports or project network. Verify on failure too.
    docker ps -aq --filter "label=$label" > "$out/containers.txt" || status=1
    docker volume ls -q --filter "label=$label" > "$out/volumes.txt" || status=1
    docker network ls -q --filter "label=$label" > "$out/networks.txt" || status=1
    for kind in containers volumes networks; do
        if [[ -s "$out/$kind.txt" ]]; then
            echo "Unexpected ${suite^^} $kind remain. See $out/$kind.txt" >&2
            status=1
        fi
    done
    # Both paths are inside this run's private mktemp directory.
    rm -rf -- "$out/socket" "$out/pytest"
    exit "$status"
}
trap cleanup_benchmark EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

git rev-parse HEAD > "$out/revision.txt"
docker image inspect postgres:16-alpine --format '{{.Id}}' > "$out/image.txt"
export POSTGRES_PASSWORD
POSTGRES_PASSWORD=$("$python" -I -c 'import secrets; print(secrets.token_hex(24))')
docker run --detach --rm --pull=never --cidfile "$out/cid" --name "$name" --label "$label" \
    --user "$(id -u):$(id -g)" --network none \
    --tmpfs "/var/lib/postgresql/data:rw,mode=0700,uid=$(id -u),gid=$(id -g),size=384m" \
    --mount "type=bind,src=$out/socket,dst=/run/postgresql" \
    -e POSTGRES_DB=b02 -e POSTGRES_PASSWORD postgres:16-alpine \
    -c listen_addresses= -c unix_socket_directories=/run/postgresql \
    > /dev/null
unset POSTGRES_PASSWORD
for attempt in {1..60}; do
    docker logs "$name" > "$out/postgres.log" 2>&1 || { tail "$out/postgres.log"; exit 1; }
    if grep -q 'init process complete' "$out/postgres.log" &&
       docker exec "$name" pg_isready -U postgres -d b02 -h /run/postgresql >/dev/null; then
        break
    fi
    sleep 0.5
done
docker exec "$name" pg_isready -U postgres -d b02 -h /run/postgresql
export TEST_DATABASE_URL="postgresql+psycopg2://postgres@/b02?host=$out/socket"
if [[ "$suite" == p04c ]]; then
    export P04C_RESULTS="$out/results"
else
    export B02_RESULTS="$out/results"
fi
"$python" -m pytest -p no:cacheprovider --basetemp="$out/pytest" -s -q --tb=short \
    "${tests[@]}" 2>&1 | tee "$out/run.log"
