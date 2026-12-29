"""FIX-004 (authentication review): the documented environment examples let the browser sign in on every address they name."""
import re
from pathlib import Path
from urllib.parse import urlparse

import pytest
from flask import Flask
from flask_wtf import CSRFProtect

from app.services import passkey_service
from app.services.cookie_csrf import init_cookie_csrf
from tests.test_compose_first_administrator import COMPOSE_FILES, needs_compose, render

ROOT = Path(__file__).resolve().parents[2]
SINGLE_HOST_HEADING = '### Complete .env Example'
SPLIT_HOST_MARKER = '<!-- split-host-example -->'
ORIGIN_SETTINGS = ('APP_URL', 'ADMIN_DOMAIN', 'USER_DOMAIN', 'CSRF_TRUSTED_ORIGINS', 'CORS_ORIGINS')
TOKEN_ROUTE = '/api/auth/csrf-token'
LOGIN_PAGE = '/login'
# The example the review reproduced: three names, with only the third trusted for sign-in.
EARLIER_EXAMPLE = {'APP_URL': 'https://gearcargo.yourdomain.com', 'ADMIN_DOMAIN': 'garaj.yourdomain.com',
                   'USER_DOMAIN': 'car.yourdomain.com', 'CSRF_TRUSTED_ORIGINS': '',
                   'CORS_ORIGINS': 'https://gearcargo.yourdomain.com'}


def example_after(document, marker):
    """The settings of the first fenced block after a marker, as written."""
    text = (ROOT / document).read_text()
    block = re.search(r'```\w*\n(.*?)```', text[text.index(marker):], re.S).group(1)
    settings = dict(line.split('=', 1) for line in block.splitlines() if re.match(r'^[A-Z_]+=', line))
    return {name: value.strip() for name, value in settings.items()}


def origins(setting):
    return [origin.strip() for origin in setting.split(',') if origin.strip()]


def token_status(settings, page_origin):
    """What the sign-in page at that address gets when it asks for the proof it needs to sign in."""
    app = Flask(__name__)
    app.config.update(APP_URL=settings['APP_URL'], SECRET_KEY='render-only',
                      CSRF_TRUSTED_ORIGINS=origins(settings.get('CSRF_TRUSTED_ORIGINS', '')))
    init_cookie_csrf(app, CSRFProtect())
    return app.test_client().get(TOKEN_ROUTE, headers={'Referer': page_origin + LOGIN_PAGE}).status_code


def role_origins(settings):
    return [f"https://{settings[name]}" for name in ('ADMIN_DOMAIN', 'USER_DOMAIN')]


def test_the_copyable_example_is_single_host():
    settings = example_after('README.md', SINGLE_HOST_HEADING)
    assert settings['ADMIN_DOMAIN'] == '' and settings['USER_DOMAIN'] == ''
    assert settings['CSRF_TRUSTED_ORIGINS'] == ''
    assert origins(settings['CORS_ORIGINS']) == [settings['APP_URL']]
    assert token_status(settings, settings['APP_URL']) == 200


def test_the_split_host_example_names_every_address_exactly():
    settings = example_after('DEPLOY.md', SPLIT_HOST_MARKER)
    expected = role_origins(settings)
    assert origins(settings['CSRF_TRUSTED_ORIGINS']) == expected
    assert origins(settings['CORS_ORIGINS']) == expected
    assert settings['APP_URL'] == expected[0]
    assert settings.get('TRUSTED_PROXY_COUNT') or settings.get('TRUSTED_PROXIES')


def test_each_documented_sign_in_page_gets_its_proof_and_the_earlier_example_did_not():
    settings = example_after('DEPLOY.md', SPLIT_HOST_MARKER)
    assert [token_status(settings, origin) for origin in role_origins(settings)] == [200, 200]
    assert [token_status(EARLIER_EXAMPLE, origin) for origin in role_origins(EARLIER_EXAMPLE)] == [403, 403]
    assert token_status(settings, 'https://elsewhere.example.invalid') == 403


def test_two_addresses_still_make_one_passkey_site_the_first(app):
    settings = example_after('DEPLOY.md', SPLIT_HOST_MARKER)
    with app.app_context():
        app.config.update(APP_URL=settings['APP_URL'], CSRF_TRUSTED_ORIGINS=origins(settings['CSRF_TRUSTED_ORIGINS']))
        site, allowed = passkey_service.relying_party()
    assert site == settings['ADMIN_DOMAIN'] == urlparse(settings['APP_URL']).hostname
    assert allowed == role_origins(settings)


@needs_compose
@pytest.mark.parametrize('compose_file', COMPOSE_FILES)
@pytest.mark.parametrize('document, marker', [('README.md', SINGLE_HOST_HEADING), ('DEPLOY.md', SPLIT_HOST_MARKER)])
def test_both_manifests_pass_the_documented_origins_through(compose_file, document, marker, tmp_path):
    settings = {name: value for name, value in example_after(document, marker).items() if name in ORIGIN_SETTINGS}
    rendered = render(compose_file, tmp_path, settings)
    assert {name: rendered[name] for name in settings} == settings
