"""A permanent deletion waits briefly for running work instead of being refused at once (audit L-13).

Before, any request or background job holding the shared activity lease, even for a moment (OCR after an
upload), made a permanent deletion fail at once with "Restore maintenance is active" while the restore
status said idle. Now it waits a bounded time; still busy, the answer says so and reports no restore.
"""
import fcntl
import os
import queue
import threading
import time

from app import db
from app.models import Vehicle
from app.services import restore_transaction as tx

SHORT_WAIT_SECONDS = 0.5
RELEASE_AFTER_SECONDS = 0.3
SLOT_TIMEOUT_SECONDS = 5
OUTCOME_TIMEOUT_SECONDS = 2 * SLOT_TIMEOUT_SECONDS  # outlasts a request's own wait, so a request always reports first
SIMULTANEOUS_REQUESTS = 2
ADMITTED = 'admitted'
REFUSED = 'refused'


def vehicle_id(app, user):
    with app.app_context():
        vehicle = Vehicle(user_id=user.id, name='Busy car')
        db.session.add(vehicle)
        db.session.commit()
        return vehicle.id


def lock_path(app, name):
    with app.app_context():
        root = tx.state_root()
    root.mkdir(parents=True, exist_ok=True)
    return root / name


def hold_lease_elsewhere(app, mode=fcntl.LOCK_SH):
    """flock(2) belongs to the open file description: this conflicts like another worker or a background job."""
    descriptor = os.open(lock_path(app, 'lock'), os.O_CREAT | os.O_RDWR, 0o600)
    fcntl.flock(descriptor, mode)
    return descriptor


def hard_delete(client, vehicle, headers):
    return client.delete(f'/api/vehicles/{vehicle}?hard=true', headers=headers)


def test_permanent_delete_waits_for_running_work(app, client, user, auth_headers):
    target, headers = vehicle_id(app, user), auth_headers(user.id)
    lease = hold_lease_elsewhere(app)
    threading.Timer(RELEASE_AFTER_SECONDS, os.close, args=(lease,)).start()
    started = time.monotonic()

    response = hard_delete(client, target, headers)

    assert response.status_code == 200, response.get_json()
    assert time.monotonic() - started >= RELEASE_AFTER_SECONDS / 2
    with app.app_context():
        assert db.session.get(Vehicle, target) is None


def test_still_busy_after_the_wait_says_the_server_is_busy(app, client, user, auth_headers, monkeypatch):
    monkeypatch.setattr(tx, 'EXCLUSIVE_REQUEST_WAIT_SECONDS', SHORT_WAIT_SECONDS, raising=False)
    target, headers = vehicle_id(app, user), auth_headers(user.id)
    lease = hold_lease_elsewhere(app)
    try:
        response = hard_delete(client, target, headers)
    finally:
        os.close(lease)

    body = response.get_json()
    assert response.status_code == 503 and response.headers['Retry-After'] == '5'
    assert 'recovery' not in body, body  # no restore is running, so there is none to report
    assert body == {'error': tx.SERVER_BUSY_MESSAGE, 'code': tx.SERVER_BUSY_CODE}
    with app.app_context():
        assert db.session.get(Vehicle, target) is not None


def test_a_running_restore_is_still_reported_as_maintenance(app, client, user, auth_headers, monkeypatch):
    monkeypatch.setattr(tx, 'EXCLUSIVE_REQUEST_WAIT_SECONDS', SHORT_WAIT_SECONDS, raising=False)
    target, headers = vehicle_id(app, user), auth_headers(user.id)
    # A restore holds the lease exclusively and says it is a restore (FIX-129).
    lease = hold_lease_elsewhere(app, fcntl.LOCK_EX)
    intent = os.open(lock_path(app, tx.RESTORE_INTENT_FILE), os.O_CREAT | os.O_RDWR, 0o600)
    fcntl.flock(intent, fcntl.LOCK_EX)
    try:
        response = hard_delete(client, target, headers)
    finally:
        os.close(intent)
        os.close(lease)

    assert response.status_code == 503 and response.headers['Retry-After'] == '5'
    assert response.get_json()['recovery'] == {'state': 'maintenance', 'maintenance': True, 'phase': 'validating'}


def request_exclusive_lease(app, outcomes):
    started = time.monotonic()
    try:
        with app.app_context(), tx.activity_guard(exclusive=True, wait=SLOT_TIMEOUT_SECONDS):
            outcome = ADMITTED
    except tx.RestoreLockHeld:
        outcome = REFUSED
    outcomes.put((outcome, time.monotonic() - started))


def test_only_one_request_waits_at_a_time(app):
    # Exclusive requests wait before their session is checked: a revoked token that verifies must not park every worker.
    # The two requests arrive together and neither is watched from outside: trying the waiter slot to see
    # whether a request holds it takes the slot for an instant, and a request that finds it taken does not wait.
    lease = hold_lease_elsewhere(app)
    outcomes = queue.SimpleQueue()
    simultaneous_requests = [threading.Thread(target=request_exclusive_lease, args=(app, outcomes))
                             for _ in range(SIMULTANEOUS_REQUESTS)]
    for request in simultaneous_requests:
        request.start()
    try:
        first_outcome, first_seconds = outcomes.get(timeout=OUTCOME_TIMEOUT_SECONDS)
    finally:
        os.close(lease)
        for request in simultaneous_requests:
            request.join(SLOT_TIMEOUT_SECONDS)
    last_outcome, _ = outcomes.get(timeout=OUTCOME_TIMEOUT_SECONDS)

    assert first_outcome == REFUSED and first_seconds < SHORT_WAIT_SECONDS
    assert last_outcome == ADMITTED  # the one that waited got the lease once it was free


# FIX-129: other exclusive work, such as file cleanup, is busy, not a restore in progress.
def test_exclusive_work_that_is_no_restore_is_reported_as_busy(app, client, user, auth_headers, monkeypatch):
    monkeypatch.setattr(tx, 'EXCLUSIVE_REQUEST_WAIT_SECONDS', SHORT_WAIT_SECONDS, raising=False)
    target, headers = vehicle_id(app, user), auth_headers(user.id)
    lease = hold_lease_elsewhere(app, fcntl.LOCK_EX)
    try:
        status = client.get('/api/backup/recovery-status').get_json()
        refused = hard_delete(client, target, headers)
    finally:
        os.close(lease)

    assert status == {'maintenance': False, 'phase': tx.BUSY_PHASE}
    assert refused.status_code == 503 and refused.headers['Retry-After'] == '5'
    assert refused.get_json() == {'error': tx.SERVER_BUSY_MESSAGE, 'code': tx.SERVER_BUSY_CODE}
    assert client.get('/api/backup/recovery-status').get_json() == {'maintenance': False, 'phase': 'idle'}


def test_a_restore_request_is_reported_as_validating_before_its_journal_exists(app, user, auth_headers):
    """The restore says so from the moment it holds the application, then the status returns to idle."""
    holding, release = threading.Event(), threading.Event()

    def restore_in_progress(*_args, **_kwargs):
        holding.set()
        release.wait(SLOT_TIMEOUT_SECONDS)
        return {'ok': True}

    app.view_functions['backup.import_data'] = restore_in_progress
    headers = auth_headers(user.id)
    request = threading.Thread(target=lambda: app.test_client().post('/api/backup/import', headers=headers, json={}))
    request.start()
    try:
        assert holding.wait(SLOT_TIMEOUT_SECONDS)
        during = app.test_client().get('/api/backup/recovery-status').get_json()
    finally:
        release.set()
        request.join(SLOT_TIMEOUT_SECONDS)

    assert during == {'maintenance': True, 'phase': 'validating'}
    assert app.test_client().get('/api/backup/recovery-status').get_json() == {'maintenance': False, 'phase': 'idle'}
