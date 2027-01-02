"""FIX-254 and FIX-255: each queue job holds the shared restore lease and owns its database session.

Runs the real worker against a Redis server started for the test.
"""
import shutil
import subprocess
import threading
import time

import pytest
from redis import Redis
from rq import Queue
from rq.job import JobStatus

from app.services import restore_transaction as tx
from app.services.task_queue import build_worker
from tests import rq_job_fixtures as jobs

pytestmark = pytest.mark.skipif(shutil.which('redis-server') is None, reason='needs a redis-server binary')
STARTUP_SECONDS = 10
HELD_SECONDS = 1.5
CLOCK_SLACK_SECONDS = 0.05


@pytest.fixture
def queue(app, tmp_path):
    socket = tmp_path / 'redis.sock'
    server = subprocess.Popen(['redis-server', '--port', '0', '--unixsocket', str(socket), '--save', '', '--appendonly', 'no',
                               '--dir', str(tmp_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    deadline = time.monotonic() + STARTUP_SECONDS
    while not socket.exists():
        assert time.monotonic() < deadline and server.poll() is None, 'redis-server did not start'
        time.sleep(0.05)
    app.config.update(REDIS_URL=f'unix://{socket}', TASK_QUEUE_NAME='boundary', PROCESS_ROLE='worker')
    connection = Redis.from_url(app.config['REDIS_URL'])
    yield Queue('boundary', connection=connection)
    connection.close()
    server.terminate()
    server.wait(timeout=STARTUP_SECONDS)


def work_through(app):
    build_worker(app).work(burst=True, with_scheduler=False)


def test_a_failed_statement_does_not_break_the_next_job(app, queue):
    first = queue.enqueue(jobs.read_from_database)
    broken = queue.enqueue(jobs.break_the_transaction)
    after = queue.enqueue(jobs.read_from_database)

    work_through(app)

    assert [job.get_status(refresh=True) for job in (first, broken, after)] == [
        JobStatus.FINISHED, JobStatus.FAILED, JobStatus.FINISHED]
    assert (first.return_value(), after.return_value()) == (jobs.READ_VALUE, jobs.READ_VALUE)
    assert 'a_table_that_does_not_exist' in broken.latest_result().exc_string


def test_a_job_waits_for_an_exclusive_restore_and_runs_when_it_ends(app, queue, tmp_path):
    marker = tmp_path / 'ran'
    job = queue.enqueue(jobs.note_then_read, str(marker))
    held, seen = threading.Event(), {}

    # The worker installs signal handlers, so it has the main thread; the restore holds its lease in another.
    def restore():
        with app.app_context(), tx.activity_guard(exclusive=True):
            held.set()
            time.sleep(HELD_SECONDS)
            seen['job_ran_during_restore'] = marker.exists()
            seen['released_at'] = time.time()

    holder = threading.Thread(target=restore)
    holder.start()
    assert held.wait(timeout=STARTUP_SECONDS)

    work_through(app)
    holder.join(timeout=STARTUP_SECONDS)

    assert seen['job_ran_during_restore'] is False
    assert marker.read_text() == 'worker\n' and marker.stat().st_mtime >= seen['released_at'] - CLOCK_SLACK_SECONDS
    assert job.get_status(refresh=True) == JobStatus.FINISHED and job.return_value() == jobs.READ_VALUE


def test_a_job_fails_visibly_while_a_restore_awaits_recovery_and_the_worker_goes_on(app, queue, tmp_path):
    marker = tmp_path / 'ran'
    with app.app_context():
        journal_path = tx.state_root() / 'active.json'
        tx.atomic_json(journal_path, {'version': 999, 'id': 'a' * 32, 'phase': 'unknown'})
    blocked = queue.enqueue(jobs.note_then_read, str(marker))

    work_through(app)

    assert blocked.get_status(refresh=True) == JobStatus.FAILED and not marker.exists()
    assert 'requires recovery' in blocked.latest_result().exc_string
    journal_path.unlink()
    later = queue.enqueue(jobs.read_from_database)
    work_through(app)
    assert later.get_status(refresh=True) == JobStatus.FINISHED


def test_an_idle_worker_holds_no_lease(app, queue):
    work_through(app)

    with app.app_context(), tx.activity_guard(exclusive=True):
        pass
