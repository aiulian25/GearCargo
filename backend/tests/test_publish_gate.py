"""FIX-113 and FIX-112: what a "Publish image" run builds, when it may, and which release owns :latest.

The workflow's decisions live in two scripts, run here with stand-ins for `git` and `gh`.
"""
import os
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / '.github' / 'scripts'
WORKFLOW = (ROOT / '.github' / 'workflows' / 'docker-publish.yml').read_text()
MAIN_SHA, TAGGED_SHA, OLD_SHA, PREVIEW_SHA = ('a' * 40, 'b' * 40, 'c' * 40, 'd' * 40)
# An annotated tag lists its own object and then the commit it names.
REMOTE_TAGS = {'v1.15.0': ['9' * 40, OLD_SHA], 'v1.15.1': ['8' * 40, TAGGED_SHA], 'v1.9.9': ['7' * 40], 'v2.0.0-rc.1': [PREVIEW_SHA]}


def stand_in(folder, name, body):
    path = folder / name
    path.write_text('#!/usr/bin/env bash\n' + body)
    path.chmod(0o755)


def run(tmp_path, script, *arguments, tags=REMOTE_TAGS, ci_answers=(), **environment):
    listing = ''.join(f'{objects[0]}\trefs/tags/{tag}\n' for tag, objects in tags.items())
    peeled = ''.join(f'{objects[0]}\trefs/tags/{tag}\n' + (f'{objects[1]}\trefs/tags/{tag}^{{}}\n' if len(objects) > 1 else '')
                     for tag, objects in tags.items())
    (tmp_path / 'listing').write_text(listing)
    (tmp_path / 'peeled').write_text(peeled)
    (tmp_path / 'answers').write_text('\n'.join(ci_answers) + ('\n' if ci_answers else ''))
    stand_in(tmp_path, 'git', f'''
if [[ "$*" == *--refs* ]]; then cat "{tmp_path}/listing"; exit 0; fi
wanted="${{@: -2:1}}"
grep -F "$wanted" "{tmp_path}/peeled" | grep -E "$(printf '%s' "$wanted" | sed 's/[.]/\\\\./g')(\\^\\{{\\}})?$" || true
''')
    # Each call consumes one prepared answer; the last one repeats.
    stand_in(tmp_path, 'gh', f'''
echo "$*" >> "{tmp_path}/gh-calls"
count=$(wc -l < "{tmp_path}/gh-calls")
total=$(wc -l < "{tmp_path}/answers")
[ "$total" -gt 0 ] || exit 0
sed -n "$(( count < total ? count : total ))p" "{tmp_path}/answers"
''')
    completed = subprocess.run(
        ['bash', str(SCRIPTS / script), *arguments], capture_output=True, text=True, timeout=30,
        env={'PATH': f'{tmp_path}:{os.environ["PATH"]}', 'GITHUB_SERVER_URL': 'https://example.invalid',
             'GITHUB_REPOSITORY': 'owner/app', 'GITHUB_SHA': MAIN_SHA, 'GITHUB_REF_TYPE': 'branch',
             'GITHUB_REF_NAME': 'main', 'GITHUB_EVENT_NAME': 'push', 'CI_WAIT_SECONDS': '2',
             'CI_MISSING_RUN_GRACE_SECONDS': '0', 'CI_POLL_SECONDS': '0', **environment})
    return completed


def target(tmp_path, **environment):
    completed = run(tmp_path, 'publish-target.sh', 'target', **environment)
    assert completed.returncode == 0, completed.stderr
    return dict(line.split('=', 1) for line in completed.stdout.splitlines())


def on_tag(tag, sha):
    return {'GITHUB_REF_TYPE': 'tag', 'GITHUB_REF_NAME': tag, 'GITHUB_SHA': sha}


@pytest.mark.parametrize('event', ['push', 'workflow_dispatch'])
def test_a_run_on_main_builds_its_own_commit_and_is_no_release(tmp_path, event):
    assert target(tmp_path, GITHUB_EVENT_NAME=event) == {'tag': '', 'sha': MAIN_SHA, 'newest': 'false'}


def test_the_weekly_run_builds_the_commit_of_the_newest_stable_release(tmp_path):
    assert target(tmp_path, GITHUB_EVENT_NAME='schedule') == {'tag': 'v1.15.1', 'sha': TAGGED_SHA, 'newest': 'true'}


def test_the_weekly_run_fails_when_there_is_no_stable_release(tmp_path):
    completed = run(tmp_path, 'publish-target.sh', 'target', tags={'v2.0.0-rc.1': [PREVIEW_SHA]}, GITHUB_EVENT_NAME='schedule')

    assert completed.returncode == 1
    assert 'no stable release' in completed.stderr
    assert 'sha=' not in completed.stdout


@pytest.mark.parametrize('event', ['push', 'workflow_dispatch'])
@pytest.mark.parametrize('tag, sha, newest', [
    ('v1.15.1', TAGGED_SHA, 'true'), ('v1.15.0', OLD_SHA, 'false'), ('v1.9.9', '7' * 40, 'false'), ('v2.0.0-rc.1', PREVIEW_SHA, 'false'),
])
def test_only_the_newest_stable_tag_is_marked_for_latest(tmp_path, event, tag, sha, newest):
    assert target(tmp_path, GITHUB_EVENT_NAME=event, **on_tag(tag, sha)) == {'tag': tag, 'sha': sha, 'newest': newest}


def test_a_release_stops_being_the_newest_once_a_later_one_is_tagged(tmp_path):
    later = {**REMOTE_TAGS, 'v1.16.0': ['e' * 40]}

    assert run(tmp_path, 'publish-target.sh', 'newest-stable').stdout.strip() == 'v1.15.1'
    assert run(tmp_path, 'publish-target.sh', 'newest-stable', tags=later).stdout.strip() == 'v1.16.0'
    assert run(tmp_path, 'publish-target.sh', 'newest-stable', tags={}).stdout.strip() == ''


@pytest.mark.parametrize('answers, exit_code, said', [
    (['completed success'], 0, 'CI succeeded'),
    (['completed failure'], 1, 'Nothing is published'),
    (['completed cancelled'], 1, 'Nothing is published'),
    ([], 1, 'There is no CI run'),
    (['null null'], 1, 'There is no CI run'),
    (['in_progress null', 'in_progress null', 'completed success'], 0, 'CI succeeded'),
    (['in_progress null', 'completed failure'], 1, 'Nothing is published'),
    (['queued null'], 1, 'Timed out'),
])
def test_the_gate_passes_only_on_a_successful_run_for_the_commit(tmp_path, answers, exit_code, said):
    completed = run(tmp_path, 'require-ci.sh', TAGGED_SHA, ci_answers=answers, CI_POLL_SECONDS='1' if answers == ['queued null'] else '0')

    assert (completed.returncode, said in completed.stdout) == (exit_code, True), completed.stdout + completed.stderr
    assert f'--commit {TAGGED_SHA}' in (tmp_path / 'gh-calls').read_text()


def test_a_push_waits_for_a_run_that_has_not_appeared_yet(tmp_path):
    completed = run(tmp_path, 'require-ci.sh', MAIN_SHA, ci_answers=['null null', 'queued null', 'completed success'],
                    CI_MISSING_RUN_GRACE_SECONDS='30')

    assert completed.returncode == 0, completed.stdout
    assert 'No CI run' in completed.stdout


def job(name):
    """The text of one job of the workflow."""
    start = WORKFLOW.index(f'\n  {name}:\n')
    following = [WORKFLOW.index(f'\n  {other}:\n') for other in ('verify-ci', 'publish', 'promote-latest')]
    end = min([position for position in following if position > start], default=len(WORKFLOW))
    return WORKFLOW[start:end]


def test_every_trigger_passes_the_gate_and_builds_the_commit_it_checked():
    gate, publish, promote = job('verify-ci'), job('publish'), job('promote-latest')

    assert '\n    if:' not in gate and '\n    if:' not in publish
    assert '\n    needs: verify-ci\n' in publish
    assert 'ref: ${{ needs.verify-ci.outputs.sha }}' in publish
    assert publish.count('GIT_SHA=${{ needs.verify-ci.outputs.sha }}') == 2 and 'github.sha' not in publish
    assert 'value=latest' not in publish
    assert "\n    if: needs.verify-ci.outputs.newest == 'true'\n" in promote
    assert 'group: publish-latest\n      cancel-in-progress: false' in promote
    assert 'needs: [verify-ci, publish]' in promote
