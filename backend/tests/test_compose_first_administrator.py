"""FIX-008: the documented first-administrator settings reach the container through both Compose files.

The settings are optional. Left out, nothing is created and the first person
to register becomes the administrator, as before.
"""
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from app import db, init_default_admin
from app.models import User
from tests.test_first_administrator import CREATED, register

ROOT = Path(__file__).resolve().parents[2]
COMPOSE_FILES = ('docker-compose.yml', 'docker-compose.dev.yml')
ENVIRONMENT_EXAMPLES = ('.env.example', 'examples/.env.reference')
SERVICE = 'gearcargo'
FORWARDED = {
    'ADMIN_EMAIL': '- ADMIN_EMAIL=${ADMIN_EMAIL:-}',
    'ADMIN_USERNAME': '- ADMIN_USERNAME=${ADMIN_USERNAME:-admin}',
    'ADMIN_PASSWORD': '- ADMIN_PASSWORD=${ADMIN_PASSWORD:-}',
}
DEFAULT_USERNAME = 'admin'
MINIMUM_PASSWORD_LENGTH = 12
DISPOSABLE = {'ADMIN_EMAIL': 'first@example.invalid', 'ADMIN_USERNAME': 'firstowner',
              'ADMIN_PASSWORD': 'Disposable-Render-Value-1'}
# Compose refuses to render without the values it has no default for.
REQUIRED_BY_COMPOSE = ('SECRET_KEY', 'JWT_SECRET_KEY', 'WTF_CSRF_SECRET_KEY', 'ENCRYPTION_KEY', 'DB_PASSWORD',
                       'REDIS_PASSWORD', 'APP_URL')
RENDER_TIMEOUT_SECONDS = 60
needs_compose = pytest.mark.skipif(
    shutil.which('docker') is None
    or subprocess.run(['docker', 'compose', 'version'], capture_output=True).returncode != 0,
    reason='docker compose is not installed')


def environment_lines(compose_file):
    return [line.strip() for line in (ROOT / compose_file).read_text().splitlines()]


@pytest.mark.parametrize('compose_file', COMPOSE_FILES)
def test_each_manifest_forwards_the_three_settings_once(compose_file):
    lines = environment_lines(compose_file)
    for name, mapping in FORWARDED.items():
        assert lines.count(mapping) == 1, (compose_file, name)
        assert sum(line.startswith(f'- {name}=') for line in lines) == 1, (compose_file, name)


@pytest.mark.parametrize('example', ENVIRONMENT_EXAMPLES)
def test_the_environment_examples_offer_the_settings_without_a_value(example):
    text = (ROOT / example).read_text()
    for name in FORWARDED:
        offered = [line for line in text.splitlines() if line.lstrip('# ').startswith(f'{name}=')]
        assert len(offered) == 1, (example, name)
        # No example password or address that someone could start an instance with.
        assert offered[0].lstrip('# ') in (f'{name}=', f'{name}={DEFAULT_USERNAME}'), (example, name)
    assert f'{MINIMUM_PASSWORD_LENGTH} characters' in text


def render(compose_file, tmp_path, settings):
    env_file = tmp_path / 'render.env'
    values = {**{name: 'render-only' for name in REQUIRED_BY_COMPOSE}, **settings}
    env_file.write_text(''.join(f'{name}={value}\n' for name, value in values.items()))
    clean = {name: value for name, value in os.environ.items() if not name.startswith('ADMIN_')}
    result = subprocess.run(
        ['docker', 'compose', '--env-file', str(env_file), '-f', str(ROOT / compose_file), 'config', '--format', 'json'],
        capture_output=True, text=True, timeout=RENDER_TIMEOUT_SECONDS, env=clean, cwd=tmp_path)
    assert result.returncode == 0, 'docker compose config failed'
    return json.loads(result.stdout)['services'][SERVICE]['environment']


@needs_compose
@pytest.mark.parametrize('compose_file', COMPOSE_FILES)
def test_rendered_manifest_carries_the_values_exactly(compose_file, tmp_path):
    rendered = render(compose_file, tmp_path, DISPOSABLE)
    assert {name: rendered[name] for name in FORWARDED} == DISPOSABLE


@needs_compose
@pytest.mark.parametrize('compose_file', COMPOSE_FILES)
@pytest.mark.parametrize('settings', [{}, {'ADMIN_EMAIL': '', 'ADMIN_USERNAME': '', 'ADMIN_PASSWORD': ''}],
                         ids=['left out', 'left empty'])
def test_omitted_settings_render_empty_with_the_default_username(compose_file, tmp_path, settings):
    rendered = render(compose_file, tmp_path, settings)
    assert {name: rendered[name] for name in FORWARDED} == {
        'ADMIN_EMAIL': '', 'ADMIN_USERNAME': DEFAULT_USERNAME, 'ADMIN_PASSWORD': ''}


def start(app, monkeypatch, settings):
    for name in FORWARDED:
        monkeypatch.delenv(name, raising=False)
    for name, value in settings.items():
        monkeypatch.setenv(name, value)
    with app.app_context():
        init_default_admin(app)
        db.session.remove()
        return [(user.email, user.username, user.is_admin, user.must_change_password) for user in User.query]


def test_a_fresh_start_makes_one_account_and_a_restart_keeps_it(app, monkeypatch):
    expected = [(DISPOSABLE['ADMIN_EMAIL'], DISPOSABLE['ADMIN_USERNAME'], True, True)]
    assert start(app, monkeypatch, DISPOSABLE) == expected
    assert start(app, monkeypatch, DISPOSABLE) == expected
    # The values can be removed once used; a later start changes nothing.
    assert start(app, monkeypatch, {}) == expected
    assert start(app, monkeypatch, {**DISPOSABLE, 'ADMIN_EMAIL': 'second@example.invalid'}) == expected


def test_what_compose_renders_for_omitted_settings_creates_nobody(app, monkeypatch):
    rendered_when_omitted = {'ADMIN_EMAIL': '', 'ADMIN_USERNAME': DEFAULT_USERNAME, 'ADMIN_PASSWORD': ''}
    assert start(app, monkeypatch, rendered_when_omitted) == []
    # The existing flow is untouched: the first person to register becomes the administrator.
    assert register(app, 0).status_code == CREATED
    with app.app_context():
        assert [user.is_admin for user in User.query] == [True]


def test_a_password_shorter_than_the_documented_minimum_creates_nobody(app, monkeypatch):
    short = {**DISPOSABLE, 'ADMIN_PASSWORD': 'x' * (MINIMUM_PASSWORD_LENGTH - 1)}
    assert start(app, monkeypatch, short) == []
    assert len(start(app, monkeypatch, {**DISPOSABLE, 'ADMIN_PASSWORD': 'x' * MINIMUM_PASSWORD_LENGTH})) == 1
