"""FIX-164: a garage order is an arrangement of exactly the active cars, saved one at a time.

A stale tab could save an order that left out a car added since, putting two cars at the same
position; a repeated car was accepted too; and two saves at the same moment could fail with 500.
"""
import threading
from concurrent.futures import ThreadPoolExecutor

import flask
import pytest

from app import db
from app.models import Vehicle
from app.routes.vehicles import ORDER_CHANGED_CODE

REORDER_URL = '/api/vehicles/reorder'
BARRIER_TIMEOUT_SECONDS = 3


def _car(owner_id, name, archived=False):
    vehicle = Vehicle(user_id=owner_id, name=name, archived=archived)
    db.session.add(vehicle)
    db.session.commit()
    return vehicle.id


def _garage(client, headers):
    return [vehicle['id'] for vehicle in client.get('/api/vehicles', headers=headers).json['vehicles']]


@pytest.fixture()
def three_cars(user):
    return [_car(user.id, name) for name in ('A', 'B', 'C')]


def test_an_arrangement_of_the_active_cars_is_saved(client, user, auth_headers, three_cars):
    headers = auth_headers(user.id)
    wanted = [three_cars[2], three_cars[0], three_cars[1]]

    saved = client.post(REORDER_URL, headers=headers, json={'order': wanted})

    assert saved.status_code == 200 and saved.json['order'] == wanted
    assert _garage(client, headers) == wanted


@pytest.mark.parametrize('stale', [
    pytest.param(lambda cars: cars[:2], id='a car added since'),
    pytest.param(lambda cars: [cars[0], cars[0], cars[1]], id='a repeated car'),
    pytest.param(lambda cars: [*cars, 999999], id='a car that is not yours'),
])
def test_an_order_of_other_cars_is_refused_with_the_current_order(client, user, auth_headers, three_cars, stale):
    headers = auth_headers(user.id)
    before = _garage(client, headers)

    refused = client.post(REORDER_URL, headers=headers, json={'order': stale(three_cars)})

    assert refused.status_code == 409 and refused.json['code'] == ORDER_CHANGED_CODE
    assert refused.json['order'] == before == _garage(client, headers)


def test_an_archived_car_is_not_part_of_the_order(client, user, auth_headers, three_cars):
    headers = auth_headers(user.id)
    archived = _car(user.id, 'Old', archived=True)

    assert client.post(REORDER_URL, headers=headers, json={'order': [*three_cars, archived]}).status_code == 409
    assert client.post(REORDER_URL, headers=headers, json={'order': three_cars[::-1]}).status_code == 200


@pytest.mark.parametrize('order', [[True, 2, 3], ['1', '2', '3']])
def test_identifiers_must_be_whole_numbers(client, user, auth_headers, three_cars, order):
    assert client.post(REORDER_URL, headers=auth_headers(user.id), json={'order': order}).status_code == 400


def test_two_saves_at_the_same_moment_both_finish_and_one_order_wins(app, user, auth_headers, three_cars):
    if db.engine.dialect.name != 'postgresql':
        pytest.skip('Overlapping writes need PostgreSQL')
    headers = auth_headers(user.id)
    first, second = [three_cars[1], three_cars[0], three_cars[2]], [three_cars[2], three_cars[0], three_cars[1]]
    # Both saves are held just before they write until the other arrives too. With the cars locked
    # the second cannot arrive, so the wait runs out and the first goes on alone.
    both_ready = threading.Barrier(2, timeout=BARRIER_TIMEOUT_SECONDS)
    commit = db.session.commit

    def commit_together():
        if flask.has_request_context() and flask.request.path == REORDER_URL:
            try:
                both_ready.wait()
            except threading.BrokenBarrierError:
                pass
        commit()

    db.session.remove()
    with pytest.MonkeyPatch.context() as patch, ThreadPoolExecutor(max_workers=2) as pool:
        patch.setattr(db.session, 'commit', commit_together)
        answers = list(pool.map(lambda order: app.test_client().post(REORDER_URL, headers=headers,
                                                                      json={'order': order}), [first, second]))
    db.session.remove()

    assert [answer.status_code for answer in answers] == [200, 200]
    assert _garage(app.test_client(), headers) in (first, second)
