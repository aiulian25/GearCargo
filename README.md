# GearCargo

A comprehensive vehicle management Progressive Web App (PWA) for tracking fuel consumption, services, repairs, insurance, taxes, and all vehicle-related expenses.

## Screenshots

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/vehicle-detail.png" alt="Vehicle overview"><br><sub><b>Vehicle overview</b></sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/expenses.png" alt="Expenses — breakdown and charts"><br><sub><b>Expenses</b> — category breakdown &amp; charts</sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/vehicle-health.png" alt="Vehicle health"><br><sub><b>Vehicle health</b></sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/consumables.png" alt="Consumables tracking"><br><sub><b>Consumables tracking</b></sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/reminders.png" alt="Reminders"><br><sub><b>Reminders</b></sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/calendar.png" alt="Calendar"><br><sub><b>Calendar</b></sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/fuel-add.png" alt="Log a fuel entry"><br><sub><b>Log fuel</b></sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/vehicle-add.png" alt="Add a vehicle"><br><sub><b>Add a vehicle</b></sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/settings.png" alt="Settings"><br><sub><b>Settings</b></sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/profile.png" alt="Profile"><br><sub><b>Profile</b></sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/login.png" alt="Sign in"><br><sub><b>Sign in</b></sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/register.png" alt="Create account"><br><sub><b>Create account</b></sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/change-password.png" alt="Change password"><br><sub><b>Change password</b></sub></td>
  </tr>
</table>

> Screens shown with demo data on the dark theme. A matching light theme is built in.

---

## Contents

- [Screenshots](#screenshots)
- [Features](#features)
- [Quick Start](#quick-start-recommended-method)
- [Deployment Options](#deployment-options)
- [Credential Generation](#credential-generation)
- [Admin User Setup](#admin-user-setup)
- [Configuration Reference](#configuration-reference)
- [Backup & Restore](#backup--restore)
- [Tech Stack](#tech-stack)
- [API Documentation](#api-documentation)
- [Project Structure](#project-structure)
- [Updating](#updating)
- [Troubleshooting](#troubleshooting)
- [Support](#support)

---

## Features

### Vehicle Management
- Multiple vehicle profiles with photos and detailed specs
- Track mileage, fuel type, engine size, transmission
- Vehicle timeline with all activities
- Archive/restore vehicles
- Drag-and-drop vehicle reordering on dashboard
- **Clickable stat cards** — tap any dashboard card (fuel cost, service, tax, insurance, parking, reminders) to navigate directly to the relevant expense tab
- **YTD expense cards** — Parking, Tax, and Insurance stat cards show year-to-date totals at a glance
- **Interactive expense charts** — click any month bar in the Expenses bar chart to instantly filter the donut chart to that month's category breakdown; click again or tap "Full Year" to reset

### Fuel Tracking
- Log fuel entries with automatic consumption calculation
- Track fuel costs and efficiency (L/100km or MPG)
- **Unit-aware fuel economy** — economy displayed in L/100km or MPG automatically based on per-vehicle distance/volume unit settings
- **Fuel price entry** — a new fill starts with an empty price that you type in; the price is filled in for you when you edit an entry or review a scanned receipt
- Price comparison by station
- Full tank vs partial fill tracking
- Station location and address storage

### Service & Repair Logs
- Scheduled service tracking (oil changes, filters, etc.)
- Repair history with warranty tracking
- **Warranty date tracking** — record warranty expiry dates for services and repairs
- Parts and labor cost breakdown
- Service provider/shop information
- Mileage-based service intervals
- **Consumables tracking** — log wear items (tyres, brake pads, battery, filters, wipers) with brand, install date/odometer, cost and quantity; mileage-based wear estimates and "due" alerts

### Insurance Management
- Track multiple insurance policies per vehicle
- Policy expiration alerts
- Coverage details and premium tracking
- Document attachment support

### Tax & Registration
- Vehicle tax payment tracking
- Registration renewal reminders
- Road tax calculations
- MOT/inspection tracking

### Parking & Tolls
- Parking expense logging
- Toll payment tracking
- Location-based entries

### Smart Reminders
- Date-based reminders (insurance renewal, tax due)
- Mileage-based reminders (service intervals)
- Push notifications (browser & mobile)
- Email notifications
- Calendar integration (CalDAV - Nextcloud, Baikal, Radicale and other CalDAV servers; Google Calendar through the subscription link)
- Reminder screens in English, Spanish and Romanian; a reminder's own title and notes are shown and sent as you typed them

### Calendar & Navigation
- Interactive calendar with every dated vehicle record: fuel, charging, services, repairs, taxes, parking, consumables, insurance start and expiry, reminders, to-dos and workshop visits
- **Clickable calendar entries** — click any day entry to open that record
- Color-coded entries by type, each with its own filter
- CalDAV sync support (Nextcloud, Baikal, Radicale, generic CalDAV)

### Analytics & Reports
- Cost breakdown by category (fuel, service, repairs, insurance, tax)
- Monthly/yearly expense reports
- PDF report generation: summary and per-category tables with totals, in English
- Interactive expense chart with drill-down
- Fuel efficiency trends
- Cost per kilometer/mile analysis
- **Shareable report links** — generate a read-only report link to share with a garage or family member; links carry opaque bearer tokens, expire, and can be revoked (anyone with the link can view it; downloaded copies cannot be revoked)

### Checklists & Alerts
- **Seasonal checklists** — winter, summer, pre-purchase and inspection checklists that take your own items
- **Vehicle alerts** — rule-based notices for upcoming service, insurance and tax deadlines and for high fuel use

### Attachments & Documents
- Attach receipts, invoices, documents to any entry
- Image preview and gallery view
- PDF document support
- **[Download and share clean copies](docs/ATTACHMENT_EXPORTS.md)** — open a receipt or document and use the buttons below it. GearCargo removes embedded metadata and gives the copy a generic filename. On supported devices, **Share file** sends only the attachment, without a link to GearCargo.
- Organized by vehicle and entry type
- **OCR text extraction** — receipt photos and PDFs are scanned in the background with Tesseract (illumination normalisation, adaptive binarisation, confidence-filtered words); click the scan icon in the viewer to review the text, and find documents by it in search
- **OCR badge on thumbnails** — attachment cards display a badge when text has been successfully extracted
- **Re-scan button** — retry OCR for blurry or rotated images via the attachment viewer
- **OCR concurrency limit** — image decoding, OCR and PDF text extraction share up to two slots; the durable OCR queue defaults to at most 100 active attachments. This limit requires the shared database/media and supported locking configuration described in [OCR capacity and recovery](docs/OCR_QUEUE.md#capacity-and-recovery). Queued scans recover after restart; exhausted retries and queue overflow show a saved-file status with a manual retry. See [OCR operations](docs/OCR_QUEUE.md).

### To-Do Lists
- Vehicle-specific task lists
- Priority levels and due dates
- Completion tracking

### Security and Privacy

These controls describe this source tree, not a security certification or a
promise about every deployed image. See the [implementation, tests and limits](docs/SECURITY_AND_PRIVACY.md)
for each area, including the [upgrade boundary](docs/SECURITY_AND_PRIVACY.md#upgrade-boundary).

- **Account protection** — bcrypt password hashes, optional TOTP/backup codes,
  failed-login lockouts and IP/device rules that lift themselves after an hour.
  Password-breach checks send a hash prefix to Have I Been Pwned and fail open
  if that service is unavailable.
- **Passkeys** — optional WebAuthn sign-in using the device's own lock. A passkey
  must verify the person, so one satisfies both steps and no code is asked
  afterwards. Adding one requires the password, plus a code while 2FA is on.
  Only public keys are stored, each bound to the hostname it was created for.
  Browsers keep passkeys per hostname, so a deployment reached by a
  bare IP address cannot offer them and says so.
- **Sessions and browser requests** — access/refresh token purpose checks,
  durable session revocation, optional single-device enforcement, rate limits
  and cookie-request CSRF checks. Session expiry follows the configured refresh
  lifetime; 48 hours is only the fallback for an invalid lifetime setting.
- **Transport and headers** — configure HTTPS at the reverse proxy, exact trusted
  browser origins and the actual proxy depth. Talisman headers do not encrypt a
  directly exposed HTTP port. See [network and proxy boundaries](docs/SECURITY_AND_PRIVACY.md#network-and-proxy-boundaries).
- **Links and media** — report shares use hashed opaque bearer tokens; calendar
  feeds use purpose-checked JWTs with 90-day expiry and revocation. Signed media
  URLs and public links can be used by anyone who obtains an unexpired valid URL.
- **Field and backup protection** — selected sensitive fields use Fernet
  (AES-128-CBC plus HMAC-SHA256). This does not encrypt the whole database or
  uploads. Backup artifact encryption is optional; JSON/ZIP/tar.gz files
  are unencrypted by default, and CSV exports remain unencrypted. See [backup protection](docs/BACKUP_ENCRYPTION.md).
- **Outbound services** — LAN/loopback CalDAV endpoints are allowed while the
  instance has a single account (`CALDAV_ALLOW_LOCAL_NETWORK` decides otherwise).
  URL checks reject certain dangerous literals/metadata destinations;
  they are not a private-network firewall or a complete DNS-rebinding defense.
- **Container boundary** — the bundled Compose root filesystem is writable.
  The supervisor starts as root and drops service privileges; capability
  restrictions and temporary storage do not make this a read-only deployment.
- **Notification email** — optional custom addresses require consent and
  verification. Consent records, an unsubscribe link and synchronous send-failure
  counters are provided; they do not establish legal compliance, immutable
  storage or confirmed delivery/bounce handling. See [email controls and limits](docs/SECURITY_AND_PRIVACY.md#notification-email).
- **Storage and deletion** — administrators can access deployment data. Browser
  offline storage, external services, logs and historical backups have separate
  retention boundaries. See [privacy and retention](docs/SECURITY_AND_PRIVACY.md#data-storage-access-and-retention).
- **Logs** — access logs omit capability values, while security-audit logs retain
  selected PII. Apply the [logging policy](#capability-safe-http-logs) at every proxy
  and collector, with restricted access and explicit retention.

### Data Management
- Automatic scheduled backups
- Manual backup/restore
- Export to external servers (HTTPS)
- **Second copy on your own disk or NAS** — every finished backup, personal and system, is copied to a folder you mount, checked, and kept in step with local retention; administrators are notified when it has failed for a day ([setup](docs/BACKUP_MIRROR.md))
- JSON and ZIP backup formats
- Import from backup files
- **LubeLogger import** — bring your vehicles, fuel, services, repairs, taxes, insurance and reminders across from LubeLogger. A repeating reminder is imported as a single reminder, and the import preview says how many
- Distance unit conversion on import (km ↔ miles)
- Attachment import linked to corresponding entries
- **Import deduplication** — prevents duplicate entries on re-import
- **Backup deduplication** — eliminates duplicate attachment files in ZIP exports
- **Configurable upload limit** — backup files up to 200 MB by default (adjustable via `MAX_UPLOAD_SIZE_MB`)
- **Bounded imports** — one backup or LubeLogger import takes up to 20,000 records and 20,000 archive files, a 16 MB backup data file and a 32 MB LubeLogger database, checked before the file is parsed

### Integrations
- **Gethomepage widget** — customapi widget with vehicle stats, service records, reminders
- API key authentication for external services
- Widget API endpoints for third-party dashboards
- CalDAV calendar sync (Nextcloud, Baikal, Radicale, generic CalDAV). Google Calendar accepts only its own sign-in for CalDAV, so use the subscription link (ICS) with it

### Mobile-First PWA
- Installable on any device (iOS, Android, Desktop), with iOS install guidance and opaque touch icons + splash screens
- Works offline with service workers — offline write queue with **background sync** that replays entries when connectivity returns, plus a sync status indicator
- In-app **update prompt** when a new version is available
- App shortcuts and **Share Target** — share a receipt photo straight into a new expense
- Push notifications (browser & mobile) with a permission-priming flow
- Touch-optimized compact UI
- Dark and light themes

### Internationalization
- Multi-language support (English, Romanian, Spanish)
- Customizable date formats
- Multiple currency support (EUR, GBP, USD, RON, etc.)
- Per-vehicle distance units (km/miles)
- Volume units (liters/gallons)

---

## Quick Start (Recommended Method)

### Prerequisites
- Docker & Docker Compose v2+
- Git
- 2GB RAM recommended (the single container runs the app + PostgreSQL + Redis)

GearCargo ships as **one** container — `ghcr.io/aiulian25/gearcargo:latest` —
bundling the app, PostgreSQL 16, Redis 7 and scheduled backups. Nothing to build.

### Install in 3 steps

```bash
mkdir -p ~/gearcargo && cd ~/gearcargo

# 1. Get the install files straight from the image (no repo access needed)
docker run --rm ghcr.io/aiulian25/gearcargo:latest install > gearcargo-install.sh
sh gearcargo-install.sh          # writes docker-compose.yml, .env.example, setup.sh

# 2. One guided step: generates every secret, creates ./volumes, starts the app
./setup.sh

# 3. Open the printed URL and create your admin account.
```

`setup.sh` asks only for the app port, your URL (it suggests `http://localhost:<port>` for the
port you chose) and whether a reverse proxy runs on this host;
it generates all secrets **inside the image** — including a valid Fernet
`ENCRYPTION_KEY` and VAPID push keys — so the host needs nothing but Docker.

Running it again on an installed folder changes nothing and starts the app. It
refuses, without writing anything, a folder that has `secrets/vapid_private_key`,
`secrets/backup_passphrase` or a database in `volumes/pgdata` but no `.env`:
new secrets could not read those. Put the installation's `.env` back, or move
those files away to start over ([DEPLOY.md](DEPLOY.md#2-download-the-compose-file)).

In the bundled configuration, only the app port is published; PostgreSQL and
Redis listen on `127.0.0.1` **inside** the container. Put a reverse proxy in front for HTTPS
(say "yes" to the proxy prompt to loopback-bind the port). Other devices can sign in only over
HTTPS. On this machine, `http://localhost:<APP_PORT>` also works when that exact address is your
`APP_URL` (while `CSRF_TRUSTED_ORIGINS` is empty) or an entry in `CSRF_TRUSTED_ORIGINS`; see
[Sign-in fails with "Login failed" or "Request verification failed"](#sign-in-fails-with-login-failed-or-request-verification-failed).
An installation made by an earlier `setup.sh` with another port kept `http://localhost:5000`; set
`APP_URL` and `CORS_ORIGINS` in `.env` to the address you open and run `docker compose up -d`.
No secret changes.

Client IP addresses (rate limits, IP blocks, audit log) come from `X-Forwarded-For`
only when you name the proxy; nothing is trusted by default. `setup.sh` writes
`TRUSTED_PROXY_COUNT=1` for a proxy on this host (with the port bound to `127.0.0.1`,
so only that proxy can reach it) and `0` otherwise. For a proxy in a Docker network,
on another machine or on Tailscale, put its address or network in `TRUSTED_PROXIES`.
Behind a CDN plus a proxy, also set `TRUSTED_PROXY_COUNT=2`. The former value `auto`
trusts nobody. A log `WARNING` names the setting when traffic contradicts it.

> **Prefer to do it by hand?** `cp .env.example .env && chmod 600 .env`, fill the `REQUIRED` block
> (see [Credential Generation](#credential-generation)), `mkdir -p secrets` and add
> your VAPID key, then `docker compose up -d`.
>
> **Custom port / Synology:** set `APP_PORT` in `.env` (e.g. `5050`) — no separate file.

### Build from source (for development)

```bash
git clone https://github.com/aiulian25/GearCargo.git gearcargo && cd gearcargo
./setup.sh                  # pulls :latest, writes .env and secrets/, then starts the published image
docker network create npm   # once: docker-compose.dev.yml joins this external network
docker compose -f docker-compose.dev.yml up -d --build   # rebuilds from this checkout, replacing that container
```

`setup.sh` initialises and migrates `./volumes/pgdata` with the published image, and migrations
have no automatic downgrade. For a checkout older than `:latest`, skip `setup.sh` and start from
an empty `./volumes`: `cp .env.example .env && chmod 600 .env`, fill the `REQUIRED` block
([Credential Generation](#credential-generation)), add `secrets/vapid_private_key`, then run the
last two commands. `docker-compose.dev.yml` publishes the port on every interface; it ignores
`APP_BIND_IP`.

> **Signing in:** the app needs a secure context, which browsers give plain HTTP only on
> `localhost`, and both compose files keep every cookie that sign-in needs Secure. Sign in at
> `http://localhost:<APP_PORT>` on this machine (when that exact origin is trusted) or through an
> HTTPS reverse proxy; see [Sign-in fails with "Login failed" or "Request verification failed"](#sign-in-fails-with-login-failed-or-request-verification-failed).

---

## Deployment options

For almost everyone, **the single container is the answer** — see
[Install in 3 steps](#install-in-3-steps). Pick another row only if it matches you:

| Scenario | What to use |
|----------|-------------|
| **Standard install** (recommended) | `docker-compose.yml` — pulls the single image. Run `./setup.sh` and you're done. |
| **Custom port / Synology NAS** | The *same* `docker-compose.yml`; just set `APP_PORT` in `.env` (e.g. `5050`). No separate file. |
| **Build from source / develop** | `docker-compose.dev.yml` — builds the single image locally (`up -d --build`). |
| **External DB/Redis (dual-mode)** | The standard compose plus a small override file that passes your `DATABASE_URL` / `REDIS_URL` to the container; the embedded servers then stay dormant. A line in `.env` alone is not enough: see [DEPLOY.md §15.2](DEPLOY.md#152-dual-mode-external-database--redis). |

**Image:** `ghcr.io/aiulian25/gearcargo:latest` — the single all-in-one image.
That's the whole app.

The single container runs PostgreSQL 16 + Redis 7 + gunicorn + scheduled backups
under [s6-overlay](https://github.com/just-containers/s6-overlay); only the app
port is published and the embedded datastores bind to `127.0.0.1` **inside** the container.
Service scripts request a graceful database shutdown. Crashes or an expired stop
timeout can still require recovery; graceful shutdown is not a backup.
**~2 GB RAM recommended.**

- Deployment settings are listed in **`examples/.env.reference`**.
- [Deployment evidence and limits](docs/SECURITY_AND_PRIVACY.md#container-and-processing-boundaries) links both Compose files and service scripts. No read-only-root deployment is provided or validated.

### Capability-safe HTTP logs

The bundled Gunicorn configuration logs the HTTP method, Flask route template,
status, response bytes, duration in microseconds and a server-generated request
ID. Flask returns that ID in `X-Request-ID`; incoming IDs are ignored. Requests
that fail before routing use `/[unmatched]`. Raw paths, queries, referrers, user
agents and arbitrary headers are excluded, including with legacy access-format
atoms. Keep `gearcargo_gunicorn_logger.CapabilitySafeLogger` enabled when
customizing Gunicorn; replacing the logger bypasses this protection.

General application and Gunicorn errors redact report/feed/upload URL paths,
URL queries/fragments and sensitive header values, including formatted
tracebacks. Gunicorn suppresses raw request targets in debug messages and raw
HTTP-parser error details. `LOG_FORMAT=json` still produces valid application
JSON; `LOG_REDACT_PII=false` disables optional email/IP masking but **does not
disable capability redaction**. Traceback locations and exception types remain
available. A message, traceback or stack longer than 16 KB is logged with its
start and its end; a note in between says how many characters were left out.
This is URL/header sanitation, not a guarantee that arbitrary code
can safely log a bare secret: do not log credentials, request bodies or tokens.
The separate restricted `security_audit` log retains its existing PII policy.

**Reverse proxies need their own policy.** GearCargo cannot sanitize logs already
written by a proxy, CDN or monitoring agent. Use static route labels and
server-generated IDs at every upstream hop. For Nginx, the following goes in
the `http` context; apply `access_log ... gearcargo_safe` to the GearCargo server
and replace every inherited, secondary or location-specific raw access log:

```nginx
map $uri $gc_log_route {
    default "/[unmatched]";
    ~^/api/reports/shared/[^/]+/pdf$ "/api/reports/shared/<token>/pdf";
    ~^/api/reports/shared/ "/api/reports/shared/<token>";
    ~^/shared/report/ "/shared/report/<token>";
    ~^/api/calendar/feed/ "/api/calendar/feed/<token>";
    ~^/api/attachments/[0-9]+/view$ "/api/attachments/<id>/view";
    ~^/uploads/ "/uploads/<filename>";
}
map $request_method $gc_log_method {
    default "INVALID";
    GET GET; HEAD HEAD; POST POST; PUT PUT; PATCH PATCH;
    DELETE DELETE; OPTIONS OPTIONS; CONNECT CONNECT; TRACE TRACE;
}
log_format gearcargo_safe escape=json
    '{"time":"$time_iso8601","method":"$gc_log_method",'
    '"route":"$gc_log_route","status":$status,'
    '"duration_s":$request_time,"request_id":"$request_id"}';
# In the GearCargo server block:
# access_log /var/log/nginx/gearcargo-access.log gearcargo_safe;
```

Do not add `$request`, `$request_uri`, `$args`, raw `$uri`, referrer or other
client-controlled headers to that format. Nginx's ID is independent of the
application's ID. **Error logs are separate:** they can include raw URLs even
when access logs are safe. On a dedicated proxy, suppress raw error output with
`error_log /dev/null;` in the main context and remove overriding error sinks at
every level, or arrange redaction before any error text is persisted or
forwarded. Suppression sacrifices proxy error diagnostics; retain sanitized
status/timing monitoring. A stricter log level alone does not sanitize errors.
See the Nginx [access log documentation](https://nginx.org/en/docs/http/ngx_http_log_module.html)
and [error log documentation](https://nginx.org/en/docs/ngx_core_module.html#error_log).
Validate the effective configuration and synthetic canary requests at each hop
before relying on it. No external proxy is reconfigured by this application.

**Access and retention:** restrict log files, container logs, collector indexes
and exports to operators who need them. The bundled Compose rotation caps
container output at three 10 MB files; this is a size bound, not an age limit.
Set an explicit shortest-useful age limit in your log collector/rotation policy
and apply it to archives and backups too. Review historical access/error logs as
potentially containing reusable capabilities; assess exposure and revoke or
rotate long-lived report shares/calendar feeds where appropriate. New redaction
does not scrub old logs or revoke existing links. This change performs neither
historical log deletion nor token rotation automatically.

---

## Credential Generation

### Required Secrets

GearCargo requires several cryptographic secrets. **Never use default values in production!**

#### 1. SECRET_KEY (Flask/session signing)

```bash
# Using Python
python3 -c "import secrets; print(secrets.token_hex(32))"

# Using OpenSSL
openssl rand -hex 32

# Example output: a1b2c3d4e5f6...64 characters
```

#### 2. JWT_SECRET_KEY (JWT token signing)

```bash
python3 -c "import secrets; print(secrets.token_hex(32))"
# or
openssl rand -hex 32
```

#### 3. WTF_CSRF_SECRET_KEY (CSRF protection)

```bash
python3 -c "import secrets; print(secrets.token_hex(32))"
# or
openssl rand -hex 32
```

#### 4. ENCRYPTION_KEY (Selected field encryption)

```bash
python3 -c "import secrets; print(secrets.token_hex(32))"
# or
openssl rand -hex 32
```

> **Startup enforcement.** Outside explicit development/testing modes,
> GearCargo **refuses to start** if `SECRET_KEY`,
> `JWT_SECRET_KEY`, `WTF_CSRF_SECRET_KEY` or `ENCRYPTION_KEY` is missing or still
> a recognized placeholder. `DEBUG=true` alone does not bypass the check. Short
> non-placeholder values and reused signing keys only warn. See the
> [implementation and limits](docs/SECURITY_AND_PRIVACY.md#account-and-browser-controls).
> For local development only, set `FLASK_ENV=development`.

> **Rotating the encryption key (S06).** `ENCRYPTION_KEY` derives keys for selected
> fields (2FA/email-OTP secrets, notification email, CalDAV credentials and saved
> backup passphrases) via HKDF. Preserve recovery copies of the old keys and
> verify re-encryption before removing them:
> 1. Generate a new key (command above).
> 2. Put the new value in `ENCRYPTION_KEY` in `.env` and the **old** value
>    (comma-separated for several) in the file `secrets/encryption_keys_old`, readable by
>    UID 1000 (`chmod 600`, owner 1000), then `docker compose up -d`. Compose does not pass an
>    `ENCRYPTION_KEYS_OLD` line from `.env` into the container; the app reads the mounted
>    file first and the variable only when it runs without Compose. New data is written
>    under the new key; retained old keys allow older ciphertext to decrypt.
> 3. Re-encrypt all existing rows under the new key:
>    `docker compose exec gearcargo python scripts/reencrypt_pii.py --execute`
>    (run without `--execute` first for a dry run).
> 4. Once it says `Done` and exits 0, delete `secrets/encryption_keys_old` and redeploy.
>    That means every stored value, queued e-mail, push and backup deliveries
>    included, was read back with the new key alone. `NOT COMPLETE` (exit 2)
>    means keep the old key and run it again. It does not run during a restore
>    (exit 3).

#### 5. DB_PASSWORD (PostgreSQL password)

```bash
# Generate a strong password
python3 -c "import secrets; print(secrets.token_urlsafe(24))"
# or
openssl rand -base64 24
```

#### 6. REDIS_PASSWORD (Redis authentication)

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(24))"
# or
openssl rand -base64 24
```

#### 7. VAPID Keys (Push notifications)

VAPID keys are required for web push notifications. Generate them using:

**Method 1: Using web-push CLI (Recommended)**
```bash
# Install web-push globally
npm install -g web-push

# Generate VAPID keys
web-push generate-vapid-keys

# Output:
# Public Key: BNx...
# Private Key: abc...
```

**Method 2: Using Python**
```bash
pip install py-vapid

python3 -c "
from py_vapid import Vapid
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
import base64
v = Vapid()
v.generate_keys()
# Private: the raw 32-byte scalar in URL-safe base64 (P-256 keys have no Raw private format)
priv = base64.urlsafe_b64encode(v._private_key.private_numbers().private_value.to_bytes(32, 'big')).rstrip(b'=').decode()
# Public: uncompressed P-256 point (65 bytes) in URL-safe base64 (required by browsers)
pub = base64.urlsafe_b64encode(
    v._private_key.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
).rstrip(b'=').decode()
print('VAPID_PUBLIC_KEY=' + pub)
print('VAPID_PRIVATE_KEY=' + priv)
"
```

**Method 3: Online Generator**
Visit https://vapidkeys.com/ (use only for testing)

---

### Complete .env Example

```bash
# ===========================================
# GEARCARGO ENVIRONMENT CONFIGURATION
# ===========================================

# Application
APP_URL=https://gearcargo.yourdomain.com
APP_PORT=5000
# One address for everyone. Separate addresses for administrators and users
# need more than these two lines: see DEPLOY.md, "Domain-Based Access Control".
ADMIN_DOMAIN=
USER_DOMAIN=

# Database (CHANGE THIS!)
DB_PASSWORD=your-super-secure-database-password-here

# Redis (CHANGE THIS!)
REDIS_PASSWORD=your-super-secure-redis-password-here

# Security Keys (GENERATE UNIQUE VALUES!)
SECRET_KEY=a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2
JWT_SECRET_KEY=b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3
WTF_CSRF_SECRET_KEY=c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4
ENCRYPTION_KEY=d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5

# CORS (your domain)
CORS_ORIGINS=https://gearcargo.yourdomain.com
# Sign-in is accepted from APP_URL only while this is empty.
CSRF_TRUSTED_ORIGINS=

# Admin User (Optional - see Admin User Setup section)
ADMIN_EMAIL=admin@yourdomain.com
ADMIN_USERNAME=admin
ADMIN_PASSWORD=your-temporary-admin-password-min-12-chars

# Email (for password reset, notifications)
MAIL_ENABLED=true
MAIL_SERVER=smtp.gmail.com
MAIL_PORT=587
MAIL_USE_TLS=true
MAIL_USERNAME=your-email@gmail.com
MAIL_PASSWORD=your-app-specific-password
MAIL_DEFAULT_SENDER=noreply@yourdomain.com

# Push Notifications (GENERATE YOUR OWN!)
VAPID_PUBLIC_KEY=your-vapid-public-key
VAPID_PRIVATE_KEY=your-vapid-private-key
VAPID_SUBJECT=mailto:admin@yourdomain.com

# Reverse proxy: list its address or network; empty = no proxy (forwarded headers ignored)
TRUSTED_PROXIES=
# Proxies in the chain (empty = 1 with TRUSTED_PROXIES); without a list, N trusts every address
TRUSTED_PROXY_COUNT=

# GeoIP (optional — download GeoLite2-City.mmdb from MaxMind)
GEOIP_DB_PATH=

# Widget API CORS
WIDGET_CORS_ORIGINS=*

# Automated Backups
BACKUP_KEEP_LAST=7

# Theme a new account starts with (dark or light); existing accounts keep theirs
DEFAULT_THEME=dark
```

---

## Admin User Setup

GearCargo supports **two methods** for creating the initial admin user:

### Method 1: Environment Variables (Automatic - Recommended)

**With the pre-built image** (`docker-compose.yml`), admin creation is **fully automatic!**

Configure your `.env` file:
```bash
ADMIN_EMAIL=admin@yourdomain.com
ADMIN_USERNAME=admin
ADMIN_PASSWORD=a-temporary-password-of-12-or-more-characters
```

Both Compose files pass these three values to the container. They are optional and are read only at start.

**What happens automatically on first startup:**
1. Database tables are created automatically
2. Admin user is created if no users exist. With an account already present, the values are ignored
3. Application starts ready to use

After the first sign-in, remove `ADMIN_PASSWORD` from `.env`. The account stays; the value is not needed again.

**Security Notes:**
- **Change default password immediately after first login!**
- Until it is changed, the account can only read its profile, change the password and sign out; the API answers
  every other request with 403 `PASSWORD_CHANGE_REQUIRED`. The same applies to accounts an administrator creates.
- `ADMIN_PASSWORD` must be at least 12 characters; with a shorter one no account is created and the log says so
- `ADMIN_USERNAME` defaults to `admin`
- The admin user has full admin privileges (`is_admin=true`)
- After login, update credentials in Settings → Account

**Important:**
- Generate strong, unique credentials before deployment
- The account starts with calendar sync allowed. That is an account setting only: push notifications still need each device to be subscribed in Settings, and e-mail needs a working mail server
- Never use default or example passwords in production

---

### Method 2: Self-Registration (Bootstrap Only)

If no `ADMIN_EMAIL`/`ADMIN_PASSWORD` environment variables are set:

1. Start the containers normally
2. Navigate to your configured **admin domain** (or http://localhost:5000 if domains are not configured)
3. **The first user to register automatically becomes the admin**
4. After an admin exists, public self-registration is automatically disabled

**Security Note:** This method is bootstrap-only and should be completed immediately after deployment. If `ADMIN_DOMAIN` is configured, first registration is only accepted from that domain, through a reverse proxy named in `TRUSTED_PROXIES` or `TRUSTED_PROXY_COUNT`.

### Verifying Admin Status

After creating the admin, verify in the logs:

```bash
docker compose logs gearcargo | grep -i admin

# Expected output:
# Default admin user created: admin@yourdomain.com
# IMPORTANT: Change the admin password immediately and remove ADMIN_PASSWORD from environment!
```

### Admin Capabilities

The admin user can:
- View all users and their activity
- Create/edit/delete user accounts
- Set user permissions and vehicle limits
- View system-wide statistics
- Access activity logs and security events
- Block/unblock IPs and devices
- Manage system settings
- Run maintenance tasks

---

## Configuration Reference

### Environment Variables

| Variable | Required | Description | Default |
|----------|----------|-------------|---------|
| `SECRET_KEY` | Yes | Flask secret key (64 hex chars) | - |
| `JWT_SECRET_KEY` | Yes | JWT signing key (64 hex chars) | - |
| `DB_PASSWORD` | Yes | PostgreSQL password | - |
| `REDIS_PASSWORD` | Yes | Set a strong Redis password | No usable production default |
| `APP_URL` | Yes | Public URL of your app | `http://localhost:5000` |
| `ADMIN_DOMAIN` | Optional | Domain reserved for admin logins | empty |
| `USER_DOMAIN` | Optional | Domain reserved for non-admin logins | empty |
| `CORS_ORIGINS` | Yes | Allowed origins (comma-separated) | `http://localhost:5000` |
| `WTF_CSRF_SECRET_KEY` | Yes in production | Distinct random CSRF secret | No production fallback |
| `CSRF_TRUSTED_ORIGINS` | Optional | Exact browser origins allowed to make cookie-authenticated changes; see [CSRF deployment and client contract](docs/COOKIE_CSRF.md) | `APP_URL` |
| `ENCRYPTION_KEY` | Yes in production | Stable high-entropy seed for selected field encryption | - |
| `ADMIN_EMAIL` | Optional | Auto-create admin email | - |
| `ADMIN_USERNAME` | Optional | Auto-create admin username | `admin` |
| `ADMIN_PASSWORD` | Optional | Auto-create admin password, 12 characters or more; remove after first sign-in | - |
| `MAIL_ENABLED` | Optional | Enable email features | `false` |
| `VAPID_PUBLIC_KEY` | Optional | Push notification public key | - |
| `VAPID_PRIVATE_KEY` | Optional | Push notification private key (prefer the file `secrets/vapid_private_key`) | - |
| `MAX_UPLOAD_SIZE_MB` | Optional | Largest backup file that can be uploaded (restore, import, stored backups) or fetched by a restore from an external server, in MB. Other requests, a CSV import among them, are limited to 2 MB, pictures and documents to 10 MB (avatars 2 MB) | `200` |
| `USER_STORAGE_LIMIT_MB` | Optional | Attachments plus stored backups each account may keep, in MB; uploads and new stored backups over it are refused. Administrators are not limited; `0` turns it off | `10240` (10 GB) |
| `GUNICORN_WORKERS` | Optional | Gunicorn worker process count | `4` |
| `TRUSTED_PROXIES` | Optional | Addresses or networks (comma-separated) of the proxies whose `X-Forwarded-*` headers set the client IP; nobody else's are used | empty (none) |
| `TRUSTED_PROXY_COUNT` | Optional | Proxy hops in the chain (`2` = CDN + proxy; empty = 1 with `TRUSTED_PROXIES`). Without `TRUSTED_PROXIES`, `N` trusts N hops from every address: only when nothing but the proxy reaches the app port. `auto` (former default) trusts nobody | empty (none) |
| `GEOIP_DB_PATH` | Optional | Container path to GeoLite2-City.mmdb for login country detection | empty |
| `WIDGET_CORS_ORIGINS` | Optional | CORS origin allowlist for widget API endpoints | `*` |
| `BACKUP_KEEP_LAST` | Optional | Number of daily/weekly backup archives to retain | `7` |
| `BACKUP_ENABLED` | Optional | Enable daily/weekly system archives | `true` |
| `BACKUP_MIRROR_FOLDER` | Optional | Container path of a mounted second disk or NAS share that receives a verified copy of every backup; see [Backup mirror](docs/BACKUP_MIRROR.md) | empty (off) |
| `SYSTEM_RESTORE_*` | Optional | Finite system restore size, memory, disk reserve and time budgets; see [restore sizing](docs/RESTORE_RECOVERY.md#system-restore-resource-budgets) | See linked table |
| `SCHEDULER_ENABLED` | Optional | Enable this instance's dedicated scheduler service; see [Scheduled jobs](docs/SCHEDULER.md) | `true` |

### JWT Token Expiration

Access and refresh JWTs have distinct enforced purposes. Existing untyped access tokens must be renewed or replaced at sign-in; see [token purpose and upgrade behavior](docs/TOKEN_PURPOSE.md).

Business-record writes enforce finite numbers, field limits and recognized currencies. See [data validation and the read-only repair report](docs/DATA_VALIDATION.md) for the client contract and upgrade checks.

Distances retain each vehicle's declared unit; fuel is stored in litres and consumption in L/100km. See [unit semantics and the derived-metric preview/apply workflow](docs/UNITS.md) before repairing existing fuel history.

| Variable | Description | Default |
|----------|-------------|---------|
| `JWT_ACCESS_TOKEN_EXPIRES` | Access token lifetime (seconds) | `3600` (1 hour) |
| `JWT_REFRESH_TOKEN_EXPIRES` | Refresh token lifetime (seconds) | `2592000` (30 days) |

### Rate Limiting

| Variable | Description | Default |
|----------|-------------|---------|
| `RATELIMIT_ENABLED` | Enable rate limiting | `true` |
| `RATELIMIT_DEFAULT` | Default rate limit | `200 per day` (dev) / `100 per hour` (prod) |

---

## Backup & Restore

JSON/ZIP/tar.gz files are **unencrypted by default**. Enable optional passphrase
encryption to create `.gcb` artifacts; keep the passphrase separately. See
[backup protection, system configuration and recovery](docs/BACKUP_ENCRYPTION.md).

System restores enforce archive/member counts and sizes, nested SQL expansion,
SQL-tool memory, disk reserve and a processing deadline before live cutover. For
large fleets, provision staging and database capacity and configure finite limits
using [system restore sizing](docs/RESTORE_RECOVERY.md#system-restore-resource-budgets).

### Tire sets and seasonal tracking

Open **Vehicle → Consumables → Tire sets** to record four tire identities,
installations/removals, rotation positions and dated tread readings in mm or
32nds of an inch. Storage pauses distance accumulation. Link an existing purchase
and receipt once, choose your own rotation/tread thresholds, and create a
maintenance reminder. Tread readings support the account-bound offline queue.
See [tire lifecycle, units and backup compatibility](docs/TIRES.md).

### Workshop visits

Open **Vehicle → Alerts → Plan workshop visit**, or select a vehicle in Calendar.
Track manual requests/confirmations, preparation checklists, drop-off and pick-up,
and link completed service/repair expenses and receipts once. Named time zones
and daylight-saving choices preserve the intended appointment time. GearCargo
sends no bookings to workshops. See [workshop workflow and recovery](docs/WORKSHOP_VISITS.md).

### Passkey sign-in

Open **Settings → Passkeys** to add one, then use **Sign in with a passkey** on
the login page. The device's own lock — fingerprint, face or PIN — replaces the
password and the code in a single step. Only the public key is kept; the private
half never leaves the authenticator.

Adding a passkey asks for your password, and for an authenticator code or a
backup code while two-factor sign-in is on: being signed in is not enough,
because a passkey signs in on its own. A backup code used here is spent, as it
is at sign-in. Attempts are limited to 10 an hour per account. When e-mail is
configured, the account's address is told each time a passkey is added, whether
or not login alerts are on.

Each passkey belongs to the hostname it was created for, so one made for a
previous address is listed as unusable rather than failing silently. Passkeys
need the app to be reached by name: a deployment served from a bare IP address
reports them unavailable, because browsers do not store passkeys for an address.
Password and TOTP sign-in continue to work unchanged.

### Statement reconciliation

Import a fuel-card or bank CSV under **Reconciliation** to match statement lines
against recorded expenses. Matches are explicit and signed, so a statement is
never silently merged into your records. See
[statement reconciliation](docs/STATEMENT_RECONCILIATION.md).

### Automatic Backups

Configure automatic backups in Settings > Backup:
- Schedule a personal backup weekly, monthly or quarterly, at an hour in UTC. A day past the end of a shorter month (29–31) runs on that month's last day
- Set how many backups to keep and for how many days; the newest is always kept ([details](docs/USER_BACKUPS.md#retention-of-stored-backups))
- Configure one or more external backup destinations (HTTPS)
- With "Notify on failure" on, a scheduled backup that cannot reach its external destination after all retries sends you one push notification
- With no enabled destination a scheduled backup is only saved locally: no transfer is attempted, retried or reported as failed. Removing or switching off the last destination also cancels a transfer still waiting to be retried
- Each destination can be independently enabled/disabled per user
- Reorder destinations to control primary destination precedence
- Toggle credential visibility per destination (credentials stay masked by default)

### Manual Backup

**Using the CLI (inside the container):**
```bash
# Runs the same archive builder the scheduler uses, against the embedded database.
docker compose exec gearcargo /etc/gearcargo/scripts/run-backup.sh manual
# Creates .tar.gz (plaintext), or .tar.gz.gcb with BACKUP_PASSPHRASE_FILE configured.
```

**Using the web interface:**
1. Go to Settings > Backup
2. Click "Create Backup"
3. Download the backup file

**External destination payload (multi-destination):**
Send `external_destinations` in `PUT /api/backup/schedule` as a list of objects:
- `name` (string)
- `provider` (currently `webdav`)
- `enabled` (boolean)
- `external_url` (HTTPS required)
- `external_api_key` (supports `username:app-password`)
- `external_path` (destination folder path)

When multiple destinations are configured, backups upload to all enabled targets.
Manual uploads return per-destination results. Scheduled uploads use a durable
delivery queue; inspect its status and retries in [Scheduled jobs](docs/SCHEDULER.md).

Destination order is significant: the first enabled destination is treated as primary for legacy compatibility fields (`external_url`, `external_path`) while all enabled destinations are used for backup uploads.

**Admin full-state export/import:**
1. POST `/api/backup/system/export` to download a portable archive containing a PostgreSQL logical dump plus `volumes/attachments` and `volumes/uploads`
2. POST `/api/backup/system/import` with the `.tar.gz` archive (or `.tar.gz.gcb` plus `passphrase`) to restore the entire deployment elsewhere
3. API responses include stable `message_key` values for frontend localization

### Restore from Backup

There are two kinds of restore, for two different jobs:

**Your own data, in the web interface:** Settings > Backup > Restore takes a personal
backup (`.zip`, or an encrypted `.zip.gcb` with its passphrase) and **merges** it into
your account: it adds what is missing and does not delete anything. There is no
replace choice on this screen.

**A whole installation, as an administrator:** a system archive (`.tar.gz`, or
`.tar.gz.gcb`) **replaces** every account, record and file. There is no screen for
this; use the admin API (`POST /api/backup/system/import`, described above) or the
command below for an archive already on the server.

**From a file already on the server (system archives):**
```bash
# No upload, so no MAX_UPLOAD_SIZE_MB or proxy limit. Replaces all current data.
docker compose exec -u gearcargo gearcargo flask restore-system-archive /mnt/backup-mirror/system/daily/<archive>
```
An encrypted archive (`.tar.gz.gcb`) is unlocked with `BACKUP_PASSPHRASE_FILE`, or
with `--passphrase-file <file>`. See [Restore recovery](docs/RESTORE_RECOVERY.md).

### Backup Regression Tests

Run backend tests for `external_destinations` validation and API-key preservation behavior:

```bash
cd backend
pytest tests/test_backup_external_destinations.py -q
```

---

## Tech Stack

### Backend
| Component | Technology | Purpose |
|-----------|------------|---------|
| **Framework** | Flask 3.0 | Web framework & REST API |
| **Database** | PostgreSQL 16 | Primary data storage |
| **Cache** | Redis 7 | Sessions, rate limiting, caching |
| **ORM** | SQLAlchemy 2.x | Database abstraction |
| **Server** | Gunicorn | Production WSGI server |
| **Auth** | JWT + bcrypt | Authentication |
| **2FA** | PyOTP | TOTP authentication |
| **Passkeys** | py_webauthn + SimpleWebAuthn | WebAuthn registration and assertion |
| **Email** | Flask-Mail | Transactional emails |
| **PDF** | ReportLab | Report generation |
| **Security** | Flask-Talisman | Security headers |
| **OCR** | pytesseract + Pillow + NumPy | Receipt text extraction with illumination-normalised preprocessing |
| **GeoIP** | geoip2 + GeoLite2 | Suspicious-login country detection |

### Frontend
| Component | Technology | Purpose |
|-----------|------------|---------|
| **Framework** | React 18 | UI library |
| **Build** | Vite | Fast build tool |
| **Styling** | TailwindCSS | Utility-first CSS |
| **PWA** | Workbox | Service workers |
| **Offline DB** | Dexie.js | IndexedDB wrapper |
| **i18n** | i18next | Internationalization |

### Infrastructure
| Component | Technology | Purpose |
|-----------|------------|---------|
| **Containers** | Docker | Containerization |
| **Orchestration** | Docker Compose | Single-container deployment |

---

## API Documentation

Base URL: `/api/`

### Authentication
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/auth/register` | POST | Register new user |
| `/api/auth/login` | POST | Login (returns JWT) |
| `/api/auth/logout` | POST | Logout (blacklists token) |
| `/api/auth/refresh` | POST | Refresh access token |
| `/api/auth/me` | GET | Get current user |

### Vehicles
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/vehicles` | GET | List user's vehicles |
| `/api/vehicles` | POST | Create vehicle |
| `/api/vehicles/<id>` | GET | Get vehicle details |
| `/api/vehicles/<id>` | PUT | Update vehicle |
| `/api/vehicles/<id>` | DELETE | Delete vehicle |

### Entries
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/fuel` | GET/POST | Fuel entries |
| `/api/services` | GET/POST | Service entries |
| `/api/repairs` | GET/POST | Repair entries |
| `/api/insurance` | GET/POST | Insurance policies |
| `/api/taxes` | GET/POST | Tax entries |
| `/api/parking` | GET/POST | Parking entries |

### Other
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/reminders` | GET/POST | Reminders |
| `/api/attachments` | GET/POST | File attachments |
| `/api/attachments/<id>/clean-download` | GET | Owner-only image or flattened PDF copy for forwarding |
| `/api/attachments/<id>/ocr` | GET | Get OCR-extracted text for an attachment |
| `/api/attachments/<id>/ocr/retry` | POST | Re-trigger OCR scan for an attachment |
| `/api/reports/generate` | POST | Generate PDF report |
| `/api/backup/export` | POST | Export backup |

### Widget API (Gethomepage)
| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/api/widget/v1/homepage` | GET | API Key | Summary stats (vehicles, services, reminders). `reminders` counts every open reminder; `due_soon` counts the actionable due groups that are overdue or due within your alert window (Settings, 14 days unless changed), without snoozed ones, alike items grouped, at most 60; `due_available` is `false` when those could not be read, so `due_soon: 0` and `next_due: None` then mean unknown. `fines_owed` is the outstanding fines converted to the profile currency, or `N/A` when a fine's currency has no rate |
| `/api/widget/v1/vehicles` | GET | API Key | Per-vehicle detail stats |
| `/api/widget/api-key` | POST | JWT + password (and 2FA code) | Generate/regenerate API key; a new password revokes it |
| `/api/widget/api-key` | GET | JWT | Get current API key |
| `/api/widget/api-key` | DELETE | JWT | Revoke API key |

> **Auth:** the widget key must be sent in the **`X-API-Key` request header**. It is **not** accepted as a `?key=` query parameter — query-string credentials leak into proxy/access logs and browser history. Generate/rotate the key via `POST /api/widget/api-key` (or the in-app widget settings), then configure Gethomepage `services.yaml` with the header:
>
> ```yaml
> widget:
>   type: customapi
>   url: https://your-gearcargo-url/api/widget/v1/homepage
>   headers:
>     X-API-Key: your-api-key
> ```
>
> The widget endpoints are rate-limited (120 requests/minute per IP); a normal Gethomepage poll stays well under this.

### Import
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/backup/import/lubelog` | POST | Import LubeLogger backup (.zip) |
---

## Project Structure

```
gearcargo/
├── backend/
│   ├── app/
│   │   ├── __init__.py       # App factory
│   │   ├── config.py         # Configuration
│   │   ├── models/           # Database models
│   │   ├── routes/           # API endpoints
│   │   ├── services/         # Background services
│   │   ├── templates/        # Email templates
│   │   └── utils/            # Utilities
│   ├── requirements.in       # Allowed version ranges
│   └── requirements.txt      # Exact, hashed versions (pip-compile), installed everywhere
├── frontend/
│   ├── src/
│   │   ├── pages/            # React pages
│   │   ├── components/       # Reusable components
│   │   ├── contexts/         # React contexts
│   │   ├── hooks/            # Custom hooks
│   │   ├── services/         # API services
│   │   ├── i18n/             # Translations
│   │   └── db/               # IndexedDB (Dexie)
│   └── package.json
├── volumes/                   # Persistent data
│   ├── pgdata/               # PostgreSQL data (single image)
│   ├── redis/                # Redis data
│   ├── attachments/          # User uploads
│   └── backups/              # Backup archives
├── docker-compose.yml         # Standard install — pulls the single image
├── docker-compose.dev.yml  # Dev — builds the single image locally
├── examples/                  # Full .env reference (examples/.env.reference)
├── Dockerfile                 # The single all-in-one image
├── setup.sh                   # Guided installer
└── scripts/                   # Utility scripts (docker-backup.sh, maintenance)
```

---

## Updating

> **Breaking change (widget API key):** the Gethomepage widget key is now accepted **only** in the `X-API-Key` header — the previously-accepted `?key=` query parameter has been removed (it leaked the key into logs/history). If your `services.yaml` passed the key via `?key=` in the `url`, move it to a `headers:` block (see [Widget API](#widget-api-gethomepage)). The endpoints are also now rate-limited (120/min per IP) instead of unlimited.

> **Breaking change (`/health`):** the legacy `/health` response no longer includes `redis_ok`, which only recorded whether the process reached Redis when it started. If a monitor checks that field, point it at `/health/ready` and read `checks.redis_cache.status`; in the default deployment a Redis outage also turns `/health/ready` into a 503 (see [health checks](docs/HEALTH_CHECKS.md)). Checks on the HTTP status or `status: healthy` of `/health` keep working.

### Standard (pre-built single image)
```bash
docker compose pull
docker compose up -d
```
(Synology: prefix with `sudo`.)

### Development (build from source)
```bash
git pull
docker compose -f docker-compose.dev.yml up -d --build
```

---

## Troubleshooting

### Upgrade stopped by a migration error

The container waits for the database, recovers interrupted restores, and runs
`flask db upgrade` before starting Gunicorn or the dedicated scheduler. A failure
in any required step now stops startup. If `DB_SCHEMA_SYNC=true` is explicitly
enabled, a schema-sync failure also stops startup; it does not bypass a failed
migration. Readiness polling still tolerates a database that is starting or
finishing crash recovery.

For the current single-container Compose deployment:

```bash
docker compose logs --tail=200 gearcargo
docker compose stop gearcargo
```

Find the first migration/recovery error above the `[migrate] ERROR` message.
Correct the reported connection, permission, storage or schema/data problem
before restarting. Keep the database and media volumes intact and preserve a
verified backup. Do not delete the volumes, stamp Alembic past the failed
revision, or enable schema sync merely to make the container start.

After the cause is fixed, retry with `docker compose up -d gearcargo` and check
the logs for `[migrate] Database setup complete.` followed by the web and scheduler
services starting. Compose's restart policy can otherwise repeat the same
failure; stopping the service first prevents that loop during investigation.

A migration may have applied earlier revisions or nontransactional changes
before failing. There is no automatic downgrade. If repair is not appropriate,
restore the verified pre-upgrade database **and matching media** with a compatible
application image using the [restore recovery procedure](docs/RESTORE_RECOVERY.md).
Preserve any interrupted-restore journal until recovery succeeds. Review the
failed revision before choosing a rollback; simply selecting an older image
does not undo schema changes.

### Container won't start
```bash
# Check logs
docker compose logs gearcargo

# Check web-process liveness (restart-oriented)
docker compose ps

# Recreate the container
docker compose down && docker compose up -d
```

### Database connection errors
```bash
# Check if the database accepts connections (it runs inside the gearcargo container)
docker compose exec gearcargo sh -c 'pg_isready -d "$DATABASE_URL"'

# PostgreSQL's messages are in the container log
docker compose logs gearcargo --tail 100
```

### Monitoring and deployment readiness

Use `/health/live` for restart checks and `/health/ready` for traffic/deployment gates.
Readiness checks current database/schema, required Redis stores and background consumers;
HTTP 200 may report `degraded` when background work is unavailable; which component, and the
version, are shown only to probes from the host itself (for example `docker exec`). The legacy `/health`
answers like `/health/live` and reports no dependency state. See [health policy, bounds and upgrade steps](docs/HEALTH_CHECKS.md).

### Redis connection errors

JWT validity and revocation are checked in the database even during Redis outages.
Browser CSRF-store and Redis-backed limiter failures return a controlled 503.
Dashboard place lookups stay at most one per 1.1 seconds for the whole server when the
app has no Redis client: the time of the last one is then kept in
`last-request-nominatim_throttle.stamp` in the restore state folder
(`BACKUP_FOLDER/.restore` unless `RESTORE_STATE_FOLDER` is set).
The GC-026 upgrade requires one fresh sign-in for existing sessions; see
[session availability and upgrade steps](docs/SESSION_AVAILABILITY.md).

```bash
# Test Redis connection (Redis runs inside the gearcargo container)
docker compose exec gearcargo sh -c 'redis-cli -u "$REDIS_URL" ping'
```

### Permission errors on volumes

The container re-owns everything in its data directories on every start, before any service
drops privileges, so restart it:

```bash
docker compose restart gearcargo
```

`./volumes/pgdata` and `./volumes/redis` belong to the PostgreSQL and Redis users inside the
container (IDs 101 and 100), not to your own user. A restart puts that right as well.

Version 1.10.0 could not start on a database created by an earlier version: the log repeats
`could not open configuration file ... postgresql.conf: Permission denied`. Update to 1.10.1 or
later; no other step is needed and no data is lost.

### Sign-in fails with "Login failed" or "Request verification failed"

Neither message means a wrong password, which shows "Invalid email or password". Creating the
first account shows "Registration failed" instead of "Login failed". The two common causes both
show only that generic message:

- **Plain HTTP from another device.** Browsers do not treat a plain-HTTP address such as
  `http://192.168.1.10:5000` as a secure context, and the app needs one: the page stops before it
  sends anything (the browser console reports that `crypto.randomUUID` is not a function). The
  cookies would not survive either: the bundled compose files set `SESSION_COOKIE_SECURE=true` for
  the sign-in cookies, Flask-Talisman keeps the Flask session cookie that the CSRF token is bound
  to Secure, and browsers drop Secure cookies on such an address. Serve the app over HTTPS through
  a reverse proxy ([DEPLOY §9](DEPLOY.md#9-reverse-proxy-setup)). On the machine running the
  container, most browsers treat `http://localhost:<APP_PORT>` as secure and keep the cookies
  there, provided that origin is trusted (next point). A `SESSION_COOKIE_SECURE` line in `.env`
  has no effect: the compose files set the value.
- **Untrusted address.** The address in the browser (scheme, host and port) must exactly match an
  entry in `CSRF_TRUSTED_ORIGINS` or, when that list is empty, `APP_URL`. The server checks this
  first, when the page fetches its CSRF token, so its message never reaches the form. Typical
  mismatches: an HTTPS proxy domain while `APP_URL` is still `http://localhost:5000`, `127.0.0.1`
  instead of `localhost`, another port, or `http://localhost` once `APP_URL` is the HTTPS address.
  See [CSRF deployment origins](docs/COOKIE_CSRF.md#deployment-origins).

"Request verification failed. Reload the page and try again." means the address is secure and
trusted, but the CSRF check still failed: usually the browser did not keep the session cookie, for
example because cookies are blocked for the site, or a proxy rewrote the `Origin` header. Allow
cookies for the site, pass `Origin` through the proxy unchanged, and reload.

---

## License

Released under the **MIT License** — free to use, copy, modify, merge, publish, distribute, sublicense, and sell, subject to including the copyright and permission notice.

Copyright © 2024-2026 GearCargo.

See the [LICENSE](LICENSE) file for the full text.

---

## Support

- Email: support@gearcargo.app
- Issues: [GitHub Issues](https://github.com/aiulian25/GearCargo/issues)
- Discussions: [GitHub Discussions](https://github.com/aiulian25/GearCargo/discussions)

---

Made for vehicle enthusiasts
