"""FIX-104: the way back from an update that DEPLOY.md gives is the one the release check rehearses.

The earlier text restored the dump over the updated database, which PostgreSQL refuses once an
update has added a table that refers to an existing one. `.github/scripts/upgrade-check.sh` now
runs the documented commands on real images before a release is published; these tests keep the
guide and that script from drifting apart.
"""
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
GUIDE = (ROOT / 'DEPLOY.md').read_text()
REHEARSAL = (ROOT / '.github' / 'scripts' / 'upgrade-check.sh').read_text()
COMMANDS = {'unpack': '<!-- rollback-unpack -->', 'restore': '<!-- rollback-restore -->'}
OVERRIDE = '<!-- rollback-override -->'
SECOND_DATABASE = 'gearcargo_rollback'
RESTORE_OVER_THE_UPDATED_DATABASE = '--clean'


def documented_block(marker, language):
    return re.search(rf'```{language}\n(.*?)```', GUIDE[GUIDE.index(marker):], re.S).group(1)


def command_without_its_file_argument(marker):
    """The documented command up to the dump's name, which the guide leaves for the reader to fill in."""
    return documented_block(marker, 'bash').rsplit("' sh ", 1)[0] + "' sh "


@pytest.mark.parametrize('step', COMMANDS)
def test_the_release_check_runs_the_documented_command(step):
    assert command_without_its_file_argument(COMMANDS[step]) in REHEARSAL


def test_the_release_check_starts_the_previous_version_as_documented():
    documented = documented_block(OVERRIDE, 'yaml')
    rehearsed = re.search(r'cat > "\$work_folder/\$ROLLBACK_FILE" <<YAML\n(.*?)YAML\n', REHEARSAL, re.S).group(1)
    rehearsed = rehearsed.replace('\\$', '$').replace('$ROLLBACK_DATABASE', SECOND_DATABASE)

    assert [line for line in documented.splitlines() if 'image:' not in line] == [
        line for line in rehearsed.splitlines() if 'image:' not in line]
    assert f'readonly ROLLBACK_DATABASE={SECOND_DATABASE}' in REHEARSAL


def test_the_guide_never_restores_over_the_updated_database():
    way_back = GUIDE[GUIDE.index('### Going back to the previous version'):GUIDE.index(OVERRIDE)]

    assert RESTORE_OVER_THE_UPDATED_DATABASE not in way_back
    assert SECOND_DATABASE in documented_block(COMMANDS['restore'], 'bash')
