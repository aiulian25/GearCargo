"""Audit N-08: requests to an outside service stay apart in time when there is no Redis to space them.

The time of the last request is kept in the folder every process of the server shares, so the interval
holds between callers in one process and between processes.
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
import sys
import threading

import pytest

from app.services import request_spacing
from app.services.restore_transaction import state_root
from tests.stopped_clock import stop_the_clock

SERVICE = 'provider'
OTHER_SERVICE = 'other-provider'
INTERVAL = 1100
ONE_HOUR = 60 * 60 * 1000
CALLERS = 8
WAIT_FOR_OTHER_CALLERS_SECONDS = 0.2
BACKEND_ROOT = Path(__file__).resolve().parents[1]
OTHER_PROCESS_TIMEOUT_SECONDS = 120
# A second process of this server: its own interpreter and clock, the same shared folder.
OTHER_PROCESS = '''
import sys
from flask import Flask
from app.services import request_spacing
server = Flask('other-process')
server.config['RESTORE_STATE_FOLDER'] = sys.argv[1]
with server.app_context():
    print(request_spacing.claim(sys.argv[2], int(sys.argv[3])))
'''


@pytest.fixture(autouse=True)
def app_context(app):
    with app.app_context():
        yield


@pytest.fixture()
def clock(monkeypatch):
    return stop_the_clock(monkeypatch)


def _claim_in_another_process():
    answer = subprocess.run(
        [sys.executable, '-c', OTHER_PROCESS, str(state_root()), SERVICE, str(ONE_HOUR)],
        cwd=BACKEND_ROOT, capture_output=True, text=True, check=True, timeout=OTHER_PROCESS_TIMEOUT_SECONDS)
    return answer.stdout.strip() == str(True)


def test_the_first_request_is_let_through(clock):
    assert request_spacing.claim(SERVICE, INTERVAL) is True


def test_a_second_request_inside_the_interval_is_refused(clock):
    request_spacing.claim(SERVICE, INTERVAL)
    clock.advance(INTERVAL - 1)

    assert request_spacing.claim(SERVICE, INTERVAL) is False


def test_a_request_is_let_through_once_the_interval_has_passed(clock):
    request_spacing.claim(SERVICE, INTERVAL)
    clock.advance(INTERVAL)

    assert request_spacing.claim(SERVICE, INTERVAL) is True


def test_a_refused_request_does_not_restart_the_interval(clock):
    request_spacing.claim(SERVICE, INTERVAL)
    clock.advance(INTERVAL - 1)
    request_spacing.claim(SERVICE, INTERVAL)
    clock.advance(1)

    assert request_spacing.claim(SERVICE, INTERVAL) is True


def test_a_request_let_through_starts_a_new_interval(clock):
    request_spacing.claim(SERVICE, INTERVAL)
    clock.advance(INTERVAL)
    request_spacing.claim(SERVICE, INTERVAL)
    clock.advance(INTERVAL - 1)

    assert request_spacing.claim(SERVICE, INTERVAL) is False


def test_each_service_has_its_own_interval(clock):
    request_spacing.claim(SERVICE, INTERVAL)

    assert request_spacing.claim(OTHER_SERVICE, INTERVAL) is True


def test_a_clock_set_back_does_not_hold_requests(clock):
    request_spacing.claim(SERVICE, INTERVAL)
    clock.set_back(ONE_HOUR)

    assert request_spacing.claim(SERVICE, INTERVAL) is True


@pytest.mark.parametrize('content', [b'', b'not a time', b'not a time, longer than one'],
                         ids=['empty', 'not a time', 'longer than a time'])
def test_a_stamp_that_cannot_be_read_is_replaced(clock, content):
    stamp = state_root() / request_spacing.STAMP_FILE_NAME.format(name=SERVICE)
    stamp.parent.mkdir(parents=True, exist_ok=True)
    stamp.write_bytes(content)

    assert request_spacing.claim(SERVICE, INTERVAL) is True
    assert request_spacing.claim(SERVICE, INTERVAL) is False


def test_callers_at_the_same_moment_get_one_request_between_them(app, monkeypatch):
    # Without the lock every caller reads the stamp before any of them writes it, and all are let through.
    every_caller_has_read = threading.Barrier(CALLERS)
    read_stamp = request_spacing._last_claim

    def read_then_wait_for_the_others(descriptor):
        last = read_stamp(descriptor)
        try:
            every_caller_has_read.wait(timeout=WAIT_FOR_OTHER_CALLERS_SECONDS)
        except threading.BrokenBarrierError:
            pass  # with the lock only one caller reads at a time, so the others never arrive
        return last

    monkeypatch.setattr(request_spacing, '_last_claim', read_then_wait_for_the_others)

    def claim(_):
        with app.app_context():
            return request_spacing.claim(SERVICE, ONE_HOUR)

    with ThreadPoolExecutor(CALLERS) as callers:
        claims = list(callers.map(claim, range(CALLERS)))

    assert claims.count(True) == 1


def test_a_request_made_here_holds_another_process():
    assert request_spacing.claim(SERVICE, ONE_HOUR) is True

    assert _claim_in_another_process() is False


def test_a_request_made_by_another_process_holds_this_one():
    assert _claim_in_another_process() is True

    assert request_spacing.claim(SERVICE, ONE_HOUR) is False
