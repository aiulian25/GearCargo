"""FIX-093: the operator guides' commands work and their settings reach the app."""
import base64
from pathlib import Path
import re
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[2]
GUIDES = ('README.md', 'DEPLOY.md', 'examples/.env.reference')
PUSH_KEY_GUIDES = (('README.md', '**Method 2: Using Python**'), ('DEPLOY.md', '### 4.7 Push Notifications'))
RETIRED_BACKUP_COMMAND = '/usr/local/bin/backup.sh'
PRIVATE_KEY_BYTES = 32
PUBLIC_KEY_BYTES = 65


def decoded(value):
    return base64.urlsafe_b64decode(value + '=' * (-len(value) % 4))


@pytest.mark.parametrize('guide, heading', PUSH_KEY_GUIDES)
def test_the_documented_push_key_command_makes_usable_keys(guide, heading):
    text = (ROOT / guide).read_text()
    program = re.search(r'python3 -c "\n(.*?)\n"', text[text.index(heading):], re.S).group(1)

    ran = subprocess.run([sys.executable, '-c', program], capture_output=True, text=True, timeout=60, check=True)

    keys = dict(line.split('=', 1) for line in ran.stdout.splitlines())
    assert len(decoded(keys['VAPID_PRIVATE_KEY'])) == PRIVATE_KEY_BYTES
    public = decoded(keys['VAPID_PUBLIC_KEY'])
    assert len(public) == PUBLIC_KEY_BYTES and public[0] == 4


@pytest.mark.parametrize('guide', GUIDES)
def test_no_guide_names_the_retired_backup_command(guide):
    assert RETIRED_BACKUP_COMMAND not in (ROOT / guide).read_text()


def test_the_env_reference_keeps_mounted_secrets_out_of_env():
    # Compose forwards neither from .env: they are read from secrets/ (mounted at /run/secrets).
    reference = (ROOT / 'examples/.env.reference').read_text()
    assert not re.search(r'^#?\s*(VAPID_PRIVATE_KEY|ENCRYPTION_KEYS_OLD)=', reference, re.M)
    assert 'secrets/vapid_private_key' in reference and 'secrets/encryption_keys_old' in reference
    compose = (ROOT / 'docker-compose.yml').read_text()
    assert 'VAPID_PRIVATE_KEY=' not in compose and 'ENCRYPTION_KEYS_OLD=' not in compose


# FIX-075: the restore guidance names only interfaces that exist, and no replace choice in Settings.
def test_the_restore_guidance_names_registered_interfaces(app):
    readme = (ROOT / 'README.md').read_text()
    section = readme[readme.index('### Restore from Backup'):readme.index('### Backup Regression Tests')]
    assert 'Choose merge or replace' not in section and 'merges' in section
    routes = {rule.rule for rule in app.url_map.iter_rules()}
    for path in set(re.findall(r'`(?:POST )?(/api/backup/system/[a-z]+)`', readme)):
        assert path in routes, path
    assert 'restore-system-archive' in app.cli.commands
    assert 'administrator screen' not in (ROOT / 'docs' / 'BACKUP_MIRROR.md').read_text()


# FIX-076: every relative Markdown link in the guides leads to a file in this repository.
MARKDOWN_LINK = re.compile(r'\]\(([^)\s]+)\)')
EXTERNAL = ('http://', 'https://', 'mailto:', '#')


def _guides():
    tracked = subprocess.run(['git', 'ls-files', '*.md'], cwd=ROOT, capture_output=True, text=True, check=True).stdout.split()
    return [ROOT / path for path in tracked if not path.startswith(('docs/audit/', '.claude/'))]


def test_every_relative_link_in_the_guides_resolves():
    broken = []
    for guide in _guides():
        for destination in MARKDOWN_LINK.findall(guide.read_text(errors='replace')):
            if destination.startswith(EXTERNAL):
                continue
            target = (guide.parent / destination.split('#', 1)[0]).resolve()
            if not target.exists():
                broken.append(f'{guide.relative_to(ROOT)} → {destination}')
    assert broken == []


def test_the_browser_scripts_name_an_existing_guide():
    for script in (ROOT / 'frontend' / 'browser-tests').glob('*.mjs'):
        for guide in re.findall(r'docs/[A-Za-z_]+\.md', script.read_text()):
            assert (ROOT / guide).exists(), f'{script.name} → {guide}'


# FIX-093 / FIX-117: the update-check settings in .env reach the app, and stay off by default.
@pytest.mark.parametrize('compose_file', ['docker-compose.yml', 'docker-compose.dev.yml'])
def test_the_update_check_settings_are_forwarded_with_the_default_off(compose_file, tmp_path):
    from tests.test_compose_first_administrator import needs_compose, render
    if needs_compose.mark.args[0]:
        pytest.skip('docker compose is not installed')
    default = render(compose_file, tmp_path, {})
    assert default['UPDATE_CHECK_ENABLED'] == 'false' and default['UPDATE_CHECK_REPO'] == 'aiulian25/GearCargo'
    environment = render(compose_file, tmp_path, {'UPDATE_CHECK_ENABLED': 'true', 'UPDATE_CHECK_REPO': 'owner/fork'})
    assert (environment['UPDATE_CHECK_ENABLED'], environment['UPDATE_CHECK_REPO']) == ('true', 'owner/fork')


# FIX-118: a local frontend build never enters the image build, which makes its own.
def test_the_docker_context_leaves_out_local_frontend_output():
    ignored = {line.strip() for line in (ROOT / '.dockerignore').read_text().splitlines()
               if line.strip() and not line.startswith('#')}
    assert {'frontend/dist', 'backend/static'} <= ignored
    assert not {'frontend/public', 'frontend/src', 'frontend'} & ignored


# FIX-198: the currency guidance promises only the corrections the forms and the API offer.
def test_the_currency_guidance_names_only_available_corrections():
    guide = (ROOT / 'docs' / 'FINANCIAL_TOTALS.md').read_text()
    assert 'keep the group and edit single records instead' not in guide
    assert 'Keep changes none of them' in guide and 'charging session' in guide
