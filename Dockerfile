# GearCargo — the all-in-one image (single container via s6-overlay)
#
# One image that runs, under an s6-overlay v3 supervision tree:
#   • PostgreSQL 16  (embedded, loopback-only)   — or external via DATABASE_URL
#   • Redis 7        (embedded, loopback-only)    — or external via REDIS_URL
#   • gunicorn       (Flask API + PWA, :5000, the ONLY published port)
#   • cron           (scheduled pg_dump + media backups → mounted volume)
#
# Dual-mode: when DATABASE_URL / REDIS_URL point off-box the matching embedded
# server is skipped, so the SAME image also works with an external DB/Redis.
#
# Published to GHCR as ghcr.io/aiulian25/gearcargo:latest, for linux/amd64 only.

# ============================================================
# STAGE 1: Build Frontend (React PWA)
# ============================================================
FROM node:22-alpine AS frontend-builder
WORKDIR /frontend
# Build metadata baked into the PWA (via Vite's import.meta.env) so the running
# app can detect a newer published build and tell a feature update apart from a
# weekly OS-security rebuild. Default to dev-friendly values for local builds.
ARG GIT_SHA=dev
ARG BUILD_DATE=
ARG APP_VERSION=0.0.0
ENV VITE_GIT_SHA=$GIT_SHA \
    VITE_BUILD_DATE=$BUILD_DATE \
    VITE_APP_VERSION=$APP_VERSION
COPY frontend/package*.json ./
COPY frontend/package-lock.json* ./
# npm ci (not install): installs exactly the lockfile, so an image build can
# never silently resolve different dependency versions than CI tested.
RUN npm ci --silent
COPY frontend/ .
RUN npm run build

# ============================================================
# STAGE 2: All-in-one runtime
# Pinned to bookworm so PostgreSQL 16 (from PGDG) is available — the
# migration is a 16→16 logical restore.
# ============================================================
FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app \
    # s6-overlay behaviour: keep container env, crash the container if a oneshot
    # (e.g. migrate) fails instead of running half-initialised, wait for readiness.
    S6_KEEP_ENV=1 \
    S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
    S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0 \
    S6_VERBOSITY=1

WORKDIR /app

# TARGETARCH is provided by buildx. Only amd64 is built: any other value stops the build below.
ARG TARGETARCH
ARG S6_OVERLAY_VERSION=3.2.0.2
# SHA-256 of that release's archives (its *.tar.xz.sha256 files): change them with the version.
ARG S6_OVERLAY_NOARCH_SHA256=6dbcde158a3e78b9bb141d7bcb5ccb421e563523babbe2c64470e76f4fd02dae
ARG S6_OVERLAY_X86_64_SHA256=59289456ab1761e277bd456a95e737c06b03ede99158beb24f12b165a904f478

# IDs of the two service users. The database and cache files on the host volumes belong to
# these numbers, so they are part of the upgrade contract: every release must keep them.
ARG POSTGRES_UID=101
ARG POSTGRES_GID=104
ARG REDIS_UID=100
ARG REDIS_GID=102

# Build metadata (same values passed to the frontend stage) — surfaced by the
# backend at /api/app-version so the running PWA can detect a newer build and
# distinguish a feature update (git_sha changed) from a weekly OS-security
# rebuild (same git_sha, newer build_date).
ARG GIT_SHA=dev
ARG BUILD_DATE=
ARG APP_VERSION=0.0.0

# ------------------------------------------------------------
# System packages: PostgreSQL 16 (PGDG), Redis, cron, OCR, s6-overlay.
# ------------------------------------------------------------
# A pipe fails when any command in it fails, so a broken download cannot reach the checksum step
# unnoticed; the optional package list keeps its own `|| true` (FIX-077).
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
RUN set -eux; \
    # Created before the packages, which then keep them. Left to the packages, the IDs follow
    # the package version: 1.10.0 was built with postgres as 997 instead of 101 and could not
    # read databases written by earlier releases.
    groupadd --system --gid "$REDIS_GID" redis; \
    useradd --system --uid "$REDIS_UID" --gid redis --home-dir /var/lib/redis --no-create-home \
            --shell /usr/sbin/nologin redis; \
    groupadd --system --gid "$POSTGRES_GID" postgres; \
    useradd --system --uid "$POSTGRES_UID" --gid postgres --home-dir /var/lib/postgresql --no-create-home \
            --shell /bin/bash postgres; \
    apt-get update; \
    mkdir -p /app; \
    # "Inst name [old] (new release [arch])": the version after "(" is the one installed (FIX-116).
    apt-get -s upgrade 2>/dev/null | sed -n 's/^Inst \([^ ]*\) [^(]*(\([^ ]*\) .*/\1 \2/p' > /app/patched-packages.txt || true; \
    apt-get upgrade -y; \
    # The -nogui variant omits Calc's inputbar.ui, required by LibreOfficeKit
    # even when rendering a spreadsheet without a display.
    apt-get install -y --no-install-recommends \
        ca-certificates curl gnupg xz-utils \
        gcc libpq-dev \
        redis-server cron \
        libheif1 poppler-utils fonts-liberation fonts-dejavu-core libseccomp2 \
        libreoffice-writer libreoffice-calc libreoffice-impress \
        tesseract-ocr tesseract-ocr-eng tesseract-ocr-ron tesseract-ocr-spa; \
    # --- PostgreSQL 16 from the official PGDG apt repository ---
    install -d /usr/share/postgresql-common/pgdg; \
    curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
        -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc; \
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] http://apt.postgresql.org/pub/repos/apt $(. /etc/os-release; echo "$VERSION_CODENAME")-pgdg main" \
        > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends postgresql-16 postgresql-client-16; \
    # The postgresql-16 postinst auto-creates a 'main' cluster we don't use
    # (we manage our own PGDATA at /var/lib/postgresql/data). Drop it.
    pg_dropcluster --stop 16 main || true; \
    # --- s6-overlay v3 (noarch + arch-specific) ---
    case "$TARGETARCH" in \
        amd64) S6_ARCH=x86_64; S6_ARCH_SHA256="$S6_OVERLAY_X86_64_SHA256" ;; \
        *) echo "Unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-noarch.tar.xz" -o /tmp/s6-noarch.tar.xz; \
    curl -fsSL "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-${S6_ARCH}.tar.xz" -o /tmp/s6-arch.tar.xz; \
    echo "$S6_OVERLAY_NOARCH_SHA256  /tmp/s6-noarch.tar.xz" | sha256sum -c -; \
    echo "$S6_ARCH_SHA256  /tmp/s6-arch.tar.xz" | sha256sum -c -; \
    tar -C / -Jxpf /tmp/s6-noarch.tar.xz; \
    tar -C / -Jxpf /tmp/s6-arch.tar.xz; \
    rm -f /tmp/s6-*.tar.xz; \
    apt-get purge -y --auto-remove gnupg xz-utils; \
    rm -rf /var/lib/apt/lists/*

# ------------------------------------------------------------
# Python dependencies: the exact, hashed versions in requirements.txt (generated
# from requirements.in), the ones CI tested, also in a weekly no-cache rebuild.
# ------------------------------------------------------------
COPY backend/requirements-pip.txt backend/requirements.txt ./
# pip is upgraded to the hashed version in requirements-pip.txt before it installs
# anything (the base ships 24.0, which Trivy flags for sdist symlink extraction,
# CVE-2025-8869 et al), then removed along with wheel/setuptools: nothing in the
# running container installs packages, and leaving pip behind also leaves its
# vendored msgpack/pkg_resources — which pip declares in its own SBOM, so the
# scanner reports them as image findings.
RUN pip install --no-cache-dir --require-hashes -r requirements-pip.txt && \
    pip install --no-cache-dir --require-hashes -r requirements.txt && \
    { pip uninstall -y wheel setuptools || true; } && \
    { python -m pip uninstall -y pip || true; } && \
    # R4-29: the toolchain only exists so pip can fall back to building a
    # source dist. Purged in THIS layer, after the install, so it is available
    # if a wheel is ever missing for an arch but never reaches the final image.
    # (psycopg2-binary, Pillow and numpy all ship manylinux wheels today.)
    apt-get purge -y --auto-remove gcc libpq-dev && \
    rm -rf /var/lib/apt/lists/*

# ------------------------------------------------------------
# Application code, backup script, built frontend
# ------------------------------------------------------------
COPY backend/ .
COPY scripts/ /app/scripts/
COPY --from=frontend-builder /frontend/dist /app/static

# Assemble the build manifest the backend serves at /api/app-version. Combines
# the build-arg metadata with the captured OS-security package list.
RUN APP_VERSION="$APP_VERSION" GIT_SHA="$GIT_SHA" BUILD_DATE="$BUILD_DATE" python3 -c "import json,os; p='/app/patched-packages.txt'; pkgs=[l.strip() for l in open(p)][:120] if os.path.exists(p) else []; json.dump({'version':os.environ.get('APP_VERSION') or '0.0.0','git_sha':os.environ.get('GIT_SHA') or 'dev','build_date':os.environ.get('BUILD_DATE') or '','patched_packages':[x for x in pkgs if x]}, open('/app/build-info.json','w'))" && rm -f /app/patched-packages.txt

# s6 service tree + service scripts (docker/rootfs → /)
COPY docker/rootfs/ /

# Self-contained install assets: the exact compose + env + setup baked in, so a
# host with only Docker (private repo, no raw-GitHub access) can bootstrap via:
#   docker run --rm ghcr.io/aiulian25/gearcargo:latest install > gearcargo-install.sh
COPY docker-compose.yml .env.example setup.sh /install/
COPY docker/install/print-installer.sh /install/print-installer.sh
COPY docker/entrypoint.sh /usr/local/bin/gearcargo-entrypoint.sh

# ------------------------------------------------------------
# Users, directories, permissions
# (postgres & redis users are created above, with fixed IDs)
# ------------------------------------------------------------
RUN set -eux; \
    # The build stops here rather than publish an image that cannot read existing data.
    test "$(id -u postgres):$(id -g postgres)" = "$POSTGRES_UID:$POSTGRES_GID"; \
    test "$(id -u redis):$(id -g redis)" = "$REDIS_UID:$REDIS_GID"; \
    useradd -m -u 1000 gearcargo; \
    mkdir -p /app/volumes/attachments /app/volumes/backups/system \
             /app/uploads /app/volumes/logs \
             /var/lib/postgresql/data /run/gearcargo; \
    chown -R gearcargo:gearcargo /app/volumes /app/uploads /run/gearcargo; \
    chown postgres:postgres /var/lib/postgresql/data; \
    chmod 700 /var/lib/postgresql/data; \
    # Executable bits for s6 longrun 'run' scripts and our service scripts.
    chmod +x /etc/gearcargo/scripts/*.sh; \
    find /etc/s6-overlay/s6-rc.d -type f -name run -exec chmod +x {} +; \
    # /etc/cron.d entry must be root-owned and not group/other-writable.
    chown root:root /etc/cron.d/gearcargo; chmod 644 /etc/cron.d/gearcargo; \
    # Install helpers executable.
    chmod +x /install/print-installer.sh /install/setup.sh /usr/local/bin/gearcargo-entrypoint.sh

# Restart-oriented liveness only; deployment traffic gates use /health/ready.
# The same probe as the Compose files; curl -f exits non-zero on an error status (FIX-077).
HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
    CMD ["curl", "-f", "http://localhost:5000/health/live"]

EXPOSE 5000

# Thin wrapper: `install` prints the self-extracting installer; anything else
# hands off to the s6-overlay init (PID 1), which reaps zombies, forwards
# signals, and supervises the service tree.
ENTRYPOINT ["/usr/local/bin/gearcargo-entrypoint.sh"]
