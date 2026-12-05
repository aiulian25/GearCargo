"""Security questions are gone: nobody can read them or trade answers for a password-reset token (audit H-3).

The public recovery routes showed any account's questions to a stranger, answered differently for a missing
account, an account without questions and wrong answers, stopped checking at the first wrong answer, and gave a
reset token for the right answers. No screen of the app ever used them. Passwords are recovered by e-mail link.
"""
import importlib.util
from pathlib import Path

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine, inspect, text
from werkzeug.exceptions import HTTPException

from app import db
from app.routes import auth

MIGRATION_FILE = Path(__file__).parents[1] / 'migrations/versions/remove_security_questions.py'
NEW_PASSWORD = 'NewStrongerPass123!'
ACCOUNT_EMAIL = 'test@example.com'
RECOVERY_REQUESTS = (
    ('/api/auth/password/recover/questions', {'email': ACCOUNT_EMAIL}),
    ('/api/auth/password/recover/verify-answers', {'email': ACCOUNT_EMAIL, 'answers': ['rex', 'cluj']}),
    ('/api/auth/password/recover/reset', {'reset_token': 'guessed', 'new_password': NEW_PASSWORD}),
)
FORMER_ROUTES = (
    *(('POST', path) for path, _body in RECOVERY_REQUESTS),
    ('GET', '/api/auth/security-questions/available'),
    ('GET', '/api/auth/security-questions'),
    ('POST', '/api/auth/security-questions'),
    ('POST', '/api/auth/security-questions/first-time'),
)
# A GET for any path the API does not know falls through to the web app's files and page (both catch every
# path); other methods match nothing.
WEB_APP_ROUTES = ('static', 'serve_spa')
UNROUTED = (None, *WEB_APP_ROUTES)
DISCLOSED_KEYS = ('questions', 'reset_token')
STORED_QUESTIONS = '[{"question": "First pet?", "answer_hash": "pbkdf2:sha256:600000$salt$hash"}]'
PREVIOUS_SCHEMA = 'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, security_questions JSON, security_questions_set_at DATETIME)'
PREVIOUS_ROW = f"INSERT INTO users VALUES (1, 'owner@example.invalid', '{STORED_QUESTIONS}', '2026-11-01 03:00:00')"
OK = 200
CLIENT_ERROR = 400


@pytest.fixture()
def migration():
    spec = importlib.util.spec_from_file_location('remove_security_questions', MIGRATION_FILE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture()
def connection():
    engine = create_engine('sqlite://')
    with engine.begin() as open_connection:
        open_connection.execute(text(PREVIOUS_SCHEMA))
        open_connection.execute(text(PREVIOUS_ROW))
        yield open_connection
    engine.dispose()


def user_columns(connection):
    return {column['name'] for column in inspect(connection).get_columns('users')}


def routed_endpoint(app, method, path):
    try:
        endpoint, _arguments = app.url_map.bind('localhost').match(path, method=method)
    except HTTPException:
        return None
    return endpoint


def test_no_api_view_answers_the_former_security_question_routes(app):
    for method, path in FORMER_ROUTES:
        assert routed_endpoint(app, method, path) in UNROUTED, (method, path)


def test_a_stranger_gets_no_questions_and_no_reset_token(app, user):
    client = app.test_client()
    for path, body in RECOVERY_REQUESTS:
        response = client.post(path, json=body)
        assert response.status_code >= CLIENT_ERROR, (path, response.status_code)
        answer = response.get_json(silent=True) or {}
        assert [key for key in DISCLOSED_KEYS if key in answer] == [], path

    db.session.refresh(user)
    assert user.password_reset_token is None


def test_the_account_no_longer_reports_security_questions(app, user, auth_headers):
    response = app.test_client().get('/api/auth/me', headers=auth_headers(user.id))

    assert response.status_code == OK
    assert [key for key in response.get_json() if 'security_questions' in key] == []


def test_password_recovery_by_email_link_still_works(app, user, monkeypatch):
    monkeypatch.setattr(auth, 'check_password_breach', lambda password: 0)
    token = user.generate_reset_token()

    response = app.test_client().post('/api/auth/password-reset/verify', json={'token': token, 'new_password': NEW_PASSWORD})

    assert response.status_code == OK, response.get_json()
    db.session.refresh(user)
    assert user.check_password(NEW_PASSWORD)


def test_the_upgrade_erases_stored_questions_and_keeps_the_account(migration, connection):
    with Operations.context(MigrationContext.configure(connection)):
        migration.upgrade()

    assert user_columns(connection) == {'id', 'email'}
    assert connection.execute(text('SELECT email FROM users')).scalars().all() == ['owner@example.invalid']


def test_the_downgrade_restores_empty_columns(migration, connection):
    with Operations.context(MigrationContext.configure(connection)):
        migration.upgrade()
        migration.downgrade()

    assert set(migration.DROPPED_COLUMNS) <= user_columns(connection)
    rows = connection.execute(text('SELECT email, security_questions, security_questions_set_at FROM users')).all()
    assert [tuple(row) for row in rows] == [('owner@example.invalid', None, None)]
