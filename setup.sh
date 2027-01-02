#!/usr/bin/env bash
# ============================================================
# GearCargo — one-step setup (single-image, pre-built)
# ============================================================
# Pulls the ready image, generates all secrets for you, creates the data dirs,
# and starts the app. Re-runnable: it never overwrites an existing .env/secrets.
# A folder that holds part of an installation (secrets or a database without .env)
# is refused, because new secrets could not open what the old ones protect.
#
# The only thing that must exist on the host is Docker. All crypto (Fernet
# ENCRYPTION_KEY, VAPID keys, tokens) is generated INSIDE the image, so you don't
# need python/openssl locally.
set -euo pipefail

IMAGE="ghcr.io/aiulian25/gearcargo:latest"
# Compose mounts secrets/ read-only at /run/secrets; the app reads secrets/ as this user.
BACKUP_PASSPHRASE_SECRET="/run/secrets/backup_passphrase"
APP_UID=1000

RED=$'\033[0;31m'; GREEN=$'\033[0;32m'; YELLOW=$'\033[1;33m'; BLUE=$'\033[0;34m'; NC=$'\033[0m'
say()  { printf '%s\n' "$*"; }
ok()   { printf '%s✓%s %s\n' "$GREEN" "$NC" "$*"; }
warn() { printf '%s!%s %s\n'  "$YELLOW" "$NC" "$*"; }
die()  { printf '%s✗ %s%s\n' "$RED" "$*" "$NC" >&2; exit 1; }

cd "$(dirname "$0")"

printf '%s\n' "${BLUE}== GearCargo setup ==${NC}"

# ── prerequisites ───────────────────────────────────────────
command -v docker >/dev/null 2>&1 || die "Docker is not installed."
if docker compose version >/dev/null 2>&1; then DC="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then DC="docker-compose"
else die "Docker Compose v2 is required."; fi
ok "Docker + Compose present"
[ -f docker-compose.yml ] || die "Run this from the folder containing docker-compose.yml"
[ -f .env.example ] || die ".env.example not found next to docker-compose.yml"
[ "$(id -u)" = "0" ] && warn "Running as root — a non-root user in the 'docker' group is recommended."

# ── refuse a partial installation before anything is written ─
# Staged first-run settings get these names until every one of them is complete.
STAGED_ENV=".env.setup"
STAGED_PUSH_KEY="secrets/.vapid_private_key.setup"
STAGED_PASSPHRASE="secrets/.backup_passphrase.setup"
KEPT_FILES="secrets/vapid_private_key secrets/backup_passphrase"

if [ ! -f .env ]; then
    left_behind=""
    for kept in $KEPT_FILES; do
        [ -e "$kept" ] && left_behind="$left_behind $kept"
    done
    [ -n "$(ls -A volumes/pgdata 2>/dev/null)" ] && left_behind="$left_behind volumes/pgdata"
    if [ -n "$left_behind" ]; then
        die "There is no .env here, but an earlier installation left:$left_behind
  Nothing was changed. New secrets cannot read the existing backups, push subscriptions or database.
  • To continue that installation: put its .env back next to these files, then run ./setup.sh again.
  • To start over: move these away first (keep them until you are sure), then run ./setup.sh again."
    fi
elif cmp -s .env .env.example; then
    die ".env is an unfilled copy of .env.example, left by an interrupted setup.
  Remove it (rm .env) and run ./setup.sh again, or fill it in by hand as DEPLOY.md describes."
fi

# ── pull the image (also used to generate secrets) ──────────
say "${YELLOW}Pulling ${IMAGE} …${NC}"
docker pull "$IMAGE" >/dev/null
ok "Image pulled"

# ── .env + secrets (generated once, never overwritten) ──────
mkdir -p secrets
if [ ! -f .env ]; then
    # Everything is written under temporary names and renamed at the end, so a failure
    # leaves neither a half-filled .env nor a secret without the settings that go with it.
    trap 'rm -f "$STAGED_ENV" "$STAGED_PUSH_KEY" "$STAGED_PASSPHRASE"' EXIT
    # Readable by its owner only (audit L-11): every secret below goes into it.
    ( umask 077; cp .env.example "$STAGED_ENV" )

    say "${YELLOW}Generating secrets inside the image …${NC}"
    # --entrypoint python3 bypasses the s6 init so nothing else starts.
    GEN="$(docker run --rm --entrypoint python3 "$IMAGE" -c '
import secrets, base64
from cryptography.fernet import Fernet
def t(): return secrets.token_urlsafe(48)
print("SECRET_KEY="+t())
print("JWT_SECRET_KEY="+t())
print("WTF_CSRF_SECRET_KEY="+t())
print("ENCRYPTION_KEY="+Fernet.generate_key().decode())
print("DB_PASSWORD="+secrets.token_urlsafe(24))
print("REDIS_PASSWORD="+secrets.token_urlsafe(24))
print("BACKUP_PASSPHRASE="+secrets.token_urlsafe(32))
from py_vapid import Vapid
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
v=Vapid(); v.generate_keys()
# P-256 keys do NOT support Raw encoding — take the raw 32-byte scalar directly.
priv=base64.urlsafe_b64encode(v._private_key.private_numbers().private_value.to_bytes(32,"big")).rstrip(b"=").decode()
pub=base64.urlsafe_b64encode(v._private_key.public_key().public_bytes(Encoding.X962,PublicFormat.UncompressedPoint)).rstrip(b"=").decode()
print("VAPID_PRIVATE_KEY="+priv)
print("VAPID_PUBLIC_KEY="+pub)
')"
    [ -n "$GEN" ] || die "Secret generation failed."

    set_env() { # key value  → replace "key=" in .env (| delimiter; values are url-safe)
        local k="$1" v="$2"
        sed -i "s|^${k}=.*|${k}=${v}|" "$STAGED_ENV"
    }
    # Split on the FIRST '=' only — a Fernet ENCRYPTION_KEY ends in '=' padding
    # that a normal IFS='=' split would strip.
    while IFS= read -r line; do
        [ -n "$line" ] || continue
        k="${line%%=*}"; v="${line#*=}"
        case "$k" in
            VAPID_PRIVATE_KEY) ( umask 077; printf '%s' "$v" > "$STAGED_PUSH_KEY" ); chmod 600 "$STAGED_PUSH_KEY" ;;
            # Audit L-16: system backups are encrypted from the start on a new install.
            BACKUP_PASSPHRASE)
                ( umask 077; printf '%s' "$v" > "$STAGED_PASSPHRASE" ); chmod 600 "$STAGED_PASSPHRASE"
                set_env BACKUP_PASSPHRASE_FILE "$BACKUP_PASSPHRASE_SECRET" ;;
            * ) set_env "$k" "$v" ;;
        esac
    done <<< "$GEN"
    [ -s "$STAGED_PUSH_KEY" ] && [ -s "$STAGED_PASSPHRASE" ] || die "Secret generation was incomplete. Nothing was installed; run ./setup.sh again."
    ok "Secrets generated (ENCRYPTION_KEY is a Fernet key; VAPID private key → secrets/vapid_private_key)"
    warn "System backups are encrypted with secrets/backup_passphrase. Keep a copy of it somewhere else (a password manager): without it they cannot be restored."
    current_uid="$(id -u)"
    if [ "$current_uid" = "0" ]; then
        chown -R "$APP_UID:$APP_UID" secrets
        ok "secrets/ now belongs to user $APP_UID, the user the app reads it as"
    elif [ "$current_uid" != "$APP_UID" ]; then
        warn "The app reads secrets/ as user $APP_UID: run  sudo chown -R $APP_UID:$APP_UID secrets  (or push notifications and backups fail)."
    fi

    # ── port + URL ──────────────────────────────────────────
    # The port comes first so the suggested direct URL uses it: a URL left at port 5000 while the
    # app listens on another port refused sign-in and built wrong links (FIX-107).
    printf 'App port [5000] (Synology: 5050): '
    read -r app_port || true; app_port="${app_port:-5000}"
    set_env APP_PORT "$app_port"

    printf 'App URL (how you will reach GearCargo) [http://localhost:%s]: ' "$app_port"
    read -r app_url || true; app_url="${app_url:-http://localhost:$app_port}"
    set_env APP_URL "$app_url"
    set_env CORS_ORIGINS "$app_url"

    # ── loopback bind (SECURITY_ASSESSMENT.md D2) ───────────
    printf 'Is a reverse proxy (nginx/Traefik/Caddy) running on THIS machine? [y/N]: '
    read -r proxy || true
    case "$proxy" in
        y|Y|yes|YES)
            if grep -q '^# APP_BIND_IP=' "$STAGED_ENV"; then sed -i 's|^# APP_BIND_IP=.*|APP_BIND_IP=127.0.0.1|' "$STAGED_ENV"
            else printf 'APP_BIND_IP=127.0.0.1\n' >> "$STAGED_ENV"; fi
            set_env TRUSTED_PROXY_COUNT 1
            ok "Bound to 127.0.0.1 — only your proxy can reach it" ;;
        *)
            set_env TRUSTED_PROXY_COUNT 0
            warn "Listening on all interfaces — make sure your firewall blocks the port from the internet, or run behind a proxy." ;;
    esac

    # .env last: its presence is what marks the installation as set up.
    mv "$STAGED_PUSH_KEY" secrets/vapid_private_key
    mv "$STAGED_PASSPHRASE" secrets/backup_passphrase
    mv "$STAGED_ENV" .env
    trap - EXIT
else
    ok ".env already exists — keeping it (no secrets changed)"
    # Only reported: docker compose may run as another user than the file's owner.
    [ -z "$(find .env \( -perm -040 -o -perm -004 \))" ] \
        || warn ".env can be read by other users of this machine — run: chmod 600 .env"
    [ -f secrets/vapid_private_key ] || warn "secrets/vapid_private_key is missing — push notifications will be disabled."
fi

# ── data directories (Synology needs these pre-created) ─────
mkdir -p volumes/{pgdata,redis,attachments,uploads,backups,logs,geoip}
ok "Data directories ready under ./volumes"

# ── start ───────────────────────────────────────────────────
say "${YELLOW}Starting GearCargo …${NC}"
$DC up -d

# ── wait for health, then readiness ─────────────────────────
# Docker's health check is liveness: it restarts a stuck process but says nothing about the
# database, Redis or migrations. Success is reported only once /health/ready answers, and a
# timeout or a missing container ends with an error so a wrapper does not go on (FIX-092).
HEALTH_POLLS=45
READY_POLLS=30
POLL_SECONDS=4
READY_URL=http://localhost:5000/health/ready
say "${YELLOW}Waiting for the app to become healthy (first boot initializes the database) …${NC}"
name="$($DC ps -q gearcargo 2>/dev/null | head -1)"
[ -n "$name" ] || die "The gearcargo container is not running. Check:  $DC ps  and  $DC logs"
healthy=0
for _ in $(seq 1 "$HEALTH_POLLS"); do
    st="$(docker inspect -f '{{.State.Health.Status}}' "$name" 2>/dev/null || echo starting)"
    [ "$st" = "healthy" ] && { healthy=1; break; }
    sleep "$POLL_SECONDS"
done
[ "$healthy" = "1" ] || die "It didn't report healthy in time. Check logs:  $DC logs -f"

say "${YELLOW}Waiting for the app to be ready (database, Redis, migrations) …${NC}"
ready=0
for _ in $(seq 1 "$READY_POLLS"); do
    $DC exec -T gearcargo curl -fsS -o /dev/null "$READY_URL" >/dev/null 2>&1 && { ready=1; break; }
    sleep "$POLL_SECONDS"
done
[ "$ready" = "1" ] || die "It is running but not ready to serve requests. Check:  $DC exec gearcargo curl -sS $READY_URL  and  $DC logs -f"

port="$(grep -E '^APP_PORT=' .env | cut -d= -f2)"; port="${port:-5000}"
printf '%s\n' "${GREEN}== GearCargo is running 🎉 ==${NC}"
say "Open: ${BLUE}$(grep -E '^APP_URL=' .env | cut -d= -f2-)${NC}  (local: http://localhost:${port})"
say "First run? Create your admin account from the login screen."
say ""
say "Useful commands:"
say "  • Logs:    $DC logs -f"
say "  • Stop:    $DC down"
say "  • Update:  $DC pull && $DC up -d"
