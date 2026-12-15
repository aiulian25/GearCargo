"""Audit N-04: with Redis down, every failed sign-in counts toward the account lock, also when
several arrive at the same moment.

The database fallback added 1 to the number the request had read with the account, before its slow
password check, and wrote the sum back. Failures that arrived together had all read the same
number, so they counted as one, and guessing in parallel put the lock off.
"""
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import pytest

from app import db
from app.models import User
from app.routes import auth
from app.utils.timeutils import utc_naive_now
from tests.test_2fa_disable import PASSWORD, _enable_2fa

EMAIL = 'test@example.com'  # the `user` fixture
LOGIN_URL = '/api/auth/login'
WRONG_PASSWORD = 'not-the-password'
WRONG_TOTP_CODE = 'not-a-code'
PASSWORD_CHECK = (User, 'check_password')
TOTP_CHECK = (auth, '_accept_totp_code')
ADDRESS_FAILURE_LIMIT = 3  # sign-in blocks an address at its third failure
FAILURES_BELOW_THE_LIMIT = auth.MAX_LOGIN_ATTEMPTS - 1
LOCK_RAN_OUT_AGO = timedelta(minutes=1)
NOT_LOCKED = None
WAIT_TIMEOUT_SECONDS = 30
REFUSED = 401
ADDRESS_BLOCKED = 403
ACCOUNT_LOCKED = 429


@pytest.fixture(autouse=True)
def redis_down(monkeypatch):
    monkeypatch.setattr(auth, 'redis_client', None)


@pytest.fixture()
def account_id(user):
    return user.id


def _addresses(count, first=1):
    """`count` client addresses that differ, so no address reaches its own limit."""
    return [f'203.0.113.{number}' for number in range(first, first + count)]


def _sign_in(app, address, password, totp_code=None):
    credentials = {'email': EMAIL, 'password': password, 'totp_code': totp_code}
    return app.test_client().post(LOGIN_URL, json=credentials, environ_base={'REMOTE_ADDR': address})


def _store_lockout(account_id, failures, locked_until):
    account = db.session.get(User, account_id)
    account.failed_login_attempts = failures
    account.locked_until = locked_until
    db.session.commit()


def _stored_lockout(account_id):
    """(failures counted, locked until) as the database holds them."""
    db.session.expire_all()
    account = db.session.get(User, account_id)
    return account.failed_login_attempts, account.locked_until


def _in_force(locked_until):
    return locked_until is not None and locked_until > utc_naive_now()


def _statuses(responses):
    return sorted(response.status_code for response in responses)


def _in_parallel(calls):
    db.session.remove()
    with ThreadPoolExecutor(max_workers=len(calls)) as pool:
        results = list(pool.map(lambda call: call(), calls))
    db.session.remove()
    return results


def _refused_at_the_same_moment(requests, check):
    """Send the requests together. Each is held at the check that refuses it until all have been
    refused, so every one of them has read the account, and its count, before any is counted."""
    owner, name = check
    original_check = getattr(owner, name)
    all_refused = threading.Barrier(len(requests), timeout=WAIT_TIMEOUT_SECONDS)

    def refused_together(*arguments):
        accepted = original_check(*arguments)
        if not accepted:
            all_refused.wait()
        return accepted

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(owner, name, refused_together)
        return _in_parallel(requests)


def _wrong_passwords_at_the_same_moment(app, count):
    return _refused_at_the_same_moment(
        [lambda address=address: _sign_in(app, address, WRONG_PASSWORD) for address in _addresses(count)],
        PASSWORD_CHECK)


def test_failures_recorded_after_each_read_the_same_count_are_each_counted(app, account_id):
    all_read = threading.Barrier(auth.MAX_LOGIN_ATTEMPTS, timeout=WAIT_TIMEOUT_SECONDS)

    def read_the_account_then_record_a_failure():
        with app.app_context():
            account = User.query.filter_by(email=EMAIL).first()  # kept, as sign-in keeps it while it checks
            count_read = account.failed_login_attempts
            all_read.wait()
            return count_read, auth.record_failed_login(EMAIL)

    results = _in_parallel([read_the_account_then_record_a_failure] * auth.MAX_LOGIN_ATTEMPTS)

    assert [count_read for count_read, _ in results] == [0] * auth.MAX_LOGIN_ATTEMPTS
    assert sorted(outcome for _, outcome in results) == [
        *((False, 0, attempt) for attempt in range(1, auth.MAX_LOGIN_ATTEMPTS)),
        (True, auth.LOCKOUT_DURATION, auth.MAX_LOGIN_ATTEMPTS),
    ]
    failures, locked_until = _stored_lockout(account_id)
    assert failures == 0
    assert _in_force(locked_until)


def test_wrong_passwords_at_the_same_moment_are_each_counted(app, account_id):
    responses = _wrong_passwords_at_the_same_moment(app, FAILURES_BELOW_THE_LIMIT)

    assert _statuses(responses) == [REFUSED] * FAILURES_BELOW_THE_LIMIT
    assert _stored_lockout(account_id) == (FAILURES_BELOW_THE_LIMIT, NOT_LOCKED)
    one_more, = _wrong_passwords_at_the_same_moment(app, 1)
    assert one_more.status_code == ACCOUNT_LOCKED


def test_wrong_passwords_at_the_same_moment_lock_the_account_at_the_limit(app, account_id):
    responses = _wrong_passwords_at_the_same_moment(app, auth.MAX_LOGIN_ATTEMPTS)

    # One request is the one that reaches the limit; no address is blocked, each failed once.
    assert _statuses(responses) == [*[REFUSED] * FAILURES_BELOW_THE_LIMIT, ACCOUNT_LOCKED]
    failures, locked_until = _stored_lockout(account_id)
    assert failures == 0
    assert _in_force(locked_until)
    unused_address, = _addresses(1, first=auth.MAX_LOGIN_ATTEMPTS + 1)
    with_the_right_password = _sign_in(app, unused_address, PASSWORD)
    assert with_the_right_password.status_code == ACCOUNT_LOCKED
    assert with_the_right_password.get_json()['locked'] is True


def test_wrong_second_factor_codes_at_the_same_moment_are_each_counted(app, account_id):
    _enable_2fa(account_id)
    addresses = _addresses(auth.MAX_LOGIN_ATTEMPTS)

    responses = _refused_at_the_same_moment(
        [lambda address=address: _sign_in(app, address, PASSWORD, WRONG_TOTP_CODE)
         for address in addresses[:FAILURES_BELOW_THE_LIMIT]],
        TOTP_CHECK)

    assert _statuses(responses) == [REFUSED] * FAILURES_BELOW_THE_LIMIT
    assert _stored_lockout(account_id) == (FAILURES_BELOW_THE_LIMIT, NOT_LOCKED)
    assert _sign_in(app, addresses[-1], PASSWORD, WRONG_TOTP_CODE).status_code == ACCOUNT_LOCKED


def test_a_sign_in_that_read_a_lock_that_ran_out_does_not_lift_a_lock_set_since(app, account_id):
    _store_lockout(account_id, failures=0, locked_until=utc_naive_now() - LOCK_RAN_OUT_AGO)
    slow_address, later_address, *addresses_meanwhile = _addresses(auth.MAX_LOGIN_ATTEMPTS + 2)
    lock_read = threading.Event()
    locked_again = threading.Event()
    clock = auth._utcnow_naive

    def clock_that_holds_its_first_reader():
        # Sign-in reads the clock right after it has read a lock, to see whether that lock ran out.
        if not lock_read.is_set():
            lock_read.set()
            locked_again.wait(WAIT_TIMEOUT_SECONDS)
        return clock()

    db.session.remove()
    with pytest.MonkeyPatch.context() as patch, ThreadPoolExecutor(max_workers=1) as pool:
        patch.setattr(auth, '_utcnow_naive', clock_that_holds_its_first_reader)
        slow_sign_in = pool.submit(_sign_in, app, slow_address, WRONG_PASSWORD)
        assert lock_read.wait(WAIT_TIMEOUT_SECONDS)
        failures_meanwhile = [_sign_in(app, address, WRONG_PASSWORD) for address in addresses_meanwhile]
        locked_again.set()
        slow_sign_in.result()
    db.session.remove()

    assert failures_meanwhile[-1].status_code == ACCOUNT_LOCKED
    _, locked_until = _stored_lockout(account_id)
    assert _in_force(locked_until)
    assert _sign_in(app, later_address, PASSWORD).status_code == ACCOUNT_LOCKED


def test_the_first_failure_after_a_lock_ran_out_starts_the_count_again(app, account_id):
    _store_lockout(account_id, failures=FAILURES_BELOW_THE_LIMIT, locked_until=utc_naive_now() - LOCK_RAN_OUT_AGO)

    assert auth.record_failed_login(EMAIL) == (False, 0, 1)
    assert _stored_lockout(account_id) == (1, NOT_LOCKED)


def test_a_lock_that_ran_out_is_cleared_together_with_its_count(app, account_id):
    _store_lockout(account_id, failures=FAILURES_BELOW_THE_LIMIT, locked_until=utc_naive_now() - LOCK_RAN_OUT_AGO)

    assert auth.is_account_locked(EMAIL) == (False, 0)
    assert _stored_lockout(account_id) == (0, NOT_LOCKED)


def test_an_address_is_blocked_at_its_own_limit_while_the_account_counts_each_failure(app, account_id):
    one_address, *other_addresses = _addresses(1 + auth.MAX_LOGIN_ATTEMPTS - ADDRESS_FAILURE_LIMIT)

    from_one_address = [_sign_in(app, one_address, WRONG_PASSWORD) for _ in range(ADDRESS_FAILURE_LIMIT)]
    while_blocked = _sign_in(app, one_address, WRONG_PASSWORD)
    counted_from_one_address = _stored_lockout(account_id)
    from_other_addresses = [_sign_in(app, address, WRONG_PASSWORD) for address in other_addresses]

    assert [response.status_code for response in from_one_address] == [
        *[REFUSED] * (ADDRESS_FAILURE_LIMIT - 1), ADDRESS_BLOCKED]
    assert while_blocked.status_code == ADDRESS_BLOCKED
    assert counted_from_one_address == (ADDRESS_FAILURE_LIMIT, NOT_LOCKED)
    assert [response.status_code for response in from_other_addresses] == [
        *[REFUSED] * (len(other_addresses) - 1), ACCOUNT_LOCKED]
    failures, locked_until = _stored_lockout(account_id)
    assert failures == 0
    assert _in_force(locked_until)
