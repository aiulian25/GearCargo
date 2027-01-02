"""Regression tests for M3: API 404s must be JSON, not the SPA shell with 200.

The 404 handler branched on `'/api/' in str(e)`, but str(e) is Werkzeug's
description ("404 Not Found: The requested URL…") which never contains '/api/'.
So a `get_or_404` miss on a REAL API route (e.g. admin users) returned
index.html with HTTP 200 — an invisible error for API consumers. The handler now
branches on request.path.
"""

from app import db
from app.models import User


def _admin(email="adm404@example.com"):
    u = User(username=email.split("@")[0], email=email, is_active=True, is_admin=True)
    u.set_password("StrongPass123!")
    db.session.add(u)
    db.session.commit()
    return u


def test_api_get_or_404_returns_json_not_html(app, client, auth_headers):
    """An admin get_or_404 miss returns a JSON 404 (was HTML 200)."""
    with app.app_context():
        aid = _admin().id

    resp = client.get("/api/admin/users/999999", headers=auth_headers(aid, is_admin=True))
    assert resp.status_code == 404, (resp.status_code, resp.data[:120])
    assert resp.is_json, resp.content_type
    assert resp.get_json() == {"error": "Not found"}
    # Must NOT be the SPA shell.
    assert b"<!doctype html" not in resp.data.lower()


def test_unknown_non_api_route_serves_spa_shell(app, client):
    """A non-/api/ 404 routes to the SPA handler and serves the index.html shell
    (200 HTML), never the API JSON 404.

    The SPA fallback needs a built index.html to serve. The release image bundles
    it, but a backend-only CI checkout has no frontend build — so we ensure a
    minimal index.html exists (cleaning up only what we create) to make this
    deterministic in both environments.
    """
    import os

    index_path = os.path.join(app.static_folder, "index.html")
    created = False
    if not os.path.exists(index_path):
        os.makedirs(app.static_folder, exist_ok=True)
        with open(index_path, "w", encoding="utf-8") as fh:
            fh.write("<!doctype html><html><head><title>GearCargo</title></head><body></body></html>")
        created = True

    try:
        resp = client.get("/some/client/side/route")
        assert resp.status_code == 200, resp.data[:200]
        assert not resp.is_json  # never the API JSON 404 (the M3 regression)
        assert b"<!doctype html" in resp.data.lower() or b"<html" in resp.data.lower()
    finally:
        if created:
            os.remove(index_path)


# FIX-119: a missing build file is a 404, while app pages, dotted routes and present files keep working.
import os

import pytest


@pytest.fixture()
def built_shell(app):
    """A minimal build in the static folder, cleaned up afterwards (only what this test creates)."""
    created = []
    assets = os.path.join(app.static_folder, 'assets')
    for folder in (app.static_folder, assets):
        if not os.path.isdir(folder):
            os.makedirs(folder)
            created.append(folder)
    for path, body in ((os.path.join(app.static_folder, 'index.html'), '<!doctype html><html><body>shell</body></html>'),
                       (os.path.join(assets, 'present.abc123.js'), 'export const present = true')):
        if not os.path.exists(path):
            with open(path, 'w', encoding='utf-8') as stream:
                stream.write(body)
            created.append(path)
    yield
    for path in reversed(created):
        (os.rmdir if os.path.isdir(path) else os.remove)(path)


@pytest.mark.parametrize('path', ['/assets/missing.123.js', '/assets/missing.456.css', '/sw.js', '/manifest.webmanifest'])
def test_a_missing_build_file_is_a_plain_404(client, built_shell, app, path):
    if os.path.exists(os.path.join(app.static_folder, path.lstrip('/'))):
        pytest.skip('this checkout has that file built')
    answer = client.get(path)
    assert answer.status_code == 404
    assert answer.content_type.startswith('text/plain') and b'<html' not in answer.data.lower()


@pytest.mark.parametrize('path', ['/dashboard', '/vehicles/4/timeline', '/reports/v1.2', '/settings/profile'])
def test_app_pages_and_dotted_routes_keep_the_shell(client, built_shell, path):
    answer = client.get(path)
    assert answer.status_code == 200 and b'<html' in answer.data.lower()


def test_a_present_asset_is_served_as_javascript_and_api_misses_stay_json(client, built_shell):
    present = client.get('/assets/present.abc123.js')
    assert present.status_code == 200 and 'javascript' in present.content_type
    assert client.get('/api/unknown').get_json() == {'error': 'Not found'}
