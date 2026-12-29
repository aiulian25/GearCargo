# GearCargo — Deployment Guide

Complete step-by-step guide to deploy GearCargo on any Docker-capable amd64 (x86-64) machine — Linux servers, Synology NAS, or cloud VMs.

> GearCargo runs as a **single all-in-one container** —
> `ghcr.io/aiulian25/gearcargo:latest`, used by the root `docker-compose.yml`.
> The fastest path is the [main README "Install in 3 steps"](README.md#install-in-3-steps)
> (`docker run --rm …/gearcargo:latest install` → `./setup.sh`). Jump to
> [§15 Single-Image Deployment](#15-single-image--all-in-one-deployment) for the
> detailed guide. Sections 2–14 cover configuration (env, secrets,
> reverse proxy, admin bootstrap) that applies to the single container too.

---

## Table of Contents

1. [Prerequisites](#1-prerequisites)
2. [Download the Compose File](#2-download-the-compose-file)
3. [Create Data Directories](#3-create-data-directories)
4. [Configure Environment Variables](#4-configure-environment-variables)
   - [4.1 Generate Secrets](#41-generate-secrets)
   - [4.2 Application Settings](#42-application-settings)
   - [4.3 Domain-Based Access Control](#43-domain-based-access-control)
   - [4.4 User / Group IDs](#44-user--group-ids-important-for-synology--nas)
   - [4.5 Change the Default Port](#45-change-the-default-port)
   - [4.6 Email (SMTP)](#46-email-smtp)
   - [4.7 Push Notifications (VAPID Keys)](#47-push-notifications-vapid-keys)
   - [4.8 Admin Account Bootstrap](#48-admin-account-bootstrap)
5. [Login to GitHub Container Registry](#5-login-to-github-container-registry)
6. [Start the Application](#6-start-the-application)
7. [Verify the Deployment](#7-verify-the-deployment)
8. [Post-Install Steps](#8-post-install-steps)
9. [Reverse Proxy Setup](#9-reverse-proxy-setup)
10. [Updating to a New Version](#10-updating-to-a-new-version)
11. [Backup & Restore](#11-backup--restore)
12. [Troubleshooting](#12-troubleshooting)
13. [Platform-Specific Notes](#13-platform-specific-notes)
14. [Complete .env Reference](#14-complete-env-reference)
15. [Single-Image / All-in-One Deployment](#15-single-image--all-in-one-deployment)

---

## 1. Prerequisites

- An **amd64 (x86-64)** machine
- **Docker Engine** 20.10+ and **Docker Compose** v2
- At least **1 GB RAM** and **2 GB disk** free
- A terminal / SSH session on the target machine

Verify Docker is installed:

```bash
docker --version
docker compose version
```

If not installed, follow the official guide: https://docs.docker.com/engine/install/

---

## 2. Download the Compose File

Create a directory for GearCargo and get the install files **straight from the
image** — no repository access needed:

```bash
mkdir -p ~/gearcargo && cd ~/gearcargo

docker run --rm ghcr.io/aiulian25/gearcargo:latest install > gearcargo-install.sh
sh gearcargo-install.sh      # writes docker-compose.yml, .env.example, setup.sh
```

Then run `./setup.sh` (it generates every secret and starts the app — you can
stop here) or continue with the manual steps below for full control. Either way,
other devices can sign in only over HTTPS ([§9](#9-reverse-proxy-setup)); on the
host itself, `http://localhost:<APP_PORT>` also works when that origin is trusted
([§4.2](#42-application-settings)).

> **Synology / Portainer users:** You can paste the compose file directly into the Stacks UI instead. See [Platform-Specific Notes](#13-platform-specific-notes).

---

## 3. Create Data Directories

GearCargo keeps its data in seven directories under `./volumes` (`setup.sh` creates them):

```bash
mkdir -p volumes/{pgdata,redis,attachments,backups,uploads,logs,geoip}
```

No `chown` is needed, whatever your host UID. The container starts as root, re-owns the writable directories on every start, and then drops each service to its own user ([§4.4](#44-user--group-ids-important-for-synology--nas)). Do not `chown -R` `pgdata` or `redis` to your own user: only their top-level directory is re-owned.

| Directory | Purpose | Owner inside the container |
|-----------|---------|----------------------------|
| `volumes/pgdata` | Embedded PostgreSQL data | `postgres` |
| `volumes/redis` | Embedded Redis data | `redis` |
| `volumes/attachments` | Uploaded vehicle documents, receipts | `gearcargo` (UID 1000) |
| `volumes/backups` | Backup archives | `gearcargo` |
| `volumes/uploads` | User avatars, vehicle photos | `gearcargo` |
| `volumes/logs` | Security audit logs | `gearcargo` |
| `volumes/geoip` | Optional GeoLite2 database, mounted read-only | not changed |

---

## 4. Configure Environment Variables

Copy the template (written by the image install in §2) and edit it — or let
`./setup.sh` fill in every secret for you:

```bash
cp .env.example .env && chmod 600 .env   # it will hold secrets: owner only
nano .env     # or vi, micro, etc.  (full option list: examples/.env.reference)
```

Below are all the sections you need to configure. **At minimum, you must change all passwords and secret keys.**

---

### 4.1 Generate Secrets

GearCargo needs four unique secret keys. **Each must be different.** Generate them with any of these methods:

```bash
# Method 1: Python (most systems)
python3 -c "import secrets; print(secrets.token_hex(32))"

# Method 2: OpenSSL
openssl rand -hex 32

# Method 3: /dev/urandom (any Linux)
head -c 32 /dev/urandom | xxd -p -c 64
```

Run the command **four times** and paste each result into your `.env`:

```env
SECRET_KEY=<paste-first-key-here>
JWT_SECRET_KEY=<paste-second-key-here>
WTF_CSRF_SECRET_KEY=<paste-third-key-here>
ENCRYPTION_KEY=<paste-fourth-key-here>
```

Generate passwords for the database and Redis:

```bash
# Passwords (URL-safe, no special chars that might break connection strings)
python3 -c "import secrets; print(secrets.token_urlsafe(24))"
# or
openssl rand -base64 24
```

```env
DB_PASSWORD=<paste-db-password-here>
REDIS_PASSWORD=<paste-redis-password-here>
```

> **Warning:** Once you start the application, do NOT change `DB_PASSWORD` or `REDIS_PASSWORD` — the database and Redis are already initialized with those values. Changing them will lock you out. If you must change them, you need to update the password inside PostgreSQL/Redis first.

---

### 4.2 Application Settings

```env
# The public URL users will access (used for CORS, links in emails, etc.)
APP_URL=https://car.yourdomain.com

# CORS — which origins can make API requests
# Must include your APP_URL. Comma-separated, no spaces.
CORS_ORIGINS=https://car.yourdomain.com

# Rate limiting (protects against brute force)
RATELIMIT_DEFAULT=200 per day
```

> **Sign-in needs HTTPS.** Browsers treat plain HTTP as a secure context only on `localhost`, and the app needs one; the bundled compose files also keep every cookie that sign-in needs Secure. So other devices cannot sign in over plain HTTP. `SESSION_COOKIE_*` lines in `.env` have no effect: the compose files set those values. Use your reverse proxy's `https://` address ([§9](#9-reverse-proxy-setup)) for `APP_URL` and `CORS_ORIGINS`. On the host itself, `http://localhost:<APP_PORT>` also works when that exact origin is trusted: listed in `CSRF_TRUSTED_ORIGINS`, or equal to `APP_URL` while that list is empty. See [Sign-in fails with "Login failed" or "Request verification failed"](README.md#sign-in-fails-with-login-failed-or-request-verification-failed).

---

### 4.3 Domain-Based Access Control

If you serve GearCargo on two domains — one for admins (e.g., `admin.yourdomain.com`) and one for regular users (e.g., `car.yourdomain.com`) — you can enforce strict domain separation:

```env
ADMIN_DOMAIN=admin.yourdomain.com
USER_DOMAIN=car.yourdomain.com
```

Those two lines alone are not enough. The browser must also be allowed to sign in from each address, and by
default only `APP_URL` is. A complete two-address configuration:

<!-- split-host-example -->
```env
APP_URL=https://admin.yourdomain.com
ADMIN_DOMAIN=admin.yourdomain.com
USER_DOMAIN=car.yourdomain.com
CSRF_TRUSTED_ORIGINS=https://admin.yourdomain.com,https://car.yourdomain.com
CORS_ORIGINS=https://admin.yourdomain.com,https://car.yourdomain.com
TRUSTED_PROXY_COUNT=1
```

- `CSRF_TRUSTED_ORIGINS` lists every address people open in the browser, exactly: scheme, hostname and the
  port if it is not the default. An address missing from it is refused at the sign-in page ("Request
  verification failed"). See [docs/COOKIE_CSRF.md](docs/COOKIE_CSRF.md).
- `CORS_ORIGINS` is a separate setting with a separate purpose; list the same addresses there.
- `TRUSTED_PROXY_COUNT` (or `TRUSTED_PROXIES`) names your reverse proxy, which tells GearCargo which address
  was used ([§9](#9-reverse-proxy-setup)).
- **Passkeys belong to one address: the first one in `CSRF_TRUSTED_ORIGINS`** (here the admin address). Two
  allowed addresses do not make two passkey sites. On the other address people sign in with their password
  and, if they turned it on, their two-factor code.
- On a running installation, keep the first address and the order as they are. Changing the first address
  makes existing passkeys unusable there; each person then has to sign in another way and add a passkey
  again, so make sure another sign-in method works before such a change.

With this configured:
- **Admins can only log in** on the admin domain
- **Regular users can only log in** on the user domain
- **First admin registration** is only accepted on the admin domain
- Attempting to log in on the wrong domain returns an access denied error

**If you use a single domain**, leave both empty:

```env
ADMIN_DOMAIN=
USER_DOMAIN=
```

---

### 4.4 User / Group IDs (Important for Synology / NAS)

Nothing to configure for the data volumes, on Synology or anywhere else. The image starts as root under s6-overlay, re-owns the data directories ([§3](#3-create-data-directories)), and runs each service under its own user through `s6-setuidgid`: gunicorn, the scheduler and the OCR workers as `gearcargo` (UID 1000), PostgreSQL as `postgres`, Redis as `redis`. Volume ownership does not depend on your host UID/GID, and there is no `PUID`/`PGID` setting.

The push key and the backup passphrase are the exception. Compose mounts the `secrets/` folder read-only at `/run/secrets`, with the host owner and mode of its files (`setup.sh` writes `vapid_private_key` and `backup_passphrase` there with mode 600), and the app reads them as UID 1000. Compose starts without either file. Run with `sudo`, `setup.sh` hands `secrets/` to UID 1000 itself. Run as another user whose UID is not 1000, it says so: then run `sudo chown -R 1000:1000 secrets` and `docker compose restart gearcargo`; otherwise push notifications stay off, with no warning at startup, and system backups fail.

Do not add a `user:` line to the compose file. s6-overlay must start as root to drop each service to its own user; with a `user:` line the services cannot switch users and first-boot database setup fails.

---

### 4.5 Change the Default Port

The backend listens on port **5000** inside the container. To change the host port (e.g., if port 5000 is already in use):

```env
APP_PORT=8080
```

This maps `host:8080 → container:5000`. Update `APP_URL` and `CORS_ORIGINS` to match:

```env
APP_URL=https://yourdomain.com:8080
CORS_ORIGINS=https://yourdomain.com:8080
```

If you're using a **reverse proxy** (Nginx, Caddy, Traefik), the proxy handles the public port and you don't need to change `APP_PORT`. Just map the internal port:

```env
APP_PORT=5000
APP_URL=https://yourdomain.com    # no port — proxy handles 443→5000
CORS_ORIGINS=https://yourdomain.com
```

---

### 4.6 Email (SMTP)

Email is required for password resets and notifications. If you don't need email, set `MAIL_ENABLED=false` and skip this section.

**Gmail example:**

1. Enable 2-Factor Authentication on your Google account
2. Generate an App Password: https://myaccount.google.com/apppasswords
3. Configure:

```env
MAIL_ENABLED=true
MAIL_SERVER=smtp.gmail.com
MAIL_PORT=587
MAIL_USE_TLS=true
MAIL_USERNAME=yourname@gmail.com
MAIL_PASSWORD=abcd-efgh-ijkl-mnop    # 16-char App Password, NOT your Google password
MAIL_DEFAULT_SENDER=GearCargo <yourname@gmail.com>
```

**Other SMTP providers:**

| Provider | Server | Port | TLS |
|----------|--------|------|-----|
| Gmail | smtp.gmail.com | 587 | true |
| Outlook/Hotmail | smtp.office365.com | 587 | true |
| Yahoo | smtp.mail.yahoo.com | 587 | true |
| Mailgun | smtp.mailgun.org | 587 | true |
| SendGrid | smtp.sendgrid.net | 587 | true |

---

### 4.7 Push Notifications (VAPID Keys)

Push notifications require VAPID (Voluntary Application Server Identification) keys. Generate them once:

```bash
# Method 1: npx (recommended — always produces the correct format)
npx web-push generate-vapid-keys

# Method 2: Python
pip install py-vapid
python3 -c "
from py_vapid import Vapid
from cryptography.hazmat.primitives.serialization import (
    Encoding, PublicFormat, PrivateFormat, NoEncryption
)
import base64
v = Vapid()
v.generate_keys()
# Private: raw 32-byte scalar in URL-safe base64 (accepted by pywebpush)
priv = base64.urlsafe_b64encode(
    v._private_key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
).rstrip(b'=').decode()
# Public: uncompressed P-256 point (65 bytes) in URL-safe base64 (required by browser)
pub = base64.urlsafe_b64encode(
    v._private_key.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
).rstrip(b'=').decode()
print('VAPID_PUBLIC_KEY=' + pub)
print('VAPID_PRIVATE_KEY=' + priv)
"
```

Paste the keys into your `.env`:

```env
VAPID_PUBLIC_KEY=BNxG3...your-public-key
VAPID_PRIVATE_KEY=abc123...your-private-key
VAPID_SUBJECT=mailto:yourname@gmail.com
```

> **Note:** If you don't need push notifications (reminders, service alerts), leave these empty. The app will work without them — push features will just be unavailable.

---

### 4.8 Admin Account Bootstrap

The first user to register becomes the admin. After the admin exists, public registration is permanently disabled (only admins can invite new users).

**Option A — Auto-create via environment (recommended):**

Set these in `.env` before the first start:

```env
ADMIN_EMAIL=admin@yourdomain.com
ADMIN_USERNAME=admin
ADMIN_PASSWORD=a-temporary-password-of-12-or-more-characters
```

Both Compose files pass these values to the container. The account is created once, at a start that finds no account in the database, and has to change the password at its first sign-in. A password shorter than 12 characters creates no account (the log says so). Leaving the values out keeps Option B.

> **Security:** Remove `ADMIN_PASSWORD` from `.env` after the first successful login. The account is already created in the database — the env var is no longer needed.

**Option B — Register via the web UI:**

1. Open the app in your browser
2. Click "Sign Up"
3. The first account that registers becomes admin
4. After that, registration closes automatically

If `ADMIN_DOMAIN` is configured, you **must** register from the admin domain URL, through the reverse proxy
GearCargo trusts ([§9](#9-reverse-proxy-setup)); a request that reaches the app port directly is refused,
because its client chooses the host it claims. Without such a proxy, use Option A.

---

## 5. Login to GitHub Container Registry

The GearCargo image is hosted on GitHub Container Registry (GHCR). If the repository is private, you need a Personal Access Token to pull it.

1. Go to https://github.com/settings/tokens
2. Create a new token (classic) with `read:packages` scope
3. Login:

```bash
echo "ghp_YOUR_TOKEN_HERE" | docker login ghcr.io -u YOUR_GITHUB_USERNAME --password-stdin
```

> **If the repository is public**, you can skip this step — `docker compose pull` will work without authentication.

---

## 6. Start the Application

```bash
cd ~/gearcargo

# Pull the latest images
docker compose pull

# Start all services
docker compose up -d
```

This starts one container, `gearcargo`, which runs PostgreSQL 16, Redis 7, the application (Flask +
Gunicorn), the scheduler and the backup jobs. At each start it:
1. Waits until its database accepts queries
2. Applies pending database schema updates (with a dump first, see [§10](#10-updating-to-a-new-version))
3. Starts the Gunicorn web server

---

## 7. Verify the Deployment

Wait about 60-90 seconds for the health checks to pass, then:

```bash
# Check the container is healthy
docker compose ps

# Expected output (abridged):
# NAME        IMAGE                                STATUS
# gearcargo   ghcr.io/aiulian25/gearcargo:latest   Up 2 minutes (healthy)
```

Test the health endpoint:

```bash
curl http://localhost:5000/health
```

Check the logs for any errors:

```bash
docker compose logs gearcargo
```

A successful startup includes:

```
[migrate] Waiting for database to accept queries (127.0.0.1:5432)...
[migrate] Database ready (accepting queries, not in recovery).
[migrate] Recovering any interrupted restore before schema changes ...
[migrate] Running flask db upgrade ...
[migrate] Database setup complete.
... [INFO] Booting worker with pid: ...
```

---

## 8. Post-Install Steps

1. **Open the app** at your `APP_URL`. Sign-in needs its `https://` address, or `http://localhost:<APP_PORT>` on the host itself if that origin is trusted ([§4.2](#42-application-settings)).
2. **Create your admin account** (register first, or it was auto-created via env vars)
3. **Remove `ADMIN_PASSWORD`** from `.env` if you used auto-bootstrap
4. **Add your first vehicle** and start tracking
5. **Set up an HTTPS reverse proxy** if you have not yet (see next section): other devices can sign in only over HTTPS.

---

## 9. Reverse Proxy Setup

For production use with HTTPS, put a reverse proxy in front of GearCargo.

The app answers with a few synchronous workers and gives each request up to 360 seconds, so a client
that sends its request slowly holds a worker that long. An instance reachable from the internet belongs
behind a proxy that buffers requests (Caddy and nginx do by default), with `APP_BIND_IP=127.0.0.1` so the
port is reachable only through it.

Then tell GearCargo which proxy may report the visitor's address, or every visitor counts as the proxy
(shared rate limits, one IP block for everyone). For a proxy on this host that reaches `127.0.0.1:5000`
(the examples below), set `TRUSTED_PROXY_COUNT=1` with `APP_BIND_IP=127.0.0.1`, as `setup.sh` does. For a
proxy container or another machine, set `TRUSTED_PROXIES` to its address or network.

**Caddy (simplest — auto HTTPS):**

```
car.yourdomain.com {
    reverse_proxy localhost:5000
}
```

**Nginx:**

```nginx
server {
    listen 443 ssl http2;
    server_name car.yourdomain.com;

    ssl_certificate     /etc/letsencrypt/live/car.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/car.yourdomain.com/privkey.pem;

    client_max_body_size 200m;

    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
    }
}
```

> **Important:** For domain-based access control GearCargo reads the host from the `Host` header, or from `X-Forwarded-Host` when the request comes from a proxy named in `TRUSTED_PROXY_COUNT` or `TRUSTED_PROXIES` (above); from anyone else that header is ignored. Your reverse proxy **must** set both itself, so a visitor cannot choose them: Caddy does this automatically; for Nginx keep the `proxy_set_header Host $host;` and `proxy_set_header X-Forwarded-Host $host;` lines. With `ADMIN_DOMAIN` set, the first registration is accepted only through such a trusted proxy.

**Two-domain setup** (admin + user):

```nginx
# Admin domain
server {
    listen 443 ssl http2;
    server_name admin.yourdomain.com;
    # ... same SSL/proxy config as above ...
    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        # ... other headers ...
    }
}

# User domain
server {
    listen 443 ssl http2;
    server_name car.yourdomain.com;
    # ... same config, same proxy_pass target ...
}
```

Both domains point to the same backend — the app uses the Host header to enforce access policies.

**Caching:** calendar feed links (`/api/calendar/feed/…`) are answered with `Cache-Control: private, no-store`,
so a cache in front of GearCargo that follows the origin keeps no copy of a feed. Do not override that header for
this path in a proxy or CDN (for example nginx `proxy_ignore_headers Cache-Control`): the cache would then
keep serving a feed link after it is revoked.

The widget endpoints (`/api/widget/v1/…`) are answered with `Cache-Control: private, no-store` and
`Vary: X-API-Key`. Caches do not treat `X-API-Key` as a credential, so a cache that kept a widget answer would
hand one account's vehicles to any caller of the same URL, with another key or with none. Do not override these
headers for this path. A cache that must ignore `Cache-Control` should bypass `/api/widget/` altogether: it
would otherwise keep a copy per key and go on serving it after the key is revoked.

---

## 10. Updating to a New Version

```bash
cd ~/gearcargo

# Pull the new image
docker compose pull

# Recreate the container with the new image
docker compose up -d --force-recreate

# Check logs for schema-update output
docker compose logs -f gearcargo
```

`:latest` is the newest release; pushes to the main branch publish `:main` instead. To stay on one version,
use its tag (for example `ghcr.io/aiulian25/gearcargo:1.11.1`) in `docker-compose.yml`.

The entrypoint automatically applies database schema updates on every startup, so changes land seamlessly.

The image has one entrypoint, `/usr/local/bin/gearcargo-entrypoint.sh`, which starts the supervised services (migrations first, then the web server). The older standalone script `/app/docker-entrypoint.sh` is no longer in the image. A deployment that overrides `entrypoint:` or `command:` to call it must drop the override; nothing in the supplied Compose files uses it.

When updates are pending on an existing database, it first writes a dump of it to
`volumes/backups/pre-migration/pre-migration-<UTC time>-<previous revision>.dump` (PostgreSQL custom
format, owner-only) and keeps the newest three. With system-backup encryption on (`BACKUP_PASSPHRASE_FILE`,
see [docs/BACKUP_ENCRYPTION.md](docs/BACKUP_ENCRYPTION.md)), it is kept only encrypted with that
passphrase, as `….dump.tar.gz.gcb`. That dump is the way back from an update. Restore it while the new
version is still running (the previous image refuses a database the update has changed), then put the
previous release's version tag in `docker-compose.yml` and recreate the container.

An encrypted dump needs unpacking first. This writes the plain `.dump` next to it; delete that after the
restore:

```bash
docker compose exec -u gearcargo gearcargo sh -c 'cd /app/volumes/backups/pre-migration && python /app/backup_crypto.py decrypt --passphrase-file "$BACKUP_PASSPHRASE_FILE" --input "$1" --output restore.tar.gz && tar -xzf restore.tar.gz && rm restore.tar.gz' sh <dump file>.dump.tar.gz.gcb
```

Then restore the `.dump`:

```bash
docker compose exec gearcargo sh -c 'pg_restore --single-transaction --clean --if-exists --dbname="$DATABASE_URL" /app/volumes/backups/pre-migration/<dump file>.dump'
```

The restore replaces every table in the dump; a table the update added stays, so drop it before updating
again. If the dump fails, for example on a full disk, the update stops before changing anything and the
new version does not start until there is room. `PRE_MIGRATION_DUMP=false` in `.env` skips it.

---

## 11. Backup & Restore

**Manual backup:**

```bash
# Database dump (PostgreSQL custom format)
docker compose exec -T gearcargo sh -c 'pg_dump --format=custom "$DATABASE_URL"' > gearcargo_$(date +%Y%m%d).dump

# Volumes (attachments, uploads)
tar czf volumes_$(date +%Y%m%d).tar.gz volumes/attachments volumes/uploads volumes/logs
```

**Manual restore** (the container stays running: its database lives inside it):

```bash
# Restore database: copy the dump into volumes/backups/ first
docker compose exec gearcargo sh -c 'pg_restore --single-transaction --clean --if-exists --dbname="$DATABASE_URL" /app/volumes/backups/gearcargo_20260320.dump'

# Restore volumes
tar xzf volumes_20260320.tar.gz

# Restart so the app starts from the restored data
docker compose restart gearcargo
```

> GearCargo also has a built-in backup feature accessible from the admin panel (Settings → Backups), which saves backups to the `volumes/backups` directory.

---

## 12. Troubleshooting

### Container keeps restarting

```bash
docker compose logs gearcargo --tail 50
```

**Common errors:**

| Error | Cause | Fix |
|-------|-------|-----|
| `Read-only file system: '/app/volumes/logs'` | Missing logs volume mount | Add `./volumes/logs:/app/volumes/logs` to compose volumes |
| `Permission denied: 'security_audit.log'` | Wrong ownership on volumes | `sudo chown -R 1000:1000 volumes/logs` |
| `Connection refused` to database | DB not ready yet | Wait — the start retries for two minutes |
| `FATAL: password authentication failed` | `DB_PASSWORD` differs from the one the database was created with | Put the original `DB_PASSWORD` back in `.env`. Only on a new install with no data: delete `volumes/pgdata` and restart to re-initialize |
| `NanoCPUs can not be set, as your kernel does not support CPU CFS scheduler` | Synology/older kernels lack CFS | Remove all `deploy:` resource limit blocks from compose |

### Redis health check fails

Redis runs inside the `gearcargo` container as the `redis` user, and the compose file already grants the capabilities it needs; there is no separate `redis` service to change. Its messages are in the container log:

```bash
docker compose logs gearcargo --tail 50
```

`Can't open the append-only file ...: Permission denied` means files under `./volumes/redis` were re-owned on the host; each start re-owns only that top-level directory. Re-own them from inside the container, then restart:

```bash
docker compose exec gearcargo chown -R redis:redis /data
docker compose restart gearcargo
```

### Can't connect from browser

1. Check the container is healthy: `docker compose ps`
2. Check the port is open: `curl http://localhost:5000/health`
3. Check firewall allows the port: `sudo ufw status` or `sudo iptables -L`
4. If behind a reverse proxy, check proxy logs and ensure `X-Forwarded-Host` is passed

### Wrong domain — "Access denied"

If domain-based access control is enabled and you get "Access denied for this domain":
- Admins must use the `ADMIN_DOMAIN` URL
- Regular users must use the `USER_DOMAIN` URL
- Check your reverse proxy is passing the correct `Host` / `X-Forwarded-Host` header; `X-Forwarded-Host` counts only from a proxy named in `TRUSTED_PROXY_COUNT` or `TRUSTED_PROXIES`

---

## 13. Platform-Specific Notes

### Synology DSM (Container Manager / SSH)

On Synology models with an Intel or AMD processor the **standard single-container
`docker-compose.yml` works as-is** —
just set `APP_PORT=5050` in `.env` (DSM uses 5000/5001). The single image starts
as root and drops each service to its own user, so it fixes volume ownership
automatically (no PUID/PGID juggling), and it carries no hard resource limits
(Synology kernels lack the CPU CFS scheduler).

| File | Purpose |
|------|---------|
| `docker-compose.yml` | The standard single-image compose (extract via the image `install`, or copy from the repo). Set `APP_PORT=5050`. |
| `.env` | Copy from `.env.example`; or let `setup.sh` generate all secrets. |

#### Quick Path — Container Manager UI

1. **Create a project** in Container Manager → Project → Create
2. Paste the contents of `docker-compose.yml`
3. Add environment variables from your `.env` (set `APP_PORT=5050`; generate secrets — see §4)
4. Deploy

#### Full Path — SSH

1. **SSH into your Synology:**
   ```bash
   ssh -p 401 youruser@synology-ip
   ```
   > If you hit "Too many authentication failures", force password auth:
   > `ssh -o PreferredAuthentications=password -o PubkeyAuthentication=no -p 401 youruser@synology-ip`

2. **Docker requires `sudo`** on Synology DSM. Ensure the PATH includes `/usr/local/bin`:
   ```bash
   export PATH=/usr/local/bin:$PATH
   sudo docker --version
   sudo docker compose version
   ```

3. **Create the project directory and volumes:**
   ```bash
   sudo mkdir -p /volume1/docker/gearcargo/volumes/{pgdata,redis,attachments,backups,uploads,logs,geoip}
   ```
   (The single container runs as root and drops each service to its own user, so
   you don't need to pre-set ownership yourself.)

4. **Get the install files from the image** (single container; `setup.sh` creates
   the dirs above too):
   ```bash
   cd /volume1/docker/gearcargo
   sudo docker run --rm ghcr.io/aiulian25/gearcargo:latest install > gearcargo-install.sh
   sudo sh gearcargo-install.sh    # writes docker-compose.yml, .env.example, setup.sh
   ```
   > If Docker CLI isn't handy, download the files on your PC and upload via DSM File Station.

5. **Configure `.env`** — run `sudo ./setup.sh` to generate all secrets (it hands `secrets/` to
   UID 1000, the app's user; see [§4.4](#44-user--group-ids-important-for-synology--nas)), **or** copy
   `.env.example` to `.env` and edit it. Set `APP_PORT=5050` (DSM uses 5000/5001) and
   point `APP_URL` / `CORS_ORIGINS` at your Synology. See [Section 4](#4-configure-environment-variables):
   ```bash
   sudo nano .env
   ```

6. **Login to GHCR** (or see [Section 5](#5-login-to-github-container-registry)):
   ```bash
   echo "YOUR_GITHUB_TOKEN" | sudo docker login ghcr.io -u YOUR_GITHUB_USERNAME --password-stdin
   ```

7. **Start:**
   ```bash
   cd /volume1/docker/gearcargo
   sudo docker compose pull
   sudo docker compose up -d
   ```

8. **Verify** (wait ~60 seconds for health checks):
    ```bash
    sudo docker compose ps
    curl http://localhost:5050/health
    ```

#### Synology-Specific Gotchas

| Issue | Detail |
|-------|--------|
| **`sudo` required** | Docker commands need `sudo` on DSM. The admin user is not in the docker group. |
| **SCP / SFTP unavailable** | DSM's SSH subsystem often doesn't support SCP. Use **DSM File Station** to upload files, or pipe via SSH: `cat file.yml \| ssh synology "sudo tee /path/file.yml > /dev/null"` |
| **PORT 5000/5001 in use** | DSM uses ports 5000 (HTTP) and 5001 (HTTPS). The Synology compose defaults to `5050`. |
| **PATH doesn't include docker** | Run `export PATH=/usr/local/bin:$PATH` before docker commands, or add it to your shell profile. |
| **Volume paths** | Use `/volume1/docker/gearcargo/...` (or `/volume2/...` depending on your storage pool). |

### Portainer

1. Go to **Stacks → Add stack**
2. Paste the compose file contents
3. Add environment variables in the **Environment variables** section (same as `.env`)
4. Volume paths use absolute host paths — adjust to your system

### Oracle Cloud (Free Tier)

Use an AMD64 instance (VM.Standard.E2.1.Micro — free tier), where the image works natively.

Firewall: Oracle Cloud has both **iptables** and a **VCN Security List**. You must open the port in both:

```bash
# iptables
sudo iptables -I INPUT -p tcp --dport 5000 -j ACCEPT
sudo netfilter-persistent save

# VCN: Oracle Cloud Console → Networking → VCN → Security Lists → Add Ingress Rule
```

---

## 14. Complete .env Reference

Every environment variable the application reads, with its default value:

| Variable | Default | Description |
|----------|---------|-------------|
| **Application** | | |
| `APP_URL` | `http://localhost:5000` | Public URL (used in emails, CORS) |
| `APP_PORT` | `5000` | Host port mapping |
| `FLASK_ENV` | `production` | Flask environment |
| `DEFAULT_THEME` | `dark` | Theme a new account starts with (`dark` or `light`; anything else means `dark`). Existing accounts keep theirs |
| **Secrets** | | |
| `SECRET_KEY` | *(must set)* | Flask session signing key |
| `JWT_SECRET_KEY` | *(must set)* | JWT token signing key |
| `WTF_CSRF_SECRET_KEY` | *(must set)* | CSRF protection key |
| `ENCRYPTION_KEY` | *(must set)* | Data-at-rest encryption key |
| `DB_PASSWORD` | *(must set)* | PostgreSQL password |
| `REDIS_PASSWORD` | *(must set)* | Redis password |
| **Security** | | |
| `ADMIN_DOMAIN` | *(empty)* | Domain restricted to admin logins |
| `USER_DOMAIN` | *(empty)* | Domain restricted to user logins |
| `CORS_ORIGINS` | `http://localhost:5000` | Allowed CORS origins (comma-separated) |
| `SESSION_COOKIE_SECURE` | `true` (set by both compose files) | Secure flag on the sign-in cookies. The compose files set it, so a `.env` value has no effect; see [4.2](#42-application-settings) |
| `SESSION_COOKIE_SAMESITE` | `Strict` (set by both compose files) | No effect: Flask-Talisman sets the session cookie to `Lax`, and sign-in cookies are always `Strict` |
| `RATELIMIT_DEFAULT` | `200 per day` | Global rate limit |
| `JWT_ACCESS_TOKEN_EXPIRES` | `3600` | Access token lifetime (seconds) |
| `JWT_REFRESH_TOKEN_EXPIRES` | `2592000` | Refresh token lifetime (seconds, default: 30 days) |
| **Email** | | |
| `MAIL_ENABLED` | `false` | Enable email features |
| `MAIL_SERVER` | `smtp.gmail.com` | SMTP server hostname |
| `MAIL_PORT` | `587` | SMTP port |
| `MAIL_USE_TLS` | `true` | Use STARTTLS |
| `MAIL_USERNAME` | *(empty)* | SMTP username |
| `MAIL_PASSWORD` | *(empty)* | SMTP password / app password |
| `MAIL_DEFAULT_SENDER` | `noreply@gearcargo.local` | From address |
| **Push Notifications** | | |
| `VAPID_PUBLIC_KEY` | *(empty)* | VAPID public key |
| `VAPID_PRIVATE_KEY` | *(empty)* | VAPID private key |
| `VAPID_SUBJECT` | `mailto:admin@gearcargo.local` | VAPID subject (email URI) |
| **Update check (optional)** | | |
| `UPDATE_CHECK_ENABLED` | `false` | Opt-in: check GitHub for a newer release and surface it in-app (useful for version-pinned deployments). Contacts api.github.com only; off by default. |
| `UPDATE_CHECK_REPO` | `aiulian25/GearCargo` | Repo to check releases for |
| **Admin Bootstrap** | | |
| `ADMIN_EMAIL` | *(empty)* | Auto-create admin with this email |
| `ADMIN_USERNAME` | `admin` | Admin username |
| `ADMIN_PASSWORD` | *(empty)* | Temporary admin password, 12 characters or more (remove after first login) |
| **Docker** | | |
| `GUNICORN_WORKERS` | `(CPU × 2) + 1` | Number of web server workers |

---

## 15. Single-Image / All-in-One Deployment

GearCargo runs as **one container** that bundles PostgreSQL 16, Redis 7, the
app (gunicorn) and the scheduled backups together, supervised by
[s6-overlay](https://github.com/just-containers/s6-overlay). This is the simplest
setup to operate — one image, one container, one thing to update.

Only port `5000` is published. PostgreSQL and Redis bind to `127.0.0.1` **inside**
the container and are never exposed to the network.

> **Trade-off:** consolidating into one container reduces process isolation
> between the app, database and Redis. For a single-tenant, self-hosted app
> behind a reverse proxy this is a reasonable, deliberate trade-off (see
> [container and processing boundaries](docs/SECURITY_AND_PRIVACY.md#container-and-processing-boundaries)).
> If you require strict service isolation, run PostgreSQL/Redis as separate
> containers of your own and point `DATABASE_URL` / `REDIS_URL` at them
> (dual-mode) — the app image stays the same.

### 15.1 Fresh install

The easiest path is the [README "Install in 3 steps"](README.md#install-in-3-steps)
(`docker run --rm …/gearcargo:latest install` → `./setup.sh`). Equivalent manual steps:

```bash
mkdir -p ~/gearcargo && cd ~/gearcargo

# Get the install files from the image (no repo access needed)
docker run --rm ghcr.io/aiulian25/gearcargo:latest install > gearcargo-install.sh
sh gearcargo-install.sh        # writes docker-compose.yml, .env.example, setup.sh

cp .env.example .env && chmod 600 .env && nano .env    # or run ./setup.sh to generate everything
mkdir -p secrets && nano secrets/vapid_private_key   # setup.sh does this for you

docker compose up -d
docker compose logs -f
```

Data lives under `./volumes/`:

| Host path | Purpose |
|-----------|---------|
| `./volumes/pgdata` | Embedded PostgreSQL data |
| `./volumes/redis` | Embedded Redis (ephemeral) |
| `./volumes/attachments`, `./volumes/uploads`, `./volumes/backups`, `./volumes/logs` | Attachments, uploads, backups and logs |

**Recommended host resources:** ~2 GB RAM (one container runs PostgreSQL + Redis +
4 gunicorn workers + cron). Tune with `PG_SHARED_BUFFERS`, `REDIS_MAXMEMORY`,
`GUNICORN_WORKERS` in `.env`.

**Database roles:** the app signs in with the role from `DATABASE_URL`, an ordinary
role that owns its database and may create databases (system restore checks an
upload in a temporary one); it is not a superuser. The superuser is `postgres`; it
has no password and is reached only through the container's postgres account:

```bash
docker compose exec -u postgres gearcargo psql -h /tmp -d gearcargo
```

A database created by an earlier version, where the app's role was the superuser,
is switched over once at the first start of this version (`[postgres-setup]` lines
in the log); `DATABASE_URL` stays as it is.

### 15.2 Dual-mode (external database / Redis)

The same image also works with an **external** PostgreSQL or Redis. When the container
receives a URL whose host is not the container itself, the matching embedded server stays
dormant automatically.

**Putting these URLs in `.env` is not enough.** The supplied Compose files build the three
URLs themselves and always point them at the embedded servers, so a `DATABASE_URL` or
`REDIS_URL` line in `.env` never reaches the container. Opt in with a second Compose file
that replaces them. Create only the file (or files) for the store you are moving.

`docker-compose.external-db.yml`, for an external PostgreSQL:

<!-- external-db-override -->
```yaml
services:
  gearcargo:
    environment:
      DATABASE_URL: ${DATABASE_URL:?set DATABASE_URL in .env}
```

`docker-compose.external-redis.yml`, for an external Redis. GearCargo uses two Redis
databases, so both URLs are needed (the same server, databases 0 and 1):

<!-- external-redis-override -->
```yaml
services:
  gearcargo:
    environment:
      REDIS_URL: ${REDIS_URL:?set REDIS_URL in .env}
      RATELIMIT_STORAGE_URL: ${RATELIMIT_STORAGE_URL:?set RATELIMIT_STORAGE_URL in .env}
```

Then set the values in `.env`:

```env
DATABASE_URL=postgresql://user:pass@db.internal:5432/gearcargo
REDIS_URL=redis://:pass@redis.internal:6379/0
RATELIMIT_STORAGE_URL=redis://:pass@redis.internal:6379/1
```

and name the files on every `docker compose` command, the standard file first:

```bash
docker compose -f docker-compose.yml -f docker-compose.external-db.yml -f docker-compose.external-redis.yml up -d
```

Before the first start, check where the container will connect. This prints the three
URLs with their passwords hidden:

```bash
docker compose -f docker-compose.yml -f docker-compose.external-db.yml -f docker-compose.external-redis.yml config | grep -E '(DATABASE|REDIS|RATELIMIT_STORAGE)_URL' | sed -E 's#//[^@/]*@#//***@#'
```

Without the extra files nothing changes: the embedded servers are used, as before.
Choosing another store does not move data. An installation started on a new, empty
database shows no accounts, records or passkeys: restore a system backup into the new
database first, and keep the same `ENCRYPTION_KEY` and secrets. Sessions, sign-in
challenges and rate-limit counters live in Redis and simply start again.

You can also force the mode explicitly with `EMBEDDED_DB=false` / `EMBEDDED_REDIS=false`.
Give the app an ordinary role that owns its database, with `CREATEDB` for system
restore; it needs no superuser rights. The external server must be PostgreSQL 16, the
version the image bundles and tests: the image's `pg_dump` 16 cannot dump a newer server,
so system backups and the pre-migration dump ([§10](#10-updating-to-a-new-version)) would fail.

### 15.3 Backups

Scheduled `pg_dump` + attachments/uploads archives run inside the container (daily
03:00, weekly Sun 03:30 UTC) and land in `./volumes/backups/system/` — the format
the in-app Backup page restores from. Disable with `BACKUP_ENABLED=false`. Run one on demand:

```bash
docker compose exec gearcargo /etc/gearcargo/scripts/run-backup.sh manual
```

While it runs, a backup needs free space in `./volumes/backups` for a copy of all
attachments and uploads plus the finished archive; it uses no memory for them. When a
scheduled backup still fails after its last retry, every administrator gets a push
notice.

These archives are on the same disk as the data. To keep a second copy on a NAS
share or another disk, mount it into the container and set `BACKUP_MIRROR_FOLDER`;
see [Backup mirror](docs/BACKUP_MIRROR.md). An archive on the server or in the
mirror is restored without an upload:

```bash
docker compose exec -u gearcargo gearcargo flask restore-system-archive <path inside the container>
```

### 15.4 Updating

```bash
docker compose pull      # (dev/build: docker compose -f docker-compose.dev.yml build)
docker compose up -d
```

PostgreSQL is pinned to **major version 16**. Do not bind-mount a data directory
from a different PostgreSQL major version — use dump/restore instead.
