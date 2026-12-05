"""The vehicle limit holds when several creates arrive at once (audit L-4).

Before, every create counted the account's vehicles before any of the others had committed, so all of them
passed the check: 30 simultaneous creates against the default limit of 10 made 12 vehicles on the audited
instance.
"""
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from app import db
from app.models import User, Vehicle
from app.routes import vehicles

VEHICLE_LIMIT = 3
SIMULTANEOUS_CREATES = 6
# Keeps the window between the count and the save open long enough for every request to count first.
SECONDS_BEFORE_SAVING = 0.3
BARRIER_TIMEOUT_SECONDS = 10
CREATED = 201
LIMIT_REACHED = 403
VEHICLES_URL = '/api/vehicles'


def set_vehicle_limit(app, user, limit):
    with app.app_context():
        db.session.get(User, user.id).vehicle_limit = limit
        db.session.commit()


def active_vehicles(app, user):
    with app.app_context():
        return Vehicle.query.filter_by(user_id=user.id, archived=False).count()


def create_together(app, headers, count):
    barrier = Barrier(count)

    def create(index):
        barrier.wait(timeout=BARRIER_TIMEOUT_SECONDS)
        response = app.test_client().post(VEHICLES_URL, headers=headers, json={'name': f'Car {index}'})
        return response.status_code, response.get_json()

    with ThreadPoolExecutor(max_workers=count) as pool:
        return list(pool.map(create, range(count)))


def save_slowly(monkeypatch):
    save = vehicles.commit_mutation

    def delayed_save():
        time.sleep(SECONDS_BEFORE_SAVING)
        save()

    monkeypatch.setattr(vehicles, 'commit_mutation', delayed_save)


def test_simultaneous_creates_stop_at_the_vehicle_limit(app, user, auth_headers, monkeypatch):
    set_vehicle_limit(app, user, VEHICLE_LIMIT)
    save_slowly(monkeypatch)
    headers = auth_headers(user.id)

    outcomes = create_together(app, headers, SIMULTANEOUS_CREATES)
    later = app.test_client().post(VEHICLES_URL, headers=headers, json={'name': 'Later car'})

    statuses = sorted(status for status, _ in outcomes)
    assert statuses == [CREATED] * VEHICLE_LIMIT + [LIMIT_REACHED] * (SIMULTANEOUS_CREATES - VEHICLE_LIMIT), outcomes
    assert active_vehicles(app, user) == VEHICLE_LIMIT
    # Losing the race is answered exactly like creating after the limit is reached.
    assert later.status_code == LIMIT_REACHED
    assert all(body == later.get_json() for status, body in outcomes if status == LIMIT_REACHED)


def test_an_account_without_a_limit_creates_them_all(app, user, auth_headers, monkeypatch):
    set_vehicle_limit(app, user, None)
    save_slowly(monkeypatch)

    outcomes = create_together(app, auth_headers(user.id), SIMULTANEOUS_CREATES)

    assert [status for status, _ in outcomes] == [CREATED] * SIMULTANEOUS_CREATES, outcomes
    assert active_vehicles(app, user) == SIMULTANEOUS_CREATES
