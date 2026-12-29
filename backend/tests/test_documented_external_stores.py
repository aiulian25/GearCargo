"""FIX-005 (authentication review): the documented way to use an external PostgreSQL or Redis reaches the container."""
import json
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import urlparse

import pytest

from tests.test_compose_first_administrator import (
    COMPOSE_FILES, REQUIRED_BY_COMPOSE, RENDER_TIMEOUT_SECONDS, SERVICE, needs_compose)

ROOT = Path(__file__).resolve().parents[2]
GUIDE = 'DEPLOY.md'
OVERRIDES = {'db': '<!-- external-db-override -->', 'redis': '<!-- external-redis-override -->'}
STORE_URLS = ('DATABASE_URL', 'REDIS_URL', 'RATELIMIT_STORAGE_URL')
EMBEDDED_HOST = '127.0.0.1'
EXTERNAL = {'DATABASE_URL': 'postgresql://render:render-only@db.example.invalid:5432/gearcargo',
            'REDIS_URL': 'redis://:render-only@redis.example.invalid:6379/0',
            'RATELIMIT_STORAGE_URL': 'redis://:render-only@redis.example.invalid:6379/1'}
EXTERNAL_HOSTS = {name: urlparse(url).hostname for name, url in EXTERNAL.items()}
MOVED_BY = {'db': ('DATABASE_URL',), 'redis': ('REDIS_URL', 'RATELIMIT_STORAGE_URL')}
SELECTIONS = [(), ('db',), ('redis',), ('db', 'redis')]


def documented_override(marker):
    text = (ROOT / GUIDE).read_text()
    return re.search(r'```yaml\n(.*?)```', text[text.index(marker):], re.S).group(1)


def render(compose_file, tmp_path, selected, settings):
    """(hosts, Redis database numbers) the container would get; credentials are never returned."""
    env_file = tmp_path / 'render.env'
    values = {**{name: 'render-only' for name in REQUIRED_BY_COMPOSE}, **settings}
    env_file.write_text(''.join(f'{name}={value}\n' for name, value in values.items()))
    files = [str(ROOT / compose_file)]
    for kind in selected:
        override = tmp_path / f'docker-compose.external-{kind}.yml'
        override.write_text(documented_override(OVERRIDES[kind]))
        files.append(str(override))
    command = ['docker', 'compose', '--env-file', str(env_file)]
    for path in files:
        command += ['-f', path]
    # A value in the surrounding shell would win over the environment file, as CI's own database URL did.
    clean = {name: value for name, value in os.environ.items() if name not in STORE_URLS}
    result = subprocess.run([*command, 'config', '--format', 'json'], capture_output=True, text=True,
                            timeout=RENDER_TIMEOUT_SECONDS, cwd=tmp_path, env=clean)
    if result.returncode != 0:
        return None
    environment = json.loads(result.stdout)['services'][SERVICE]['environment']
    parsed = {name: urlparse(environment[name]) for name in STORE_URLS}
    hosts = {name: url.hostname for name, url in parsed.items()}
    databases = {name: parsed[name].path.lstrip('/') for name in ('REDIS_URL', 'RATELIMIT_STORAGE_URL')}
    return hosts, databases


@needs_compose
@pytest.mark.parametrize('compose_file', COMPOSE_FILES)
def test_urls_in_the_environment_file_alone_change_nothing(compose_file, tmp_path):
    hosts, databases = render(compose_file, tmp_path, (), EXTERNAL)
    assert hosts == dict.fromkeys(STORE_URLS, EMBEDDED_HOST)
    assert databases == {'REDIS_URL': '0', 'RATELIMIT_STORAGE_URL': '1'}


@needs_compose
@pytest.mark.parametrize('compose_file', COMPOSE_FILES)
@pytest.mark.parametrize('selected', SELECTIONS, ids=['embedded', 'sql-only', 'redis-only', 'both'])
def test_only_the_selected_stores_move(compose_file, tmp_path, selected):
    hosts, databases = render(compose_file, tmp_path, selected, EXTERNAL)
    moved = {name for kind in selected for name in MOVED_BY[kind]}
    assert hosts == {name: EXTERNAL_HOSTS[name] if name in moved else EMBEDDED_HOST for name in STORE_URLS}
    # The two Redis uses keep their own database, embedded or external.
    assert databases == {'REDIS_URL': '0', 'RATELIMIT_STORAGE_URL': '1'}


@needs_compose
@pytest.mark.parametrize('compose_file', COMPOSE_FILES)
@pytest.mark.parametrize('kind', sorted(OVERRIDES))
def test_an_override_without_its_value_refuses_to_start(compose_file, tmp_path, kind):
    assert render(compose_file, tmp_path, (kind,), {}) is None


def test_the_guides_say_that_the_environment_file_alone_is_not_enough():
    guide = (ROOT / GUIDE).read_text()
    assert 'is not enough' in guide and '-f docker-compose.yml -f docker-compose.external-db.yml' in guide
    assert 'DEPLOY.md#152-dual-mode-external-database--redis' in (ROOT / 'README.md').read_text()
    assert '## 15' in guide and '### 15.2 Dual-mode (external database / Redis)' in guide
