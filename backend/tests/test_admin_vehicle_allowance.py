"""FIX-132: an account created with an unlimited vehicle allowance stays unlimited.

Zero (and a blank field) became NULL in the route, and the column default then turned that NULL into ten.
"""
import pytest

from app import db
from app.models import User
from tests.test_access_change_ends_sessions import administrator  # noqa: F401  (fixture)

ADMIN_USERS_URL = '/api/admin/users'
DEFAULT_LIMIT = 10


def _create(client, headers, number, **limit):
    return client.post(ADMIN_USERS_URL, headers=headers, json={
        'email': f'driver{number}@example.invalid', 'username': f'driver{number}',
        'password': 'Driver-Pass-2026-Long!', **limit})


@pytest.mark.parametrize('limit, stored', [
    ({}, DEFAULT_LIMIT), ({'vehicle_limit': 0}, None), ({'vehicle_limit': '0'}, None),
    ({'vehicle_limit': ''}, None), ({'vehicle_limit': None}, None), ({'vehicle_limit': 3}, 3),
])
def test_the_allowance_given_at_creation_is_kept_through_reload_and_edit(
        client, administrator, auth_headers, limit, stored):  # noqa: F811
    headers = auth_headers(administrator.id, is_admin=True)

    created = _create(client, headers, len(str(limit)), **limit)

    assert created.status_code == 201, created.get_json()
    user_id = created.get_json()['user']['id']
    db.session.expire_all()
    assert db.session.get(User, user_id).vehicle_limit == stored
    listed = client.get(ADMIN_USERS_URL, headers=headers).get_json()['users']
    assert next(row for row in listed if row['id'] == user_id)['vehicle_limit'] == stored
    if limit:
        edited = client.put(f'{ADMIN_USERS_URL}/{user_id}', headers=headers, json=limit)
        assert edited.status_code == 200, edited.get_json()
        db.session.expire_all()
        assert db.session.get(User, user_id).vehicle_limit == stored


def test_an_unlimited_account_can_add_an_eleventh_vehicle(client, administrator, auth_headers):  # noqa: F811
    headers = auth_headers(administrator.id, is_admin=True)
    user_id = _create(client, headers, 99, vehicle_limit=0).get_json()['user']['id']
    # An administrator's password is temporary; the driver has replaced it.
    db.session.get(User, user_id).must_change_password = False
    db.session.commit()
    driver = auth_headers(user_id)
    for number in range(DEFAULT_LIMIT + 1):
        added = client.post('/api/vehicles', headers=driver, json={'name': f'Car {number}'})
        assert added.status_code == 201, added.get_json()
