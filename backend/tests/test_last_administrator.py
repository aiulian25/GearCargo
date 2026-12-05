"""Two administrators removing each other at the same moment leave one, not none (audit L-14).

Before, demoting or deactivating an administrator counted the active administrators and changed the
account later: two administrators doing it to each other at once both counted two and both succeeded,
which left no administrator and reopened public registration.
"""
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from app import db
from app.models import ActivityLog, User
from app.routes import admin as admin_routes

PASSWORD = 'Unbreached-Passphrase-4821'
# Keeps each request between its check and its commit long enough for the other one to arrive.
DECISION_SECONDS = 0.3
BARRIER_TIMEOUT_SECONDS = 10
CHANGED = 200
REFUSED = 400
VEHICLE_LIMIT = 5
ADMIN_STATUS_CHANGE = 'admin_status_change'


@pytest.fixture()
def slow_decision(monkeypatch):
    parse = admin_routes.parse_optional_int

    def parse_slowly(*args, **kwargs):
        time.sleep(DECISION_SECONDS)
        return parse(*args, **kwargs)

    monkeypatch.setattr(admin_routes, 'parse_optional_int', parse_slowly)


@pytest.fixture()
def two_administrators(app):
    with app.app_context():
        administrators = [User(username=f'admin{index}', email=f'admin{index}@example.invalid',
                               is_active=True, is_admin=True) for index in range(2)]
        for administrator in administrators:
            administrator.set_password(PASSWORD)
        db.session.add_all(administrators)
        db.session.commit()
        return [administrator.id for administrator in administrators]


def active_administrators(app):
    with app.app_context():
        return User.query.filter_by(is_admin=True, is_active=True).count()


def change_each_other(app, auth_headers, administrators, changes):
    first, second = administrators
    headers = {administrator: auth_headers(administrator, is_admin=True) for administrator in administrators}
    barrier = Barrier(len(administrators))

    def change(actor, target, fields):
        barrier.wait(timeout=BARRIER_TIMEOUT_SECONDS)
        response = app.test_client().put(f'/api/admin/users/{target}', headers=headers[actor],
                                         json={**fields, 'vehicle_limit': VEHICLE_LIMIT})
        return response.status_code

    with ThreadPoolExecutor(max_workers=len(administrators)) as pool:
        outcomes = [pool.submit(change, first, second, changes[0]), pool.submit(change, second, first, changes[1])]
        return sorted(outcome.result() for outcome in outcomes)


@pytest.mark.parametrize('changes', [
    ({'is_admin': False}, {'is_admin': False}),
    ({'is_active': False}, {'is_active': False}),
    ({'is_admin': False}, {'is_active': False}),
])
def test_administrators_removing_each_other_at_once_leave_one(app, auth_headers, two_administrators,
                                                               slow_decision, changes):
    statuses = change_each_other(app, auth_headers, two_administrators, changes)

    assert statuses == [CHANGED, REFUSED]
    assert active_administrators(app) == 1


def test_one_administrator_may_still_demote_the_other(app, client, auth_headers, two_administrators):
    first, second = two_administrators

    response = client.put(f'/api/admin/users/{second}', headers=auth_headers(first, is_admin=True),
                          json={'is_admin': False})

    assert response.status_code == CHANGED
    assert active_administrators(app) == 1
    with app.app_context():  # logged after the commit now, still logged
        logged = ActivityLog.query.filter_by(event_type=ADMIN_STATUS_CHANGE, user_id=first).one()
        assert logged.extra_data == {'target_user_id': second, 'new_is_admin': False}
