"""Tests for GET /api/app-version (build manifest for the in-app update check)."""

import pytest
import json

import app.routes.system as system


def _reset_cache():
    system._BUILD_INFO_CACHE = None


def test_app_version_requires_auth(client):
    _reset_cache()
    resp = client.get('/api/app-version')
    assert resp.status_code == 401


def test_app_version_returns_manifest(client, user, auth_headers, tmp_path, monkeypatch):
    _reset_cache()
    info = {
        'version': '1.2.3',
        'git_sha': 'abc1234',
        'build_date': '2026-07-06T04:00:00Z',
        'patched_packages': ['libc6 2.36-9+deb12u4', 'openssl 3.0.14-1~deb12u2'],
    }
    p = tmp_path / 'build-info.json'
    p.write_text(json.dumps(info))
    monkeypatch.setenv('BUILD_INFO_PATH', str(p))

    resp = client.get('/api/app-version', headers=auth_headers(user.id))
    assert resp.status_code == 200
    body = resp.get_json()
    assert body['version'] == '1.2.3'
    assert body['git_sha'] == 'abc1234'
    assert body['build_date'] == '2026-07-06T04:00:00Z'
    assert 'libc6 2.36-9+deb12u4' in body['patched_packages']


def test_app_version_missing_file_returns_dev_defaults(client, user, auth_headers, monkeypatch):
    _reset_cache()
    monkeypatch.setenv('BUILD_INFO_PATH', '/nonexistent/build-info.json')
    resp = client.get('/api/app-version', headers=auth_headers(user.id))
    assert resp.status_code == 200
    body = resp.get_json()
    assert body['git_sha'] == 'dev'
    assert body['version'] == '0.0.0'
    assert body['patched_packages'] == []


def test_latest_release_absent_when_check_disabled(app, client, user, auth_headers, monkeypatch):
    _reset_cache()
    app.config['UPDATE_CHECK_ENABLED'] = False
    # Even if the fetch would return something, it must not be called/included.
    monkeypatch.setattr(system, '_fetch_latest_release',
                        lambda: {'version': '9.9.9', 'url': 'x', 'published_at': 'y'})
    resp = client.get('/api/app-version', headers=auth_headers(user.id))
    assert 'latest_release' not in resp.get_json()


def test_latest_release_included_when_enabled(app, client, user, auth_headers, monkeypatch):
    _reset_cache()
    app.config['UPDATE_CHECK_ENABLED'] = True
    # F51 — a real (non-dev) baked manifest so the release check actually runs
    # (dev builds now skip it).
    monkeypatch.setattr(system, '_load_build_info', lambda: {
        'version': '1.2.0', 'git_sha': 'abc1234', 'build_date': '2026-07-01',
        'patched_packages': [],
    })
    monkeypatch.setattr(system, '_fetch_latest_release',
                        lambda: {'version': '1.3.0',
                                 'url': 'https://github.com/aiulian25/GearCargo/releases/tag/v1.3.0',
                                 'published_at': '2026-08-01T00:00:00Z'})
    body = client.get('/api/app-version', headers=auth_headers(user.id)).get_json()
    assert body['is_dev'] is False
    assert body['latest_release']['version'] == '1.3.0'
    assert 'releases/tag/v1.3.0' in body['latest_release']['url']


# --- F51: dev builds are exempt from the release comparison -------------------

def test_dev_build_flags_is_dev_and_skips_release_check(app, client, user, auth_headers, monkeypatch):
    """No build-info file → dev default; the release lookup must be skipped and
    never even called, so a dev rebuild can't produce a false update prompt."""
    _reset_cache()
    monkeypatch.setenv('BUILD_INFO_PATH', '/nonexistent/build-info.json')
    app.config['UPDATE_CHECK_ENABLED'] = True
    app.config['UPDATE_CHECK_REPO'] = 'aiulian25/GearCargo'

    called = []
    monkeypatch.setattr(system, '_fetch_latest_release',
                        lambda: called.append(1) or {'version': '9.9.9', 'url': 'x'})

    body = client.get('/api/app-version', headers=auth_headers(user.id)).get_json()
    assert body['is_dev'] is True
    assert body['git_sha'] == 'dev'
    assert 'latest_release' not in body
    assert called == []                          # _fetch_latest_release NOT called


def test_version_zero_is_treated_as_dev(app, client, user, auth_headers, monkeypatch):
    """A manifest with a real git_sha but version 0.0.0 still counts as dev."""
    _reset_cache()
    monkeypatch.setattr(system, '_load_build_info', lambda: {
        'version': '0.0.0', 'git_sha': 'somesha', 'build_date': '', 'patched_packages': [],
    })
    app.config['UPDATE_CHECK_ENABLED'] = True
    monkeypatch.setattr(system, '_fetch_latest_release',
                        lambda: {'version': '9.9.9', 'url': 'x'})
    body = client.get('/api/app-version', headers=auth_headers(user.id)).get_json()
    assert body['is_dev'] is True
    assert 'latest_release' not in body


def test_fetch_latest_release_rejects_bad_repo(app):
    # A malformed repo config must short-circuit to None (no request attempted).
    with app.app_context():
        app.config['UPDATE_CHECK_REPO'] = 'not a repo; rm -rf'
        assert system._fetch_latest_release() is None


# FIX-116: the build records the version each package was upgraded to, not the one it replaced.
def _dockerfile_step(marker):
    from pathlib import Path
    dockerfile = (Path(__file__).resolve().parents[2] / 'Dockerfile').read_text()
    return next(line for line in dockerfile.splitlines() if marker in line)


def _recorded_packages(simulated, tmp_path):
    import re
    import subprocess
    script = re.search(r"sed -n '([^']+)'", _dockerfile_step('patched-packages.txt')).group(1)
    listed = subprocess.run(['sed', '-n', script], input=simulated, capture_output=True, text=True, check=True).stdout
    (tmp_path / 'patched-packages.txt').write_text(listed)
    manifest = _dockerfile_step('build-info.json')
    program = re.search(r'python3 -c "(.*)" &&', manifest).group(1).replace('/app/', f'{tmp_path}/')
    subprocess.run(['python3', '-c', program], check=True)
    import json
    return json.loads((tmp_path / 'build-info.json').read_text())['patched_packages']


def test_the_build_records_the_upgraded_versions(tmp_path):
    simulated = '\n'.join([
        'Reading package lists...',
        'Inst demo [1.0] (2.0 Debian:12.9/stable [amd64])',
        'Inst libdemo:arm64 [1.0-1] (1.0-2 Debian-Security:12/stable-security [arm64]) []',
        'Inst fresh (3.1 Debian:12.9/stable [all])',
        'Conf demo (2.0 Debian:12.9/stable [amd64])',
    ]) + '\n'
    assert _recorded_packages(simulated, tmp_path) == ['demo 2.0', 'libdemo:arm64 1.0-2', 'fresh 3.1']


def test_no_upgrades_record_an_empty_list_and_a_long_list_is_capped(tmp_path):
    assert _recorded_packages('Reading package lists...\n0 upgraded\n', tmp_path) == []
    many = ''.join(f'Inst package{number} [1] (2 stable [amd64])\n' for number in range(130))
    recorded = _recorded_packages(many, tmp_path)
    assert len(recorded) == 120 and recorded[0] == 'package0 2'


# FIX-117: each repository's outcome is kept for its time, whatever the shared cache is doing.
POLL_SECONDS = (0, 1, 899, 901, 21599, 21601)


class _Clock:
    now = 0.0

    def time(self):
        return self.now


class _WorkingRedis:
    def __init__(self, clock):
        self.clock, self.stored = clock, {}

    def get(self, key):
        value = self.stored.get(key)
        return value[1] if value and self.clock.now < value[0] else None

    def setex(self, key, ttl, value):
        self.stored[key] = (self.clock.now + ttl, value)


class _BrokenRedis:
    def get(self, key):
        raise ConnectionError('redis down')

    def setex(self, key, ttl, value):
        raise ConnectionError('redis down')


def _release_calls(app, monkeypatch, provider_status, redis_kind, repositories=('owner/app',)):
    from types import SimpleNamespace
    from app.routes import system
    clock = _Clock()
    redis = {'working': _WorkingRedis(clock), 'absent': None, 'broken': _BrokenRedis()}[redis_kind]
    calls = []

    def get(url, **_kwargs):
        calls.append((round(clock.now), url.split('/repos/')[1].split('/releases')[0]))
        body = {'tag_name': 'v9.9.9', 'html_url': 'https://example.invalid/r', 'published_at': ''}
        return SimpleNamespace(status_code=provider_status, json=lambda: body)

    monkeypatch.setattr(system, '_release_fallback', {})
    monkeypatch.setattr(system, '_get_redis', lambda: redis)
    monkeypatch.setattr(system.time, 'time', clock.time)
    monkeypatch.setattr(system.requests, 'get', get)
    with app.app_context():
        for second in POLL_SECONDS:
            clock.now = float(second)
            for repository in repositories:
                app.config['UPDATE_CHECK_REPO'] = repository
                system._fetch_latest_release()
    return calls


@pytest.mark.parametrize('redis_kind', ['working', 'absent', 'broken'])
@pytest.mark.parametrize('status, expected', [(200, [0, 21601]), (503, [0, 901, 21599])])
def test_the_release_lookup_is_repeated_only_when_its_outcome_expires(app, monkeypatch, redis_kind, status, expected):
    calls = _release_calls(app, monkeypatch, status, redis_kind)
    assert [second for second, _ in calls] == expected


def test_each_repository_keeps_its_own_outcome(app, monkeypatch):
    calls = _release_calls(app, monkeypatch, 200, 'absent', repositories=('owner/app', 'owner/other'))
    assert calls == [(0, 'owner/app'), (0, 'owner/other'), (21601, 'owner/app'), (21601, 'owner/other')]
