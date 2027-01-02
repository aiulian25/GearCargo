import os
import secrets
from datetime import datetime, timedelta
from app.utils.timeutils import utc_naive_now

import jwt
import pytest

from app import create_app, db
from app.config import TestingConfig
from app.models import User


@pytest.fixture(autouse=True)
def _forget_recent_price_fetches():
    """The price service remembers a provider call per worker for a minute (FIX-285); each test starts cold."""
    from app.services import fuel_price_service
    fuel_price_service._recent_fetches.clear()


@pytest.fixture()
def app(tmp_path):
    db_path = tmp_path / "test.sqlite"
    volumes_path = tmp_path / "volumes"
    uploads_path = tmp_path / "uploads"
    backups_path = tmp_path / "backups"

    volumes_path.mkdir(parents=True, exist_ok=True)
    uploads_path.mkdir(parents=True, exist_ok=True)
    backups_path.mkdir(parents=True, exist_ok=True)

    class LocalTestingConfig(TestingConfig):
        # R4-38: production runs Postgres. Set TEST_DATABASE_URL to run the whole
        # suite against it (CI does, as a second pass) — SQLite silently accepts
        # values Postgres rejects, so a SQLite-only suite cannot see them. The
        # drop_all() teardown below keeps consecutive tests isolated either way.
        # SQLite runs here leave foreign keys unenforced, so ON DELETE actions do not
        # run; a test that depends on them enforces them itself, as
        # test_successor_after_parent_delete.py does (FIX-216).
        SQLALCHEMY_DATABASE_URI = (
            os.environ.get('TEST_DATABASE_URL') or f"sqlite:///{db_path}"
        )
        # 32+ bytes: PyJWT >= 2.12 warns below the RFC 7518 §3.2 minimum for
        # HS256, and production refuses to start on a weak secret anyway — so a
        # short test key was both noisy and unrepresentative.
        JWT_SECRET_KEY = "test-jwt-secret-0123456789abcdef0123456789abcdef"
        SECRET_KEY = "test-secret-0123456789abcdef0123456789abcdef"
        REDIS_URL = "redis://localhost:6379/15"
        SESSION_TYPE = "filesystem"
        SESSION_FILE_DIR = str(tmp_path / "flask_session")
        VOLUMES_PATH = str(volumes_path)
        UPLOAD_FOLDER = str(uploads_path)
        BACKUP_FOLDER = str(backups_path)

    flask_app = create_app(LocalTestingConfig)

    # Tests never contact the rate provider or a shared rate cache. Tests
    # exercising refreshes install their own controlled provider and store.
    from app.services.exchange_rates import RateCache
    flask_app.extensions['exchange_rates'] = RateCache(None)

    with flask_app.app_context():
        db.create_all()

    yield flask_app

    with flask_app.app_context():
        db.session.remove()
        db.drop_all()
        # Every test builds a fresh app, so a fresh engine and pool. Close the
        # pool now instead of whenever the garbage collector reaches it: on
        # PostgreSQL the lingering pools exhaust max_connections (100) part-way
        # through the suite ("too many clients already").
        db.engine.dispose()


@pytest.fixture()
def client(app):
    return app.test_client()


@pytest.fixture()
def user(app):
    # Keep the app context open for the whole test (yield, not return): the
    # User stays attached to a live session, so accessing user.id / attributes
    # in later app contexts doesn't raise "weakly-referenced object no longer
    # exists" (expire-on-commit would otherwise try to reload via a dead session).
    with app.app_context():
        user = User(
            username="testuser",
            email="test@example.com",
            is_active=True,
            is_admin=False,
        )
        user.set_password("StrongPass123!")
        db.session.add(user)
        db.session.commit()
        db.session.refresh(user)
        yield user


@pytest.fixture()
def auth_headers(app):
    def _build(user_id, is_admin=False, jti=None):
        # Each synthetic sign-in needs its own identity, just like real login.
        # Reusing one ID across owners/revocations would revive old credentials.
        jti = jti or secrets.token_urlsafe(16)
        payload = {
            "user_id": user_id,
            "type": "access",
            "is_admin": is_admin,
            "jti": jti,
            "exp": utc_naive_now() + timedelta(hours=1),
        }
        token = jwt.encode(payload, app.config["JWT_SECRET_KEY"], algorithm="HS256")
        # Every JWT authorization requires a valid durable session, regardless
        # of Redis availability. Cache entries alone cannot authorize requests.
        # Register the session the same way login does so the token is accepted.
        from app.routes.auth import create_session
        with app.test_request_context():
            create_session(user_id, jti)
        return {"Authorization": f"Bearer {token}"}

    return _build


@pytest.fixture()
def sent_pushes(monkeypatch):
    """Every push the code under test asks for, recorded instead of delivered."""
    pushes = []

    def record(user_id, title, body, data=None, tag=None):
        pushes.append({'user_id': user_id, 'title': title, 'body': body, 'data': data, 'tag': tag})
        return 1

    monkeypatch.setattr('app.routes.push.send_push_to_user', record)
    return pushes
