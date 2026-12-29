"""Regression tests for vehicle headers, paginated attachments, timeline entries and insurance badges.

`Entry.attachments` was a `lazy='dynamic'` relationship and `Entry.to_dict`
called `self.attachments.all()` per row, so every paginated list ran
1 + per_page queries — 21 at the default page size, and 101 at the maximum.

The attachments cannot simply be dropped from these responses:
`VehicleExpenses.jsx:795` renders a per-row attachment button (count + OCR
badge) for the fuel, service, repair, tax and parking tables, all fed by these
endpoints. So the fix batches the load instead of removing it, and these tests
pin the query count to a constant that does not grow with the page.
"""

from datetime import date, timedelta

import pytest
from sqlalchemy import event

from app import db
from app.models import (Entry, FuelEntry, InsurancePolicy, RepairEntry,
                        ServiceEntry, TaxEntry, User, Vehicle)
from app.models.attachment import Attachment
from tests.performance_garages import performance_garage

ENTRIES_PER_PAGE = 20


@pytest.fixture
def statement_counter(app):
    """Count SQL statements issued while the block runs."""
    counted = []

    def _before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        counted.append(statement)

    with app.app_context():
        engine = db.engine
    event.listen(engine, 'before_cursor_execute', _before_cursor_execute)
    yield counted
    event.remove(engine, 'before_cursor_execute', _before_cursor_execute)


def _seed_entries_with_attachments(app, count=ENTRIES_PER_PAGE):
    with app.app_context():
        user = User(username='lists', email='lists@example.com', is_active=True,
                    currency='GBP')
        user.set_password('StrongPass123!')
        db.session.add(user)
        db.session.commit()
        vehicle = Vehicle(user_id=user.id, name='Golf', current_mileage=0)
        db.session.add(vehicle)
        db.session.commit()

        for index in range(count):
            entry = FuelEntry(
                user_id=user.id, vehicle_id=vehicle.id,
                date=date(2026, 1, 1) + timedelta(days=index),
                odometer=1000 + index, amount=50, currency='GBP', title='Fuel',
                liters=40, price_per_liter=1.25, total_price=50, full_tank=True,
            )
            db.session.add(entry)
            db.session.flush()
            db.session.add(Attachment(
                user_id=user.id, vehicle_id=vehicle.id, entry_id=entry.id,
                filename=f'receipt{index}.jpg',
                filepath=f'/tmp/receipt{index}.jpg', file_type='image/jpeg',
                file_size=1024, ocr_processed=True, ocr_text='TOTAL 50.00',
            ))
        db.session.commit()
        return user.id, vehicle.id


def _count_statements_for(client, statement_counter, url, user_id, auth_headers):
    statement_counter.clear()
    response = client.get(url, headers=auth_headers(user_id))
    assert response.status_code == 200, response.get_json()
    return len(statement_counter), response


@pytest.mark.parametrize('entries', [0, ENTRIES_PER_PAGE])
def test_vehicle_header_only_reads_display_columns(
        app, client, auth_headers, statement_counter, monkeypatch, entries):
    owner, car = _seed_entries_with_attachments(app, count=entries)
    headers = auth_headers(owner)
    url = f'/api/vehicles/{car}'
    statement_counter.clear()
    full = client.get(url, headers=headers)
    assert full.status_code == 200
    assert full.json['stats']['fuel_entries_count'] == entries
    assert full.json['distance_unit_locked'] is bool(entries)
    full_count = len(statement_counter)

    def unexpected(*args, **kwargs):
        pytest.fail('Header invoked the full serializer or checked the edit-only unit lock')

    monkeypatch.setattr(Vehicle, 'to_dict', unexpected)
    monkeypatch.setattr('app.utils.units.distance_unit_locked', unexpected)
    statement_counter.clear()
    # A missing vehicle costs authentication and a single lookup.
    assert client.get('/api/vehicles/999999?view=header', headers=headers).status_code == 404
    lookup_count = len(statement_counter)
    statement_counter.clear()
    header = client.get(url + '?view=header', headers=headers)
    assert header.status_code == 200
    assert header.json['id'] == car
    assert header.json['current_mileage'] == 0
    assert header.json['fuel_type'] == 'petrol'
    queries = [' '.join(sql.lower().split()) for sql in statement_counter]
    # Authentication precedes one vehicle read. No counts, history probes or late loads.
    assert len(queries) == lookup_count < full_count
    assert ' from vehicles ' in queries[-1]
    assert sum(' from vehicles ' in sql for sql in queries) == 1
    assert not any(field in queries[-1] for field in (
        'count(', ' join ', 'vehicles.vin', 'vehicles.maintenance_intervals',
        'vehicles.purchase_price', 'vehicles.photo', 'vehicles.tank_capacity',
    ))


def test_insurance_badges_group_policies_without_loading_documents(
        app, client, auth_headers, statement_counter, monkeypatch):
    owner, vehicle = _seed_entries_with_attachments(app, count=0)
    headers = auth_headers(owner)
    today = date(2026, 6, 15)
    monkeypatch.setattr('app.routes.insurance.utc_today', lambda: today)
    monkeypatch.setattr('app.models.insurance.utc_today', lambda: today)

    def add_policies(start, stop):
        with app.app_context():
            for i in range(start, stop):
                name = f'policy-{i}.pdf'
                db.session.add(InsurancePolicy(
                    user_id=owner, vehicle_id=vehicle, provider='Insurer', premium=100,
                    start_date=today, end_date=today + timedelta(days=i + 1),
                    document=Attachment(user_id=owner, vehicle_id=vehicle,
                                        filename=name, filepath=name)))
            db.session.commit()

    add_policies(0, 1)
    for path in ('active', 'expiring?days=30'):
        response = client.get(f'/api/insurance/{path}', headers=headers)
        assert response.status_code == 200
        assert response.json['policies'][0]['attachments'][0]['filename'] == 'policy-0.pdf'

    def unexpected_serializer(record):
        pytest.fail(f'Badges serialized a full {type(record).__name__}')

    monkeypatch.setattr(InsurancePolicy, 'to_dict', unexpected_serializer)
    monkeypatch.setattr(Attachment, 'to_dict', unexpected_serializer)

    def read_badges():
        statement_counter.clear()
        response = client.get('/api/insurance/badges', headers=headers)
        assert response.status_code == 200
        assert response.json == {'badges': [
            {'vehicle_id': vehicle, 'active': True, 'expires_on': '2026-06-16'}]}
        queries = [' '.join(sql.lower().split()) for sql in statement_counter]
        policies = [sql for sql in queries if 'insurance_policies' in sql]
        assert len(policies) == 1 and ' group by ' in policies[0]
        assert all('attachments' not in sql and 'document_attachment_id' not in sql
                   for sql in queries)
        return len(queries)

    single = read_badges()
    add_policies(1, 100)
    assert read_badges() == single


@pytest.mark.parametrize('performance_garage', ['timeline'], indirect=True)
def test_timeline_batches_subtypes_and_linked_documents(
        app, client, auth_headers, performance_garage, statement_counter):
    owner = performance_garage.owner_id
    vehicle = performance_garage.vehicle_ids[0]
    with app.app_context():
        # Distinct policy documents expose lazy loads inside TaxEntry.to_dict.
        for tax in TaxEntry.query.filter_by(vehicle_id=vehicle).all():
            filename = f'policy-{tax.id}.pdf'
            tax.insurance_policy = InsurancePolicy(
                user_id=owner, vehicle_id=vehicle, provider='Insurer', premium=100,
                start_date=tax.date, end_date=tax.date + timedelta(days=365),
                document=Attachment(user_id=owner, vehicle_id=vehicle,
                                    filename=filename, filepath=filename))
        db.session.commit()
        rows = Entry.query.filter_by(vehicle_id=vehicle).order_by(Entry.date.desc(), Entry.id.desc())
        expected = [row.to_dict(include_attachments=False) for row in rows]
    assert len(expected) == 200
    assert {row['type'] for row in expected[:10]} == {
        'fuel', 'service', 'repair', 'tax', 'parking', 'consumable'}
    taxes = [row for row in expected if row['type'] == 'tax']
    assert len(taxes) > 10 and all(row['insurance_policy']['attachments'] for row in taxes)

    headers = auth_headers(owner)
    for kind, entries in [('all', expected), ('tax', taxes)]:
        counts = {}
        for size in (10, 50, 200):
            statement_counter.clear()
            response = client.get(
                f'/api/vehicles/{vehicle}/timeline?type={kind}&per_page={size}', headers=headers)
            assert response.status_code == 200
            assert response.get_json()['entries'] == entries[:size]
            # The entry count follows auth, vehicle and standalone policy reads.
            # Include every subsequent SELECT, even nested document lookups.
            selects = [' '.join(sql.lower().split()) for sql in statement_counter
                       if sql.lstrip().upper().startswith('SELECT')]
            first = next(i for i, sql in enumerate(selects) if ' from entries ' in sql)
            counts[size] = len(selects) - first
        assert counts[10] == counts[50] == counts[200] <= 10, (kind, counts)


def test_fuel_list_query_count_does_not_grow_with_the_page(
        app, client, auth_headers, statement_counter):
    """The invariant is "constant", not a magic number.

    Comparing two page sizes is immune to the fixed overhead of the request
    (the token lookup issues its own queries), and it is the property that
    actually regressed: before the fix a 20-row page cost 20 more statements
    than a 5-row one.
    """
    user_id, vehicle_id = _seed_entries_with_attachments(app)

    small, _ = _count_statements_for(
        client, statement_counter,
        f'/api/fuel?vehicle_id={vehicle_id}&per_page=5', user_id, auth_headers)
    large, response = _count_statements_for(
        client, statement_counter,
        f'/api/fuel?vehicle_id={vehicle_id}&per_page={ENTRIES_PER_PAGE}',
        user_id, auth_headers)

    assert len(response.get_json()['entries']) == ENTRIES_PER_PAGE
    assert large == small, (
        f'{large} statements for {ENTRIES_PER_PAGE} rows vs {small} for 5 — '
        'the attachment load is still per-row')


def test_fuel_list_still_carries_the_attachment_data_the_table_renders(
        app, client, auth_headers):
    user_id, vehicle_id = _seed_entries_with_attachments(app, count=2)

    response = client.get(f'/api/fuel?vehicle_id={vehicle_id}',
                          headers=auth_headers(user_id))

    assert response.status_code == 200
    for item in response.get_json()['entries']:
        # VehicleExpenses.jsx needs the count and the OCR flags per row.
        assert len(item['attachments']) == 1
        assert item['attachments'][0]['ocr_processed'] is True
        assert item['attachments'][0]['has_text'] is True


def test_single_fuel_entry_still_returns_its_attachments(app, client, auth_headers):
    user_id, vehicle_id = _seed_entries_with_attachments(app, count=1)
    with app.app_context():
        entry_id = FuelEntry.query.one().id

    response = client.get(f'/api/fuel/{entry_id}', headers=auth_headers(user_id))

    assert response.status_code == 200
    assert len(response.get_json()['attachments']) == 1


@pytest.mark.parametrize('model, endpoint, extra', [
    (ServiceEntry, '/api/services', {'service_type': 'oil_change',
                                     'service_types': ['oil_change']}),
    (RepairEntry, '/api/repairs', {'repair_type': 'brakes',
                                   'repair_types': ['brakes']}),
    (TaxEntry, '/api/taxes', {'tax_type': 'road_tax'}),
])
def test_sibling_list_endpoints_do_not_grow_with_the_page(
        app, client, auth_headers, statement_counter, model, endpoint, extra):
    with app.app_context():
        user = User(username=f'l{model.__name__}', email=f'{model.__name__}@example.com',
                    is_active=True, currency='GBP')
        user.set_password('StrongPass123!')
        db.session.add(user)
        db.session.commit()
        vehicle = Vehicle(user_id=user.id, name='Golf')
        db.session.add(vehicle)
        db.session.commit()
        user_id, vehicle_id = user.id, vehicle.id

        for index in range(ENTRIES_PER_PAGE):
            entry = model(user_id=user_id, vehicle_id=vehicle_id,
                          date=date(2026, 1, 1) + timedelta(days=index),
                          amount=50, currency='GBP', title='Entry', **extra)
            db.session.add(entry)
            db.session.flush()
            db.session.add(Attachment(
                user_id=user_id, vehicle_id=vehicle_id, entry_id=entry.id,
                filename=f'doc{index}.pdf',
                filepath=f'/tmp/doc{index}.pdf', file_type='application/pdf',
                file_size=2048))
        db.session.commit()

    small, _ = _count_statements_for(
        client, statement_counter, f'{endpoint}?vehicle_id={vehicle_id}&per_page=5',
        user_id, auth_headers)
    large, _ = _count_statements_for(
        client, statement_counter,
        f'{endpoint}?vehicle_id={vehicle_id}&per_page={ENTRIES_PER_PAGE}',
        user_id, auth_headers)

    assert large == small, (
        f'{endpoint}: {large} statements for {ENTRIES_PER_PAGE} rows vs '
        f'{small} for 5 — the attachment load is still per-row')
