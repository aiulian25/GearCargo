"""FIX-034: the image starts through one entrypoint; the old standalone backend script is gone."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RETIRED_SCRIPT = 'docker-entrypoint.sh'
ENTRYPOINT = '/usr/local/bin/gearcargo-entrypoint.sh'
PACKAGING = ['Dockerfile', 'docker-compose.yml', 'docker-compose.dev.yml', 'setup.sh', 'Makefile',
             'docker/entrypoint.sh', '.github/workflows/ci.yml']


def test_the_retired_script_is_not_in_the_backend_that_the_image_copies():
    assert not (ROOT / 'backend' / RETIRED_SCRIPT).exists()


def test_nothing_that_builds_or_starts_the_image_names_it():
    named = [path for path in PACKAGING if (ROOT / path).exists() and RETIRED_SCRIPT in (ROOT / path).read_text()]
    assert named == []
    service_tree = ROOT / 'docker' / 'rootfs'
    assert [str(path) for path in service_tree.rglob('*') if path.is_file() and RETIRED_SCRIPT in path.read_text(errors='ignore')] == []


def test_the_image_has_one_entrypoint_that_prints_the_installer_or_starts_the_services():
    dockerfile = (ROOT / 'Dockerfile').read_text()
    assert dockerfile.count('ENTRYPOINT') == 1 and f'ENTRYPOINT ["{ENTRYPOINT}"]' in dockerfile
    assert f'COPY docker/entrypoint.sh {ENTRYPOINT}' in dockerfile
    wrapper = (ROOT / 'docker' / 'entrypoint.sh').read_text()
    assert 'exec sh /install/print-installer.sh' in wrapper and 'exec /init "$@"' in wrapper
