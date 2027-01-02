"""FIX-108: the scheduler process and the app agree on whether the scheduler is enabled.

The wrapper wanted a literal lowercase `true` while the app lowercased the value, so `True` parked the
only scheduler while readiness waited for its heartbeat.
"""
import os
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[2]
WRAPPER = ROOT / 'docker' / 'rootfs' / 'etc' / 'gearcargo' / 'scripts' / 'scheduler-run.sh'
STUB = '#!/bin/sh\necho "$(basename "$0")"\n'
UNSET = None


def wrapper_starts(tmp_path, value):
    """Whether the real wrapper, with its container paths replaced by stand-ins, starts the scheduler."""
    tools = tmp_path / 'bin'
    tools.mkdir(exist_ok=True)
    for name in ('s6-setuidgid', 'sleep', 'cron-run.sh'):
        (tools / name).write_text(STUB)
        (tools / name).chmod(0o755)
    (tmp_path / 'env.sh').write_text('')
    script = WRAPPER.read_text().replace('. /etc/gearcargo/env.sh', f'. {tmp_path}/env.sh') \
        .replace('/etc/gearcargo/scripts/cron-run.sh', f'{tools}/cron-run.sh').replace('cd /app', f'cd {tmp_path}')
    env = {key: item for key, item in os.environ.items() if key != 'SCHEDULER_ENABLED'}
    env['PATH'] = f'{tools}:{env["PATH"]}'
    if value is not UNSET:
        env['SCHEDULER_ENABLED'] = value
    ran = subprocess.run(['bash', '-c', script], env=env, capture_output=True, text=True, timeout=30, check=True)
    return 's6-setuidgid' in ran.stdout


def app_enables(value):
    env = {key: item for key, item in os.environ.items() if key != 'SCHEDULER_ENABLED'}
    if value is not UNSET:
        env['SCHEDULER_ENABLED'] = value
    answer = subprocess.run([sys.executable, '-c', 'from app.config import Config; print(Config.SCHEDULER_ENABLED)'],
                            cwd=ROOT / 'backend', env=env, capture_output=True, text=True, timeout=60, check=True)
    return answer.stdout.strip() == 'True'


@pytest.mark.parametrize('value, enabled', [
    (UNSET, True), ('', True), ('true', True), ('True', True), ('TRUE', True),
    ('false', False), ('False', False), ('0', False), ('yes', False),
])
def test_the_process_and_the_app_read_the_switch_alike(tmp_path, value, enabled):
    assert wrapper_starts(tmp_path, value) is enabled
    assert app_enables(value) is enabled
