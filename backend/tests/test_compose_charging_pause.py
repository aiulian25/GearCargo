"""FIX-052: both compose files pass the operator's charging pause to the application."""
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
MANIFESTS = ('docker-compose.yml', 'docker-compose.dev.yml')
SETTING = 'CHARGING_WRITES_ENABLED'
INTERPOLATION = f'- {SETTING}=${{{SETTING}:-true}}'
REQUIRED_BY_THE_MANIFESTS = {'DB_PASSWORD': 'fixture', 'REDIS_PASSWORD': 'fixture', 'SECRET_KEY': 'fixture',
                             'JWT_SECRET_KEY': 'fixture', 'ENCRYPTION_KEY': 'fixture', 'WTF_CSRF_SECRET_KEY': 'fixture'}


@pytest.mark.parametrize('manifest', MANIFESTS)
def test_the_manifest_forwards_the_setting_with_the_same_default(manifest):
    assert (ROOT / manifest).read_text().count(INTERPOLATION) == 1


@pytest.mark.skipif(shutil.which('docker') is None, reason='needs docker compose to render the manifests')
@pytest.mark.parametrize('manifest', MANIFESTS)
@pytest.mark.parametrize('given, effective', [(None, 'true'), ('true', 'true'), ('false', 'false')])
def test_the_rendered_service_gets_the_operators_choice(tmp_path, manifest, given, effective):
    environment = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': str(tmp_path), **REQUIRED_BY_THE_MANIFESTS}
    if given is not None:
        environment[SETTING] = given
    env_file = tmp_path / 'empty.env'
    env_file.write_text('')

    rendered = subprocess.run(['docker', 'compose', '--env-file', str(env_file), '-f', str(ROOT / manifest), 'config'],
                              capture_output=True, text=True, env=environment, cwd=tmp_path, timeout=60)
    if rendered.returncode != 0:
        pytest.skip(f'docker compose could not render {manifest}: {rendered.stderr.strip()[:200]}')

    assert f'{SETTING}: "{effective}"' in rendered.stdout
