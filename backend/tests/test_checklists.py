"""Tests for F54 — user-configurable seasonal checklists.

Covers: state-inspection month settings round-trip + is_in_season honoring,
custom items (add → appears with custom flag, toggle persists, remove),
and validation (bad month 400, label caps, cross-user isolation).
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import date
from threading import Barrier

import pytest

from app import db
from app.models import InspectionResult, Reminder, ServiceEntry, Todo, User, Vehicle
from app.utils.timeutils import utc_today
from tests.performance_garages import TODAY, performance_garage


def _mk_user(email, username):
    u = User(email=email, username=username, is_active=True)
    u.set_password('Str0ng!Passw0rd')
    db.session.add(u)
    db.session.commit()
    return u


def _state_inspection(body):
    return next(c for c in body['checklists'] if c['id'] == 'state_inspection')


# --- Settings (inspection months) -------------------------------------------

def test_inspection_months_roundtrip_and_in_season(app, client, user, auth_headers):
    current_month = utc_today().month

    # Default: no months set → year-round (not seasonal, always in season).
    body = client.get('/api/checklists', headers=auth_headers(user.id)).get_json()
    si = _state_inspection(body)
    assert si['is_seasonal'] is False
    assert si['is_in_season'] is True

    # Restrict to a month that is NOT the current one → hidden (out of season).
    other_month = 12 if current_month != 12 else 6
    resp = client.put('/api/checklists/settings',
                      headers=auth_headers(user.id),
                      json={'state_inspection_months': [other_month]})
    assert resp.status_code == 200
    assert resp.get_json()['settings']['state_inspection_months'] == [other_month]

    body = client.get('/api/checklists', headers=auth_headers(user.id)).get_json()
    si = _state_inspection(body)
    assert si['is_seasonal'] is True
    assert si['season_months'] == [other_month]
    assert si['is_in_season'] is False  # acceptance: hidden outside chosen months

    # Include the current month → in season again.
    client.put('/api/checklists/settings', headers=auth_headers(user.id),
               json={'state_inspection_months': [current_month]})
    si = _state_inspection(
        client.get('/api/checklists', headers=auth_headers(user.id)).get_json())
    assert si['is_in_season'] is True

    # Empty list clears the restriction → back to year-round.
    client.put('/api/checklists/settings', headers=auth_headers(user.id),
               json={'state_inspection_months': []})
    si = _state_inspection(
        client.get('/api/checklists', headers=auth_headers(user.id)).get_json())
    assert si['is_seasonal'] is False


def test_invalid_month_rejected(app, client, user, auth_headers):
    for bad in ([0], [13], ['x'], [3, 99]):
        resp = client.put('/api/checklists/settings',
                          headers=auth_headers(user.id),
                          json={'state_inspection_months': bad})
        assert resp.status_code == 400, bad


def test_months_deduped_and_sorted(app, client, user, auth_headers):
    resp = client.put('/api/checklists/settings',
                      headers=auth_headers(user.id),
                      json={'state_inspection_months': [5, 3, 5, 1]})
    assert resp.get_json()['settings']['state_inspection_months'] == [1, 3, 5]


# --- Custom items -----------------------------------------------------------

def test_add_custom_item_appears_with_flag(app, client, user, auth_headers):
    resp = client.post('/api/checklists/winter/custom-items',
                       headers=auth_headers(user.id), json={'label': 'Check tow-bar wiring'})
    assert resp.status_code == 200
    new_id = resp.get_json()['item']['id']
    assert new_id.startswith('custom_')

    body = client.get('/api/checklists', headers=auth_headers(user.id)).get_json()
    winter = next(c for c in body['checklists'] if c['id'] == 'winter')
    custom = next(i for i in winter['items'] if i['id'] == new_id)
    assert custom['custom'] is True
    assert custom['label'] == 'Check tow-bar wiring'
    assert custom['completed'] is False
    # Built-ins still present; total grew by one.
    assert winter['total_count'] == 9


def test_toggle_custom_item_persists(app, client, user, auth_headers):
    new_id = client.post('/api/checklists/winter/custom-items',
                         headers=auth_headers(user.id),
                         json={'label': 'Tow-bar'}).get_json()['item']['id']

    resp = client.post(f'/api/checklists/winter/items/{new_id}',
                       headers=auth_headers(user.id))
    assert resp.status_code == 200
    assert resp.get_json()['completed'] is True

    body = client.get('/api/checklists', headers=auth_headers(user.id)).get_json()
    winter = next(c for c in body['checklists'] if c['id'] == 'winter')
    assert next(i for i in winter['items'] if i['id'] == new_id)['completed'] is True


def test_mark_done_and_grouped_refresh_preserve_seasonal_progress(
        app, client, auth_headers, performance_garage):
    headers = auth_headers(performance_garage.owner_id)
    vid, = performance_garage.vehicle_ids
    url = '/api/checklists/recommendations'
    car, = client.get(url, headers=headers).json['vehicles']
    assert car['id'] == vid
    assert car['next_service_days'] == 0
    assert car['insurance_expiry'] == '2026-06-16'

    item = client.post('/api/checklists/summer/custom-items', headers=headers,
                       json={'label': 'Roof rack'}).json['item']
    toggle = client.post(f"/api/checklists/summer/items/{item['id']}", headers=headers)
    assert toggle.json['completed'] is True
    progress = client.get('/api/checklists', headers=headers).json
    assert next(c for c in progress['checklists'] if c['id'] == 'summer')['completed_count'] == 1
    assert client.get(url, headers=headers).json['vehicles'] == [car]

    result = client.post(f'/api/vehicles/{vid}/health/actions/complete', headers=headers,
                         json={'component': 'general_service', 'mileage': 12000, 'notes': 'Oil changed'})
    assert result.status_code == 201
    # Logging a service doesn't delete the earlier same-day entry. The client
    # can receive the same service again when it refreshes the grouped read.
    assert client.get(url, headers=headers).json['vehicles'] == [car]
    assert client.get('/api/checklists', headers=headers).json == progress
    with app.app_context():
        entry = db.session.get(ServiceEntry, result.json['service_entry_id'])
        assert (entry.vehicle_id, entry.date, entry.title) == (vid, TODAY, 'Service')
        assert (entry.odometer, entry.notes) == (12000, 'Oil changed')
        assert db.session.get(Vehicle, vid).current_mileage == 12000


def test_remove_custom_item_clears_completion(app, client, user, auth_headers):
    new_id = client.post('/api/checklists/winter/custom-items',
                         headers=auth_headers(user.id),
                         json={'label': 'Temp'}).get_json()['item']['id']
    client.post(f'/api/checklists/winter/items/{new_id}', headers=auth_headers(user.id))

    resp = client.delete('/api/checklists/winter/custom-items',
                        headers=auth_headers(user.id), json={'id': new_id})
    assert resp.status_code == 200

    body = client.get('/api/checklists', headers=auth_headers(user.id)).get_json()
    winter = next(c for c in body['checklists'] if c['id'] == 'winter')
    assert all(i['id'] != new_id for i in winter['items'])
    assert winter['total_count'] == 8  # back to the built-in count


def test_custom_item_label_validation(app, client, user, auth_headers):
    # Empty label rejected.
    assert client.post('/api/checklists/winter/custom-items',
                       headers=auth_headers(user.id), json={'label': '   '}).status_code == 400
    # Over 80 chars rejected.
    assert client.post('/api/checklists/winter/custom-items',
                       headers=auth_headers(user.id), json={'label': 'x' * 81}).status_code == 400


def test_custom_item_cap_enforced(app, client, user, auth_headers):
    for i in range(20):
        r = client.post('/api/checklists/summer/custom-items',
                        headers=auth_headers(user.id), json={'label': f'Item {i}'})
        assert r.status_code == 200
    over = client.post('/api/checklists/summer/custom-items',
                       headers=auth_headers(user.id), json={'label': 'One too many'})
    assert over.status_code == 400


def test_custom_item_isolated_per_user(app, client, user, auth_headers):
    with app.app_context():
        other = _mk_user('clother@example.com', 'clother')
        other_id = other.id
    client.post('/api/checklists/winter/custom-items',
                headers=auth_headers(other_id), json={'label': 'Their item'})

    body = client.get('/api/checklists', headers=auth_headers(user.id)).get_json()
    winter = next(c for c in body['checklists'] if c['id'] == 'winter')
    assert all(not i.get('custom') for i in winter['items'])


def test_invalid_checklist_and_item_rejected(app, client, user, auth_headers):
    assert client.post('/api/checklists/nope/custom-items',
                       headers=auth_headers(user.id), json={'label': 'x'}).status_code == 400
    # A custom id from nowhere cannot be toggled.
    assert client.post('/api/checklists/winter/items/custom_deadbeef',
                       headers=auth_headers(user.id)).status_code == 400


# F04-A. Account ticks, vehicle results and Mark Done are separate actions.
@pytest.fixture
def garage(user, auth_headers, monkeypatch):
    monkeypatch.setattr('app.routes.checklists.utc_today', lambda: date(2026, 12, 31))
    cars = [Vehicle(user_id=user.id, name=name) for name in ('Car One', 'Car Two')]
    db.session.add_all(cars)
    db.session.commit()
    return auth_headers(user.id), cars[0], cars[1]


def inspection(car, checklist='winter'):
    return f'/api/checklists/{checklist}/inspections/{car.id}'


def read(client, headers, car, checklist='winter', query=''):
    response = client.get(inspection(car, checklist) + query, headers=headers)
    assert response.status_code == 200, response.json
    assert response.cache_control.no_store and response.cache_control.private
    assert response.json['vehicle_id'] == car.id
    assert response.json['checklist_id'] == checklist
    return response.json


def item(view, key):
    return next(row for row in view['items'] if row['item_id'] == key)


def scope(view):
    return {key: view[key] for key in ('vehicle_revision', 'season_year', 'occurrence')}


def selection(view, key='winter_tires', status='failed', note=None):
    return dict(**scope(view), item_id=key, status=status, note=note,
                result_revision=item(view, key)['revision'])


def reset(view):
    return dict(**scope(view), results=[dict(id=row['id'], revision=row['revision'])
                                        for row in view['items'] if row['id'] is not None])


def intent(headers, suffix):
    return {**headers, 'X-GearCargo-Mutation-Version': '1', 'Idempotency-Key': f'inspection-action-{suffix}'}


def test_vehicle_inspection_is_explicit_and_independent(client, garage):
    headers, a, b = garage
    key = 'winter_tires'
    assert client.post('/api/checklists/winter/items/winter_tires', headers=headers).status_code == 200
    account = client.get('/api/checklists', headers=headers).json
    assert account['inspection_version'] == 1
    assert account['checklists'][0]['completed_count'] == 1
    first = read(client, headers, a)
    second = read(client, headers, b)
    assert first['history'] == [] and first['occurrence'] == 1 and first['can_reset'] is False
    for view in first, second:
        assert item(view, key) == dict(item_id=key, id=None, revision=None, status='unchecked',
                                       updated_at=None, custom_label=None, note=None, task=None)
    assert not InspectionResult.query.count()
    for car, view, status, note in ((a, first, 'passed', None), (b, second, 'failed', '  Replace front left  ')):
        reply = client.post(inspection(car), headers=headers, json=selection(view, status=status, note=note))
        assert reply.status_code == 200 and reply.json['action'] == 'save'
    passed, failed = (item(read(client, headers, car), key) for car in (a, b))
    assert passed['id'] != failed['id']
    assert passed['status'] == 'passed' and passed['note'] is None
    assert failed['status'] == 'failed' and failed['note'] == 'Replace front left'
    assert failed['updated_at'].endswith('Z')
    assert client.get('/api/checklists', headers=headers).json == account
    assert not (ServiceEntry.query.count() or Todo.query.count() or Reminder.query.count())
    done = client.post(f'/api/vehicles/{b.id}/health/actions/complete', headers=headers,
                       json={'component': 'general_service'})
    assert done.status_code == 201 and ServiceEntry.query.count() == 1
    assert item(read(client, headers, b), key) == failed
    assert client.post('/api/checklists/winter/reset', headers=headers).status_code == 200
    assert client.get('/api/checklists', headers=headers).json['checklists'][0]['completed_count'] == 0
    assert item(read(client, headers, a), key) == passed
    assert item(read(client, headers, b), key) == failed


def test_vehicle_inspection_new_year_reset_and_history(client, garage, monkeypatch):
    headers, car, other = garage
    url = inspection(car)
    key = 'winter_tires'
    december = read(client, headers, car)
    assert december['season_year'] == 2026
    body = selection(december, note='Check tread')
    save_headers = intent(headers, 'first')
    saved = client.post(url, json=body, headers=save_headers)
    assert saved.status_code == 200
    assert 'Check tread' not in saved.get_data(as_text=True)
    assert client.post(inspection(other), headers=headers, json=selection(read(client, headers, other))).status_code == 200
    monkeypatch.setattr('app.routes.checklists.utc_today', lambda: date(2027, 1, 1))
    jan = read(client, headers, car)
    assert jan['season_year'] == 2026 and jan['occurrence'] == 1
    record = item(jan, key)
    assert record['id'] == saved.json['result_id']
    assert record['status'] == 'failed' and record['note'] == 'Check tread'
    reset_headers = intent(headers, 'reset')
    new = client.post(url + '/reset', headers=reset_headers, json=reset(jan))
    assert new.status_code == 200 and new.json['action'] == 'reset'
    blank = read(client, headers, car)
    assert blank['occurrence'] == 2 and blank['season_year'] == 2026
    assert item(blank, key)['id'] is None and item(blank, key)['status'] == 'unchecked'
    old, = blank['history']
    assert old['id'] == record['id'] and old['note'] == 'Check tread' and old['reset_at']
    assert old['updated_at'] == record['updated_at'] and old['occurrence'] == 1
    assert client.post(url, headers=headers, json=selection(blank, status='passed')).status_code == 200
    for path, h, payload, expected in ((url, save_headers, body, saved), (url+'/reset', reset_headers, reset(jan), new)):
        replay = client.post(path, headers=h, json=payload)
        assert replay.json == expected.json and replay.headers['Idempotent-Replay'] == 'true'
        assert client.post(path, headers=headers, json=payload).status_code == 409
    assert client.post(url, headers=save_headers, json=selection(blank)).json['code'] == 'OPERATION_KEY_REUSED'
    second = read(client, headers, car)
    assert second['occurrence'] == 2 and item(second, key)['status'] == 'passed'
    assert item(second, key)['id'] != old['id']
    assert item(read(client, headers, other), key)['status'] == 'failed'
    monkeypatch.setattr('app.routes.checklists.utc_today', lambda: date(2027, 10, 1))
    later = read(client, headers, car)
    assert later['season_year'] == 2027 and later['occurrence'] == 1
    assert item(later, key)['status'] == 'unchecked'
    assert [r['status'] for r in later['history']] == ['passed', 'failed']
    assert client.post(url, headers=headers, json=selection(second)).status_code == 409
    assert InspectionResult.query.count() == 3


def test_removed_inspection_item_keeps_its_label_and_never_matches_a_replacement(client, garage):
    headers, car, other = garage
    custom = '/api/checklists/winter/custom-items'
    label = 'Verifică ușa din stânga'
    for data in (['invalid'], {'label': 1}, {'label': 'abc\x00'}):
        assert client.post(custom, headers=headers, json=data).status_code == 400
    assert client.delete(custom, headers=headers, json={'id': 'winter_tires'}).status_code == 400
    key = client.post(custom, headers=headers, json={'label': label}).json['item']['id']
    assert client.post(f'/api/checklists/winter/items/{key}', headers=headers).json['completed']
    view = read(client, headers, car)
    assert item(view, key)['status'] == 'unchecked' and item(view, key)['custom_label'] == label
    url = inspection(car)
    record = client.post(url, headers=headers, json=selection(view, key, note='  Loose bolt '))
    assert record.status_code == 200
    assert client.post(url, headers=headers, json=selection(view, status='passed')).status_code == 200
    assert client.post('/api/checklists/winter/reset', headers=headers).status_code == 200
    legacy = client.get('/api/checklists', headers=headers).json['checklists'][0]
    assert not legacy['completed_count'] and legacy['items'][-1]['id'] == key
    saved = read(client, headers, car)
    assert item(saved, key)['note'] == 'Loose bolt'
    other_view = read(client, headers, other)
    assert client.post(inspection(other), headers=headers, json=selection(other_view, key)).status_code == 200
    assert client.delete(custom, headers=headers, json={'id': key}).status_code == 200
    assert client.post(url, headers=headers, json=selection(saved, key, 'passed')).status_code == 409
    assert client.post(url + '/reset', headers=headers, json=reset(saved)).status_code == 409
    replacement = client.post(custom, headers=headers, json={'label': label}).json['item']['id']
    now = read(client, headers, car)
    assert key != replacement and item(now, replacement)['id'] is None
    assert all(r['item_id'] != key for r in now['items'])
    old, = now['history']
    assert old['id'] == record.json['result_id'] and old['item_id'] == key
    assert old['note'] == 'Loose bolt' and old['custom_label'] == label and old['reset_at'] is None
    assert client.post(url + '/reset', headers=headers, json=reset(now)).status_code == 200
    past = read(client, headers, car)['history']
    assert len(past) == 2 and past[0]['reset_at'] and past[0]['reset_at'] == past[1]['reset_at']
    # The second car has no remaining visible results. Its occurrence
    # can still be closed without inventing a check for a built-in item.
    removed = read(client, headers, other)
    assert removed['can_reset'] and reset(removed)['results'] == []
    assert client.post(inspection(other) + '/reset', headers=headers, json=reset(removed)).status_code == 200
    fresh = read(client, headers, other)
    assert fresh['occurrence'] == 2 and not fresh['can_reset']
    assert len(fresh['history']) == 1 and fresh['history'][0]['reset_at']
    assert fresh['history'][0]['note'] is None and fresh['history'][0]['item_id'] == key


def test_inspection_account_scope_archive_and_stale_edits(client, garage, auth_headers):
    headers, car, _ = garage
    url = inspection(car)
    view = read(client, headers, car)
    other = auth_headers(_mk_user('outside@example.com', 'outsider').id)
    assert client.get(url, headers=other).status_code == 404
    assert client.post(url, headers=other, json=selection(view)).status_code == 404
    assert client.get(inspection(car, 'unknown'), headers=headers).status_code == 400
    assert client.post(url, headers=headers, json=selection(view, note='ş' * 500)).status_code == 200
    saved = read(client, headers, car)
    assert client.post(url + '/reset', headers=other, json=reset(saved)).status_code == 404
    assert client.post(url, headers=headers, json=selection(view, status='passed')).status_code == 409
    assert client.post(url, headers=headers, json=selection(saved, status='unchecked')).status_code == 200
    cleared = read(client, headers, car)
    first, second = (item(v, 'winter_tires') for v in (saved, cleared))
    assert first['note'] == 'ş' * 500 and second['note'] is None
    assert first['id'] == second['id'] and first['revision'] != second['revision']
    assert second['status'] == 'unchecked' and not cleared['history']
    assert client.post(url + '/reset', headers=headers, json=reset(saved)).status_code == 409
    assert client.post(url, headers=headers, json=selection(cleared, 'antifreeze')).status_code == 200
    assert client.post(url + '/reset', headers=headers, json=reset(cleared)).status_code == 409
    before = read(client, headers, car)
    car.archived = True
    db.session.commit()
    assert client.get(url, headers=headers).json['code'] == 'VEHICLE_ARCHIVED'
    assert client.post(url, headers=headers, json=selection(before)).status_code == 409
    assert client.post(url + '/reset', headers=headers, json=reset(before)).status_code == 409
    car.archived = False
    db.session.commit()
    assert client.post(url, headers=headers, json=selection(before)).json['code'] == 'REVISION_CONFLICT'
    assert read(client, headers, car)['items'] == before['items']


def test_inspection_input_contract(client, garage):
    headers, car, _ = garage
    url = inspection(car)
    view = read(client, headers, car)
    valid = selection(view)
    for changes in ({'status': 'complete'}, {'status': 'unchecked'}, {'note': 'x' * 501},
                    {'note': ['x']}, {'note': 'a\x00b'}, {'status': 'passed', 'note': 'no'},
                    {'result_revision': True}, {'vehicle_revision': False}, {'occurrence': 0}):
        assert client.post(url, headers=headers, json={**valid, **changes}).status_code == 400, changes
    assert client.post(url, headers=headers, json=[]).status_code == 400
    assert client.post(url + '/reset', headers=headers, json=reset(view)).status_code == 400
    assert client.post(url, headers=headers, json=valid | {'item_id': 'ac_check'}).status_code == 409
    valid.pop('result_revision')
    assert client.post(url, headers=headers, json=valid).status_code == 400
    assert not InspectionResult.query.count()


def test_configurable_cycle_and_calendar_lists(client, garage, monkeypatch):
    headers, car, _ = garage
    state = 'state_inspection'
    url = inspection(car, state)

    def settings(months):
        response = client.put('/api/checklists/settings', headers=headers, json={'state_inspection_months': months})
        assert response.status_code == 200

    settings([1, 2, 12])
    view = read(client, headers, car, state)
    assert client.post(url, headers=headers, json=selection(view, 'brakes_test')).status_code == 200
    monkeypatch.setattr('app.routes.checklists.utc_today', lambda: date(2027, 1, 10))
    jan = read(client, headers, car, state)
    assert jan['season_year'] == 2026 and item(jan, 'brakes_test')['status'] == 'failed'
    assert read(client, headers, car, 'summer')['season_year'] == 2026
    assert read(client, headers, car, 'pre_purchase')['season_year'] == 2027
    settings([])
    year = read(client, headers, car, state)
    assert year['season_year'] == 2027 and item(year, 'brakes_test')['status'] == 'unchecked'
    assert client.post(url, headers=headers, json=selection(jan, 'brakes_test')).status_code == 409
    assert client.post(url, headers=headers, json=selection(year, 'brakes_test', 'passed')).status_code == 200
    settings([12, 1, 2])
    latest = read(client, headers, car, state)
    assert latest['season_year'] == 2027 and item(latest, 'brakes_test')['status'] == 'passed'
    assert [r['status'] for r in latest['history']] == ['failed']


def test_inspection_history_is_paged_with_a_bounded_query_count(client, garage):
    from tests.benchmark_api import sql_meter

    headers, car, _ = garage
    rows = [InspectionResult(user_id=car.user_id, vehicle_id=car.id, checklist_id='winter',
                             item_id='winter_tires', season_year=year, occurrence=1,
                             status='failed', note='x' * 500) for year in range(1981, 2026)]
    db.session.add_all(rows)
    db.session.commit()
    expected = sorted((row.id for row in rows), reverse=True)
    # Materialize the URL outside the meter. The fixture vehicle is
    # expired by the seed commit and looking up car.id issues a SELECT.
    path = inspection(car)
    received, query = [], ''
    with sql_meter(db.engine) as measure:
        for length in (20, 20, 5):
            with measure() as counts:
                response = client.get(path + query, headers=headers)
            assert response.status_code == 200
            page = response.json
            assert counts.sql <= 6
            assert len(page['history']) == length
            received.extend(row['id'] for row in page['history'])
            query = f"?before={page['history_next']}"
    assert page['history_next'] is None and received == expected
    for value in ('', '-1', '0', 'invalid', '2147483648'):
        assert client.get(inspection(car) + '?before=' + value, headers=headers).status_code == 400


def test_inspection_competing_edits_and_reset(app, client, garage):
    headers, car, _ = garage
    url = inspection(car)

    def race(left, right):
        db.session.commit()
        barrier = Barrier(2, timeout=10)

        def write(action):
            path, key, body = action
            with app.test_client() as tab:
                barrier.wait()
                response = tab.post(path, headers=intent(headers, key), json=body)
                return response.status_code, response.json, response.headers.get('Idempotent-Replay')

        with ThreadPoolExecutor(2) as pool:
            return list(pool.map(write, (left, right)))

    first = (url, 'same', selection(read(client, headers, car), note='Inspect front wheel'))
    a, b = race(first, first)
    assert a[:2] == b[:2] and a[0] == 200 and {a[2], b[2]} == {None, 'true'}
    saved = read(client, headers, car)
    pair = race((url, 'left', selection(saved, status='passed')),
                (url, 'right', selection(saved, note='Recheck rear wheel')))
    assert sorted(result[0] for result in pair) == [200, 409]
    changed = read(client, headers, car)
    pair = race((url, 'new-item', selection(changed, 'antifreeze')),
                (url + '/reset', 'next', reset(changed)))
    assert sorted(result[0] for result in pair) == [200, 409]
    final = read(client, headers, car)
    if pair[0][0] == 200:
        assert final['occurrence'] == 1 and item(final, 'antifreeze')['status'] == 'failed'
        assert final['history'] == []
    else:
        assert final['occurrence'] == 2 and len(final['history']) == 1
        assert all(row['id'] is None for row in final['items'])
