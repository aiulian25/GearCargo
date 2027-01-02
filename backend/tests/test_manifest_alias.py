"""FIX-078: one installation manifest; the earlier address answers with the same file."""
import json

import pytest

from app import BUILT_MANIFEST_FILE, MANIFEST_MIMETYPE

EARLIER_ADDRESS = '/manifest.json'
BUILT_ADDRESS = f'/{BUILT_MANIFEST_FILE}'


@pytest.fixture
def built_manifest(app, tmp_path, monkeypatch):
    """A static folder as the build leaves it: the generated manifest and no hand-kept manifest.json."""
    content = json.dumps({'id': '/', 'name': 'GearCargo', 'start_url': '/'}).encode()
    (tmp_path / BUILT_MANIFEST_FILE).write_bytes(content)
    monkeypatch.setattr(app, 'static_folder', str(tmp_path))
    return content


def test_the_earlier_address_answers_with_the_built_manifest(client, built_manifest):
    earlier = client.get(EARLIER_ADDRESS)
    built = client.get(BUILT_ADDRESS)

    assert earlier.status_code == 200 and built.status_code == 200
    assert earlier.data == built.data == built_manifest
    assert earlier.mimetype == MANIFEST_MIMETYPE

