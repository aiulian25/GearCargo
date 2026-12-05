"""A permanent deletion waits briefly for running work instead of being refused at once (audit L-13).

Before, any request or background job holding the shared activity lease, even for a moment (OCR after an
upload), made a permanent deletion fail at once with "Restore maintenance is active" while the restore
status said idle. Now it waits a bounded time; still busy, the answer says so and reports no restore.
"""
import fcntl
import os
import threading
import time

import pytest

from app import db
from app.models import Vehicle
from app.services import restore_transaction as tx

SHORT_WAIT_SECONDS = 0.5
RELEASE_AFTER_SECONDS = 0.3
SLOT_TIMEOUT_SECONDS = 5
POLL_SECONDS = 0.01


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
    lease = hold_lease_elsewhere(app, fcntl.LOCK_EX)  # a restore holds the lease exclusively
    try:
        response = hard_delete(client, target, headers)
    finally:
        os.close(lease)

    assert response.status_code == 503 and response.headers['Retry-After'] == '5'
    assert response.get_json()['recovery'] == {'state': 'maintenance', 'maintenance': True, 'phase': 'validating'}


def waiter_slot_taken(app):
    descriptor = os.open(lock_path(app, 'waiter'), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    finally:
        os.close(descriptor)
    return False


def take_exclusive_lease(app):
    with app.app_context(), tx.activity_guard(exclusive=True, wait=SLOT_TIMEOUT_SECONDS):
        pass


def test_only_one_request_waits_at_a_time(app):
    # Exclusive requests wait before authentication: anonymous ones must not park every worker.
    lease = hold_lease_elsewhere(app)
    first = threading.Thread(target=take_exclusive_lease, args=(app,))
    first.start()
    try:
        deadline = time.monotonic() + SLOT_TIMEOUT_SECONDS
        while not waiter_slot_taken(app):
            assert time.monotonic() < deadline, 'the first request never started waiting'
            time.sleep(POLL_SECONDS)
        started = time.monotonic()
        with app.app_context(), pytest.raises(tx.RestoreLockHeld):
            with tx.activity_guard(exclusive=True, wait=SLOT_TIMEOUT_SECONDS):
                pass
        assert time.monotonic() - started < SHORT_WAIT_SECONDS
    finally:
        os.close(lease)
        first.join(SLOT_TIMEOUT_SECONDS)
    assert not first.is_alive()
