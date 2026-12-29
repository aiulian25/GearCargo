"""F05-B. Exercise the vehicle-scoped charging API and its persisted values."""
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from decimal import Decimal
from pathlib import Path
from threading import Barrier

import pytest

from app import db
from app.models import ChargingEntry, Entry, MutationOperation, Vehicle
from app.services.deletion import cleanup_pending
from tests.test_checklists import _mk_user
from tests.test_expense_documents_on_delete import attach, stored_document
from tests.test_list_query_count import statement_counter
from tests.test_mutation_retries import operation


BASE = dict(date='2026-04-30', location_type='home')
METERED = dict(BASE, energy_kwh='20', energy_basis='metered')


@pytest.fixture
def garage(user, auth_headers):
    user.currency = 'GBP'
    car = Vehicle(user_id=user.id, name='Plug-in', fuel_type='plugin_hybrid', distance_unit='km')
    db.session.add(car)
    db.session.commit()
    return auth_headers(user.id), car, f'/api/vehicles/{car.id}/charging'


def create(client, garage, **values):
    auth, _, url = garage
    response = client.post(url, headers=operation(auth), json=METERED | values)
    assert response.status_code == 201, response.json
    return response.json['entry']


def edit(client, garage, row, **values):
    auth, _, url = garage
    response = client.put(f"{url}/{row['id']}", headers=operation(auth, row['revision']), json=values)
    assert response.status_code == 200, response.json
    return response.json['entry']


def test_precision_round_trip_and_profile_change(client, garage, user):
    auth, car, url = garage
    values = dict(energy_kwh='12.345', tariff_per_kwh='0.234567', measurement_point='supply',
                  site_name='Acasă', charger_type='ac', end_charge_percent='80.25',
                  session_order=1, history_complete=False, odometer=0, notes='Overnight')
    row = create(client, garage, **values)
    expected = dict(BASE, **values, vehicle_id=car.id, type='charging', currency='GBP', energy_basis='metered',
                    amount='2.90', fixed_fee='0.00', cost_basis='calculated', billed_total=None)
    assert expected.items() <= row.items()
    assert 'liters' not in row and 'full_tank' not in row
    user.currency = 'EUR'
    db.session.commit()
    assert client.get(f"{url}/{row['id']}", headers=auth).json == row
    changed = edit(client, garage, row, notes='Revised')
    assert (expected | {'notes': 'Revised'}).items() <= changed.items()
    stored = db.session.get(Entry, row['id'])
    assert (stored.energy_kwh, stored.tariff_per_kwh) == (Decimal('12.345'), Decimal('0.234567'))
    # Round inputs to column precision, then round the full product once.
    estimate = create(client, garage, energy_basis='estimated', energy_kwh='2.9995', tariff_per_kwh='0.3349995')
    assert (estimate['energy_kwh'], estimate['tariff_per_kwh']) == ('3.000', '0.335000')
    assert (estimate['currency'], estimate['amount']) == ('EUR', '1.01')


def test_cost_sources_are_exclusive_and_unknown_stays_null(client, garage):
    auth, _, url = garage
    row = create(client, garage, location_type='public', currency='ron', fixed_fee='1.50')
    assert row['currency'] == 'RON' and row['cost_basis'] == 'unknown'
    assert row['odometer'] is row['amount'] is row['cost'] is None
    assert db.session.get(Entry, row['id']).amount is None
    assert client.get(url, headers=auth).json['entries'] == [row]
    for patch, expected, basis in [
        ({'tariff_per_kwh': '0.25'}, '6.50', 'calculated'),
        ({'billed_total': '6.20'}, '6.20', 'billed'),
        ({'fixed_fee': '2.00'}, '6.20', 'billed'),
        ({'billed_total': 0}, '0.00', 'billed'),
        ({'billed_total': '-0.50'}, '-0.50', 'billed'),
        ({'billed_total': None}, '7.00', 'calculated'),
        ({'tariff_per_kwh': 0}, '2.00', 'calculated'),
        ({'fixed_fee': 0}, '0.00', 'calculated'),
        ({'tariff_per_kwh': None}, None, 'unknown'),
    ]:
        row = edit(client, garage, row, **patch)
        assert row['cost_basis'] == basis and row['cost'] == row['amount'] == expected
        assert row['energy_kwh'] == '20.000'
    assert Entry.query.count() == 1 and Entry.query.one().amount is None
    bill = client.post(url, headers=operation(auth), json=dict(BASE, billed_total='4.00'))
    assert bill.status_code == 201
    saved = bill.json['entry']
    assert saved['energy_kwh'] is None and saved['energy_basis'] == 'unknown' and saved['amount'] == '4.00'
    item = f"{url}/{saved['id']}"
    assert client.put(item, headers=operation(auth, saved['revision']), json={'billed_total': None}).status_code == 400
    assert client.get(item, headers=auth).json == saved


def test_sub_cent_credit_has_same_zero_on_save_and_reload(client, garage):
    auth, _, url = garage
    row = create(client, garage, billed_total='-0.004')
    assert row['billed_total'] == row['amount'] == row['cost'] == '0.00'
    db.session.remove()
    assert client.get(f"{url}/{row['id']}", headers=auth).json == row


def test_rejected_inputs_leave_no_session_mileage_or_receipt(client, garage):
    auth, car, url = garage
    for field in ('date', 'location_type', 'energy_basis'):
        payload = {key: value for key, value in METERED.items() if key != field}
        assert client.post(url, headers=operation(auth), json=payload).status_code == 400
    for patch in [
        dict(date=None), dict(date='2026-02-29'), dict(date='2026-04-30T19:00:00Z'),
        dict(location_type='other'), dict(location_type=None),
        dict(energy_kwh=None, energy_basis='unknown'), dict(energy_basis='unknown'), dict(energy_basis=None),
        dict(energy_kwh='0.0004'), dict(energy_kwh='9999999.9995'), dict(energy_kwh=-1),
        dict(energy_kwh=True), dict(energy_kwh='NaN'), dict(measurement_point='battery'),
        dict(energy_basis='estimated', measurement_point='charger'), dict(charger_type='fast'),
        dict(tariff_per_kwh='1000000'), dict(tariff_per_kwh=-1), dict(fixed_fee='-0.01'),
        dict(billed_total='99999999.995'), dict(energy_kwh='1000', tariff_per_kwh='100000'),
        dict(currency='KWD'), dict(currency='ZZZ'), dict(odometer=-1), dict(odometer=1.5),
        dict(odometer=2147483648), dict(history_complete=1), dict(end_charge_percent=101),
        dict(session_order=0), dict(site_name='x' * 256), dict(vehicle_id=car.id + 1),
        dict(amount=10), dict(cost_basis='billed'), dict(liters=10), dict(full_tank=True),
    ]:
        response = client.post(url, headers=operation(auth), json=dict(METERED, odometer=950) | patch)
        assert response.status_code == 400, (patch, response.json)
    assert car.current_mileage == 0 and Entry.query.count() == MutationOperation.query.count() == 0
    maximum = create(client, garage, energy_kwh='9999999.999', billed_total='99999999.99',
                     odometer=2147483647, tariff_per_kwh='999999.999999')
    assert maximum['energy_kwh'] == '9999999.999' and maximum['amount'] == '99999999.99'
    item = f"{url}/{maximum['id']}"
    # Clearing the bill would overflow the effective amount. Reject the whole edit.
    response = client.put(item, headers=operation(auth, maximum['revision']),
                          json={'billed_total': None, 'odometer': 10})
    assert response.status_code == 400 and client.get(item, headers=auth).json == maximum


def test_failed_commit_allows_same_request_to_retry(client, garage, monkeypatch):
    auth, car, url = garage
    headers = operation(auth)
    payload = dict(METERED, odometer=700)

    def fail():
        raise RuntimeError('Injected charging commit failure')

    with monkeypatch.context() as fault:
        fault.setattr(db.session, 'commit', fail)
        with pytest.raises(RuntimeError, match='Injected charging commit failure'):
            client.post(url, headers=headers, json=payload)
    assert car.current_mileage == Entry.query.count() == MutationOperation.query.count() == 0
    assert client.post(url, headers=headers, json=payload).status_code == 201
    assert Entry.query.count() == MutationOperation.query.count() == 1
    assert car.current_mileage == 700


def test_edit_and_delete_do_not_lower_the_current_odometer(client, garage):
    auth, car, url = garage
    car.distance_unit = 'miles'
    db.session.commit()
    row = create(client, garage, odometer=700)
    assert row['odometer'] == car.current_mileage == 700
    row = edit(client, garage, row, odometer=820)
    assert row['odometer'] == car.current_mileage == 820
    row = edit(client, garage, row, odometer=750)
    assert row['odometer'] == 750 and car.current_mileage == 820
    assert client.delete(f"{url}/{row['id']}", headers=operation(auth, row['revision'])).status_code == 200
    assert car.current_mileage == 820


def test_unknown_vehicle_unit_allows_charging_without_inventing_a_distance(client, garage):
    auth, car, url = garage
    car.distance_unit = None  # An older import without a declared unit.
    db.session.commit()
    row = create(client, garage, tariff_per_kwh='0.25')
    assert row['amount'] == '5.00' and row['odometer'] is None
    item = f"{url}/{row['id']}"
    for response in (client.post(url, json=dict(METERED, odometer=0), headers=operation(auth)),
                     client.put(item, json={'odometer': 50}, headers=operation(auth, row['revision']))):
        assert response.status_code == 400 and response.json['field'] == 'odometer'
    assert client.get(url, headers=auth).json['entries'] == [row] and car.current_mileage == 0


@pytest.mark.parametrize('delete_files', [False, True])
def test_attached_document_survives_failed_delete_and_follows_explicit_choice(
        app, client, garage, monkeypatch, delete_files):
    auth, car, url = garage
    row = create(client, garage)
    item = f"{url}/{row['id']}"
    file_id = attach(client, auth, vehicle_id=str(car.id), entry_id=str(row['id']))
    parent, present, path = stored_document(app, file_id)
    assert present and parent == row['id']
    current = client.get(item, headers=auth).json
    assert [file['id'] for file in current['attachments']] == [file_id]
    headers = operation(auth, current['revision'])
    params = {'documents': 'delete'} if delete_files else {}

    def fail():
        raise RuntimeError('Injected charging delete failure')

    with monkeypatch.context() as fault:
        fault.setattr(db.session, 'commit', fail)
        with pytest.raises(RuntimeError, match='Injected charging delete failure'):
            client.delete(item, headers=headers, query_string=params)
    cleanup_pending()
    assert client.get(item, headers=auth).json == current
    assert stored_document(app, file_id) == (parent, True, path)
    assert client.delete(item, headers=headers, query_string=params).status_code == 200
    cleanup_pending()
    if delete_files:
        assert stored_document(app, file_id) is None and not Path(path).exists()
    else:
        assert stored_document(app, file_id) == (None, True, path)


def test_replay_conflicts_and_deletion(client, garage):
    auth, _, url = garage
    headers = operation(auth)
    first = client.post(url, headers=headers, json=METERED)
    retry = client.post(url, headers=headers, json=METERED)
    assert first.status_code == retry.status_code == 201
    assert first.data == retry.data and retry.headers['Idempotent-Replay'] == 'true'
    reused = client.post(url, headers=headers, json=dict(METERED, billed_total=5))
    assert reused.status_code == 409 and reused.json['code'] == 'OPERATION_KEY_REUSED'
    row = first.json['entry']
    item = f"{url}/{row['id']}"
    assert client.put(item, json={'notes': 'No revision'}, headers=auth).status_code == 428
    assert client.delete(item, headers=auth).status_code == 428
    headers = operation(auth, row['revision'])
    patch = {'energy_kwh': '7.123'}  # Detail alone must advance the base revision.
    saved = client.put(item, json=patch, headers=headers)
    replay = client.put(item, json=patch, headers=headers)
    assert saved.status_code == replay.status_code == 200 and saved.data == replay.data
    newer = saved.json['entry']
    assert newer['revision'] == row['revision'] + 1
    for response in (client.put(item, headers=operation(auth, row['revision']), json={'odometer': 600}),
                     client.delete(item, headers=operation(auth, row['revision']))):
        assert response.status_code == 409 and response.json['code'] == 'REVISION_CONFLICT'
        assert response.json['current'] == newer
    assert Entry.query.count() == 1
    headers = operation(auth, newer['revision'])
    removed = client.delete(item, headers=headers)
    replay = client.delete(item, headers=headers)
    assert removed.status_code == replay.status_code == 200 and replay.data == removed.data
    assert client.get(item, headers=auth).status_code == 404
    assert Entry.query.count() == ChargingEntry.query.count() == 0


def test_scope_archive_and_rollout_guard(app, client, garage, user, auth_headers):
    auth, car, url = garage
    other = Vehicle(user_id=user.id, name='Second car')
    db.session.add(other)
    db.session.commit()
    outside = auth_headers(_mk_user('second@example.invalid', 'second').id)
    row = create(client, garage, site_name='Home charger')
    assert client.get(url, headers=outside).status_code == 404
    assert client.post(url, headers=operation(outside), json=METERED).status_code == 404
    item = f"{url}/{row['id']}"
    move = client.put(item, headers=operation(auth, row['revision']), json={'vehicle_id': other.id})
    assert move.status_code == 400
    for headers, path in ((outside, item), (auth, f"/api/vehicles/{other.id}/charging/{row['id']}")):
        assert client.get(path, headers=headers).status_code == 404
        for revision in (row['revision'], row['revision'] + 1):
            for response in (client.put(path, json={'notes': 'Foreign'}, headers=operation(headers, revision)),
                             client.delete(path, headers=operation(headers, revision))):
                assert response.status_code in (404, 409)
                assert (response.json or {}).get('current') is None

    def writes():
        yield client.post(url, headers=operation(auth), json=METERED)
        yield client.put(item, headers=operation(auth, row['revision']), json={'notes': 'Locked'})
        yield client.delete(item, headers=operation(auth, row['revision']))

    assert client.post(f'/api/vehicles/{car.id}/archive', headers=auth).status_code == 200
    assert client.get(url, headers=auth).json['entries'] == [row]
    for response in writes():
        assert response.status_code == 409 and response.json['code'] == 'VEHICLE_ARCHIVED'
    assert client.post(f'/api/vehicles/{car.id}/unarchive', headers=auth).status_code == 200
    app.config['CHARGING_WRITES_ENABLED'] = False
    for response in writes():
        assert response.status_code == 403
    assert client.get(item, headers=auth).json == row and Entry.query.count() == 1


def test_same_day_pagination_is_stable_and_batched(client, garage, user, statement_counter):
    auth, car, url = garage
    empty = client.get(url, headers=auth).json
    assert empty['entries'] == [] and empty['total'] == 0
    for params in ('page=0', 'per_page=101', 'page=missing', 'per_page=1.5'):
        assert client.get(f'{url}?{params}', headers=auth).status_code == 400
    db.session.add_all(ChargingEntry(user_id=user.id, vehicle_id=car.id, date=date(2026, 4, 30),
                                    location_type='public', energy_basis='metered', energy_kwh=1,
                                    amount=0, billed_total=0, cost_basis='billed') for _ in range(100))
    db.session.commit()
    older = create(client, garage, date='2026-04-29')
    newest = create(client, garage)
    counts = []
    for size in (1, 100):
        statement_counter.clear()
        page = client.get(url, headers=auth, query_string={'per_page': size}).json
        counts.append(len(statement_counter))
        assert len(page['entries']) == page['per_page'] == size and page['total'] == 102
        assert page['entries'][0] == newest
    assert 0 < counts[1] <= counts[0]
    tail = client.get(url + '?per_page=100&page=2', headers=auth).json
    assert page['pages'] == tail['current_page'] == 2 and tail['entries'][-1] == older
    ids = [row['id'] for row in page['entries'] + tail['entries'][:-1]]
    assert ids == sorted(set(ids), reverse=True) and len(ids) == 101


def test_hybrid_charge_locks_units_and_never_enters_full_tank_walk(client, garage):
    auth, car, url = garage
    charge = create(client, garage, date='2026-04-15', tariff_per_kwh='0.25')
    vehicle = f'/api/vehicles/{car.id}'
    lock = client.put(vehicle, headers=auth, json={'distance_unit': 'miles'})
    assert lock.status_code == 409 and lock.json['code'] == 'DISTANCE_UNIT_LOCKED'
    assert client.get(f"/api/fuel/{charge['id']}", headers=auth).status_code == 404
    for day, liters, odo, full in [(1, 15, 0, True), (10, 4, 50, False), (30, 6, 200, True)]:
        response = client.post('/api/fuel', headers=operation(auth), json={
            'vehicle_id': car.id, 'fuel_type': 'petrol', 'date': f'2026-04-{day:02d}',
            'liters': liters, 'odometer': odo, 'full_tank': full, 'total_price': liters * 2})
        assert response.status_code == 201
    fuel = client.get('/api/fuel', headers=auth).json
    assert fuel['total'] == 3 and fuel['entries'][0]['trip_distance'] == 200
    assert fuel['entries'][0]['fuel_efficiency'] == 5
    stats = client.get('/api/fuel/stats', headers=auth).json
    assert (stats['entry_count'], stats['total_liters'], stats['total_cost']) == (3, 25, 50)
    charge = edit(client, garage, charge, energy_kwh=60, odometer=150)
    assert client.get('/api/fuel', headers=auth).json == fuel
    assert client.delete(f"{url}/{charge['id']}", headers=operation(auth, charge['revision'])).status_code == 200
    assert client.get('/api/fuel/stats', headers=auth).json == stats


def test_simultaneous_edits_allow_one_writer(app, client, garage):
    if db.engine.dialect.name != 'postgresql':
        pytest.skip('Requires PostgreSQL row locks')
    auth, _, url = garage
    row = create(client, garage)
    item = f"{url}/{row['id']}"
    barrier = Barrier(2)

    def update(amount):
        barrier.wait(timeout=10)
        return app.test_client().put(item, headers=operation(auth, row['revision']), json={'billed_total': amount})

    db.session.remove()
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(update, [1, 2]))
    saved, stale = sorted(responses, key=lambda r: r.status_code)
    assert (saved.status_code, stale.status_code) == (200, 409)
    assert stale.json['current'] == saved.json['entry'] == client.get(item, headers=auth).json
