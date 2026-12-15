"""Audit N-03: a backup code works once, also for two requests that bring it at the same moment.

The codes used to be read with the account, checked, and written back as a shorter list. Two
requests that had both read the list each took the code as unused: both were let through, and
the later write could put back a code the earlier one had just spent.
"""
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
import werkzeug.security
from werkzeug.security import check_password_hash, generate_password_hash

from app import db
from app.models import User
from app.routes import auth
from tests.test_2fa_disable import PASSWORD, _enable_2fa

EMAIL = 'test@example.com'  # the `user` fixture
LOGIN_URL = '/api/auth/login'
VERIFY_BACKUP_URL = '/api/auth/2fa/verify-backup'
FIRST_CODE = 'DEADBEEF'
FIRST_CODE_AS_TYPED = 'dead-beef'
SECOND_CODE = 'FEEDFACE'
ISSUED_CODES = (FIRST_CODE, SECOND_CODE)
BARRIER_TIMEOUT_SECONDS = 30
ACCEPTED = 200
REFUSED = 401
NOTHING_TO_CHECK = 400


@pytest.fixture(autouse=True)
def database_lockout_counter(monkeypatch):
    monkeypatch.setattr(auth, 'redis_client', None)
    monkeypatch.setattr(auth, 'check_password_breach', lambda password: 0)


@pytest.fixture()
def protected_account(user):
    _enable_2fa(user.id, FIRST_CODE)
    account = db.session.get(User, user.id)
    account.two_factor_backup_codes = [
        *account.two_factor_backup_codes, generate_password_hash(SECOND_CODE, method='pbkdf2:sha256'),
    ]
    db.session.commit()
    return user.id


def _sign_in(app, backup_code):
    return app.test_client().post(LOGIN_URL, json={'email': EMAIL, 'password': PASSWORD, 'backup_code': backup_code})


def _check_backup_code(app, headers, backup_code):
    return app.test_client().post(VERIFY_BACKUP_URL, headers=headers, json={'backup_code': backup_code})


def _unused_codes(user_id):
    db.session.expire_all()
    stored_hashes = db.session.get(User, user_id).two_factor_backup_codes or []
    return [next(code for code in ISSUED_CODES if check_password_hash(hashed, code)) for hashed in stored_hashes]


def _at_the_same_moment(*requests):
    """Send the requests together. Each is held at the code it matched until all have matched one,
    so every one of them has read the unused codes before any goes on to spend its own."""
    all_matched = threading.Barrier(len(requests), timeout=BARRIER_TIMEOUT_SECONDS)

    def matched_together(hashed, candidate):
        matched = check_password_hash(hashed, candidate)
        if matched and candidate in ISSUED_CODES:
            all_matched.wait()
        return matched

    db.session.remove()
    with pytest.MonkeyPatch.context() as patch, ThreadPoolExecutor(max_workers=len(requests)) as pool:
        patch.setattr(werkzeug.security, 'check_password_hash', matched_together)
        responses = list(pool.map(lambda send: send(), requests))
    db.session.remove()
    return responses


def _statuses(responses):
    return sorted(response.status_code for response in responses)


def test_a_backup_code_signs_in_once(app, protected_account):
    assert _sign_in(app, FIRST_CODE_AS_TYPED).status_code == ACCEPTED
    assert _sign_in(app, FIRST_CODE_AS_TYPED).status_code == REFUSED
    assert _unused_codes(protected_account) == [SECOND_CODE]


def test_two_sign_ins_with_one_code_at_the_same_moment_let_one_in(app, protected_account):
    responses = _at_the_same_moment(lambda: _sign_in(app, FIRST_CODE), lambda: _sign_in(app, FIRST_CODE))

    assert _statuses(responses) == [ACCEPTED, REFUSED]
    assert _unused_codes(protected_account) == [SECOND_CODE]


def test_two_sign_ins_with_different_codes_at_the_same_moment_never_bring_a_spent_code_back(
        app, protected_account):
    with_first_code, with_second_code = _at_the_same_moment(
        lambda: _sign_in(app, FIRST_CODE), lambda: _sign_in(app, SECOND_CODE))

    # The request that loses the race is refused and keeps its code; the code that let the other in is gone.
    assert _statuses([with_first_code, with_second_code]) == [ACCEPTED, REFUSED]
    code_by_outcome = {with_first_code.status_code: FIRST_CODE, with_second_code.status_code: SECOND_CODE}
    assert _unused_codes(protected_account) == [code_by_outcome[REFUSED]]
    assert _sign_in(app, code_by_outcome[ACCEPTED]).status_code == REFUSED
    assert _sign_in(app, code_by_outcome[REFUSED]).status_code == ACCEPTED


def test_a_sign_in_and_a_backup_code_check_with_one_code_at_the_same_moment_let_one_through(
        app, protected_account, auth_headers):
    headers = auth_headers(protected_account)

    responses = _at_the_same_moment(
        lambda: _sign_in(app, FIRST_CODE), lambda: _check_backup_code(app, headers, FIRST_CODE))

    assert _statuses(responses) == [ACCEPTED, REFUSED]
    assert _unused_codes(protected_account) == [SECOND_CODE]


def test_the_backup_code_check_takes_each_code_once_and_counts_the_rest(app, protected_account, auth_headers):
    headers = auth_headers(protected_account)

    first_use = _check_backup_code(app, headers, FIRST_CODE_AS_TYPED)
    second_use = _check_backup_code(app, headers, FIRST_CODE_AS_TYPED)
    last_code = _check_backup_code(app, headers, SECOND_CODE)
    with_none_left = _check_backup_code(app, headers, SECOND_CODE)

    assert (first_use.status_code, first_use.get_json()) == (
        ACCEPTED, {'message': 'Backup code verified', 'remaining_codes': 1})
    assert (second_use.status_code, second_use.get_json()) == (REFUSED, {'error': 'Invalid backup code'})
    assert (last_code.status_code, last_code.get_json()) == (
        ACCEPTED, {'message': 'Backup code verified', 'remaining_codes': 0})
    assert (with_none_left.status_code, with_none_left.get_json()) == (
        NOTHING_TO_CHECK, {'error': 'No backup codes available'})
    assert _unused_codes(protected_account) == []
