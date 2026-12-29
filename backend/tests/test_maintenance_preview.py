"""F03-C. Read-only, vehicle-scoped inputs for service reminder proposals."""
from datetime import date, timedelta

import pytest
from sqlalchemy import event

from app import db
from app.models import Reminder, RepairEntry, ServiceEntry, User, Vehicle
from app.services.maintenance import MAINTENANCE_INTERVALS


TODAY = date(2025, 1, 31)


@pytest.fixture
def car(user, monkeypatch):
    monkeypatch.setattr('app.routes.vehicles.utc_today', lambda: TODAY)
    vehicle = Vehicle(user_id=user.id, name='Daily', current_mileage=18000, distance_unit='mi',
                      maintenance_intervals={'oil_change': 6500, 'spark_plugs': 'disabled'})
    db.session.add(vehicle)
    db.session.commit()
    return vehicle


def _url(car):
    return f'/api/vehicles/{car.id}/maintenance-preview'


def _service(car, kind, day=TODAY, **kwargs):
    service = ServiceEntry(user_id=car.user_id, vehicle_id=car.id, date=day,
                           service_type=kind, currency='GBP', **kwargs)
    db.session.add(service)
    db.session.flush()
    return service


def _reminder(car, title, day=TODAY, **kwargs):
    reminder = Reminder(user_id=car.user_id, vehicle_id=car.id, due_date=day, title=title, **kwargs)
    db.session.add(reminder)
    db.session.flush()
    return reminder


def _read(car, client, auth_headers):
    db.session.commit()
    response = client.get(_url(car), headers=auth_headers(car.user_id))
    assert response.status_code == 200, response.json
    body = response.json
    return body, {item['key']: item for item in body['components']}


def test_preview_never_promotes_examples_or_assumes_missing_readings(car, client, auth_headers):
    car.maintenance_intervals = {**car.maintenance_intervals, 'air_filter': True,
                                 'coolant': -1, 'battery': '9000', 'tires': 500001}
    car.current_mileage = None
    data, parts = _read(car, client, auth_headers)
    assert data['today'] == '2025-01-31'
    assert data['vehicle_id'] == car.id and data['revision'] == car.revision
    assert data['distance_unit'] == 'miles' and data['current_mileage'] is None
    assert data['work'] == [] and not data['work_truncated']
    assert list(parts) == [key for key in MAINTENANCE_INTERVALS if key != 'spark_plugs']
    assert all(part['last_service'] is None for part in parts.values())
    assert parts.pop('oil_change')['interval'] == 6500
    assert all(part['interval'] is None for part in parts.values())
    car.maintenance_intervals = dict.fromkeys(MAINTENANCE_INTERVALS, 'disabled')
    assert _read(car, client, auth_headers)[0]['components'] == []


def test_scope_archive_and_read_only_boundary(user, car, client, auth_headers):
    other = User(username='elsewhere', email='elsewhere@example.invalid', password_hash='unused')
    sibling = Vehicle(user_id=user.id, name='Other')
    db.session.add_all([other, sibling])
    db.session.flush()
    _service(sibling, 'oil_change', title='Elsewhere')
    _reminder(sibling, 'Elsewhere')
    # Even inconsistent legacy rows must match both owner and vehicle.
    db.session.add_all([
        ServiceEntry(vehicle_id=car.id, user_id=other.id, service_type='oil_change', title='Elsewhere'),
        Reminder(vehicle_id=car.id, user_id=other.id, due_date=TODAY, title='Elsewhere'),
    ])
    db.session.commit()
    assert client.get(_url(car)).status_code == 401
    assert client.get(_url(car), headers=auth_headers(other.id)).status_code == 404
    assert client.post(_url(car), headers=auth_headers(user.id)).status_code == 405
    data, parts = _read(car, client, auth_headers)
    assert data['work'] == [] and parts['oil_change']['last_service'] is None
    car.archived = True
    db.session.commit()
    archived = client.get(_url(car), headers=auth_headers(user.id))
    assert archived.status_code == 409 and archived.json['code'] == 'VEHICLE_ARCHIVED'


def test_last_service_is_one_real_row_even_with_same_day_ties_and_future_bookings(car, client, auth_headers):
    car.distance_unit = 'km'
    earlier = _service(car, 'oil_change', odometer=17000, next_due_mileage=23500)
    newest = _service(car, 'coolant', service_types=['coolant', 'oil_change'], title='Garage log',
                      odometer=None, next_due_date=date(2026, 1, 31))
    battery = _service(car, 'other', date(2024, 2, 29), title='Battery replacement', odometer=0)
    _service(car, 'full_service', title='General inspection', odometer=17500, notes='Cabin filter')
    _service(car, 'brake_service', title='Brake Fluid', odometer=12111)
    db.session.add(RepairEntry(user_id=car.user_id, vehicle_id=car.id, title='Cabin filter', date=TODAY))
    later = _service(car, 'timing_belt', TODAY + timedelta(days=1), title='Belt appointment')
    data, parts = _read(car, client, auth_headers)
    assert data['distance_unit'] == 'km' and data['current_mileage'] == 18000
    for key in ('oil_change', 'coolant'):
        assert parts[key]['last_service'] == {
            'id': newest.id, 'revision': newest.revision, 'title': 'Garage log', 'date': '2025-01-31', 'odometer': None}
    assert parts['battery']['last_service'] == {
        'id': battery.id, 'revision': battery.revision, 'title': 'Battery replacement', 'date': '2024-02-29', 'odometer': 0}
    assert parts['brake_fluid']['last_service']['odometer'] == 12111
    for key in ('brake_pads', 'cabin_filter', 'timing_belt', 'air_filter'):
        assert parts[key]['last_service'] is None
    assert {(item['kind'], item['id']) for item in data['work']} == {
        ('next_due', earlier.id), ('next_due', newest.id), ('service', later.id)}
    scheduled = next(item for item in data['work'] if item['kind'] == 'service')
    assert scheduled['due_date'] == '2025-02-01' and scheduled['components'] == ['timing_belt']


def test_superseded_linked_and_manual_work_is_not_materialised_or_duplicated(car, client, auth_headers):
    old = _service(car, 'oil_change', date(2023, 1, 1), next_due_date=TODAY)
    stale = _reminder(car, 'Stale', source_service_id=old.id)
    active = _service(car, 'oil_change', date(2024, 2, 29), title='Oil',
                      odometer=12000, next_due_mileage=18500, next_due_date=date(2025, 2, 28))
    linked = _reminder(car, 'My edited title', date(2025, 3, 1), source_service_id=active.id,
                       due_mileage=19000, snoozed_until=None)
    replaced = _service(car, 'air_filter', date(2023, 5, 31), next_due_mileage=9000)
    _service(car, 'air_filter', date(2024, 5, 31))
    pointer = _service(car, 'coolant', title='Coolant', next_due_mileage=20100)
    completed = _service(car, 'cabin_filter', next_due_date=TODAY)
    _reminder(car, 'Done', source_service_id=completed.id, completed=True)
    _reminder(car, 'Ignore', dismissed=True)
    manual = _reminder(car, 'Workshop booking', due_mileage=19000)
    change = _reminder(car, 'Cambio de aceite del motor')
    belt = _reminder(car, 'Curea distribuție')
    brakes = _reminder(car, 'Check brake pads')
    data, parts = _read(car, client, auth_headers)
    assert parts['oil_change']['last_service']['id'] == active.id
    work = {(row['kind'], row['id']): row for row in data['work']}
    assert len(data['work']) == len(work) == 6
    assert ('next_due', replaced.id) not in work
    assert work['reminder', linked.id] == {
        'kind': 'reminder', 'id': linked.id, 'source_service_id': active.id,
        'title': 'My edited title', 'due_date': '2025-03-01', 'due_mileage': 19000,
        'components': ['oil_change']}
    assert work['next_due', pointer.id] == {
        'kind': 'next_due', 'id': pointer.id, 'source_service_id': pointer.id,
        'title': 'Coolant', 'due_date': None, 'due_mileage': 20100, 'components': ['coolant']}
    for record, keys in [(manual, []), (change, ['oil_change']), (belt, ['timing_belt']), (brakes, ['brake_pads'])]:
        assert work['reminder', record.id]['components'] == keys
    assert _read(car, client, auth_headers)[0] == data
    db.session.expire_all()
    assert not stale.dismissed
    assert Reminder.query.count() == 8
    assert ServiceEntry.query.count() == 6
    assert car.revision == data['revision'] and car.health_computed_at is None


def test_unknown_unit_still_provides_calendar_evidence(car, client, auth_headers):
    car.distance_unit = 'unknown'
    _service(car, 'oil_change', odometer=12000, next_due_mileage=18500)
    data, parts = _read(car, client, auth_headers)
    assert data['distance_unit'] is None and data['current_mileage'] is None
    assert parts['oil_change']['interval'] is None
    assert parts['oil_change']['last_service']['odometer'] is None
    assert parts['oil_change']['last_service']['date'] == '2025-01-31'
    assert data['work'][0]['due_mileage'] is None


def test_large_preview_caps_work_without_limiting_history_or_issuing_queries_per_row(car, client, auth_headers):
    # The only battery entry lies beyond the first batch of history.
    _service(car, 'other', date(2020, 1, 1), title='Batería', odometer=110)
    db.session.add_all(ServiceEntry(user_id=car.user_id, vehicle_id=car.id, service_type='oil_change',
                                    date=TODAY - timedelta(days=i), currency='GBP') for i in range(320))
    db.session.add_all(Reminder(user_id=car.user_id, vehicle_id=car.id, title=f'Task {i}',
                               due_date=TODAY + timedelta(days=i)) for i in range(150))
    _service(car, 'coolant', next_due_mileage=20000)
    db.session.commit()
    headers, url = auth_headers(car.user_id), _url(car)
    queries = []

    def observe(connection, cursor, statement, *args):
        queries.append(statement.lower())

    event.listen(db.engine, 'before_cursor_execute', observe)
    try:
        response = client.get(url, headers=headers)
    finally:
        event.remove(db.engine, 'before_cursor_execute', observe)
    assert response.status_code == 200
    data = response.json
    assert data['work_truncated'] is True and len(data['work']) == 100
    assert any(item['kind'] == 'next_due' for item in data['work'])
    assert next(item for item in data['components'] if item['key'] == 'battery')['last_service']['odometer'] == 110
    relevant = [q for q in queries if any(table in q for table in ('service_entries', 'reminders'))]
    assert len(relevant) <= 4
    assert not any('attachments' in q or 'entries.notes' in q for q in relevant)


def test_checks_and_unrelated_titles_are_not_maintenance_history(car, client, auth_headers):
    _service(car, 'other', title='Battery check')
    _service(car, 'other', title='Oil filter')
    _service(car, 'full_service', title='Check coolant level')
    _service(car, 'inspection', title='Brake pads')
    _service(car, 'other', title='No timing belt replacement needed')
    _service(car, 'other', title='Cabin air filter replaced')
    _service(car, 'other', title='Battery replacement quote', next_due_date=TODAY)
    _, parts = _read(car, client, auth_headers)
    assert [key for key, item in parts.items() if item['last_service']] == ['cabin_filter']


def test_mark_done_disambiguates_brakes_and_battery(car, client, auth_headers, monkeypatch):
    created = {}
    for key in ('brake_pads', 'battery', 'brake_fluid'):
        response = client.post(f'/api/vehicles/{car.id}/health/actions/complete',
                               headers=auth_headers(car.user_id), json={'component': key, 'mileage': 17000})
        assert response.status_code == 201
        created[key] = response.json['service_entry_id']
    today = db.session.get(ServiceEntry, created['battery']).date
    monkeypatch.setattr('app.routes.vehicles.utc_today', lambda: today)
    data, parts = _read(car, client, auth_headers)
    assert data['work'] == []
    for key, entry_id in created.items():
        assert parts[key]['last_service']['id'] == entry_id
        assert parts[key]['last_service']['odometer'] == 17000


def test_existing_open_link_wins_over_old_closed_duplicates(car, client, auth_headers):
    booked = _service(car, 'other', TODAY + timedelta(days=2), title='Workshop', next_due_date=TODAY)
    _reminder(car, 'Closed', source_service_id=booked.id, dismissed=True)
    live = _reminder(car, 'Battery check', source_service_id=booked.id)
    data, _ = _read(car, client, auth_headers)
    assert len(data['work']) == 2
    assert [row['id'] for row in data['work'] if row['kind'] == 'service'] == [booked.id]
    assert data['work'][0]['kind'] == 'reminder' and data['work'][0]['id'] == live.id
    assert data['work'][0]['components'] == ['battery']


def test_visible_work_agrees_with_scheduler_for_ties_and_multi_select(app, car, client, auth_headers, monkeypatch):
    from app.services import process_due_services

    monkeypatch.setattr('app.services.utc_today', lambda: TODAY)
    earlier = _service(car, 'oil_change', TODAY - timedelta(days=1), next_due_date=TODAY)
    multi = _service(car, 'coolant', service_types=['coolant', 'oil_change'], odometer=11500)
    same_day = _service(car, 'air_filter', next_due_date=TODAY)
    latest = _service(car, 'air_filter', odometer=11900)
    expected = {earlier.id, same_day.id}
    before, parts = _read(car, client, auth_headers)
    assert parts['oil_change']['last_service']['id'] == multi.id
    assert parts['air_filter']['last_service']['id'] == latest.id
    assert {row['source_service_id'] for row in before['work']} == expected
    assert all(row['kind'] == 'next_due' for row in before['work'])
    process_due_services(app)
    process_due_services(app)
    assert {item.source_service_id for item in Reminder.query.all()} == expected
    after, _ = _read(car, client, auth_headers)
    assert len(after['work']) == len(expected)
    assert all(row['kind'] == 'reminder' for row in after['work'])
    assert {row['source_service_id'] for row in after['work']} == expected
