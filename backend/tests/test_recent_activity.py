"""The details preview is a projection of ten timeline entries, without policies."""
from datetime import date

import pytest
from sqlalchemy import event

from app import db
from app.models import (Attachment, ConsumableEntry, Entry, FuelEntry, InsurancePolicy,
                        ParkingEntry, RepairEntry, ServiceEntry, TaxEntry, User, Vehicle)


@pytest.fixture
def garage(app):
    with app.app_context():
        owner, other = [
            User(username=name, email=f'{name}@example.invalid', is_active=True,
                 password_hash='unused', currency='GBP')
            for name in ('owner', 'other')
        ]
        db.session.add_all([owner, other])
        db.session.flush()
        car = Vehicle(user_id=owner.id, name='Current')
        archived = Vehicle(user_id=owner.id, name='Archived', archived=True)
        db.session.add_all([car, archived])
        db.session.flush()
        ids = owner.id, other.id, car.id, archived.id
        db.session.commit()
        return ids


@pytest.fixture
def selects(app):
    queries = []

    def capture(conn, cursor, statement, parameters, context, executemany):
        sql = ' '.join(statement.lower().split())
        if sql.startswith('select '):
            queries.append(sql)

    with app.app_context():
        engine = db.engine
    event.listen(engine, 'before_cursor_execute', capture)
    try:
        yield queries
    finally:
        event.remove(engine, 'before_cursor_execute', capture)


def _assert_preview_query(selects):
    # Ignore authentication queries, but count every SELECT after ownership.
    vehicle_check = next(i for i, sql in enumerate(selects) if ' from vehicles ' in sql)
    assert len(selects) == vehicle_check + 2
    query = selects[-1]
    assert ' from entries ' in query and ' limit ' in query
    assert not any(term in query for term in (' join ', 'notes', 'count(', 'attachments', 'insurance_policies'))


def test_preview_matches_timeline_with_one_base_entry_select(app, client, auth_headers, garage, selects):
    owner, _, car, _ = garage
    with app.app_context():
        # Deliberately put an older record last and tie dates across the cutoff.
        kinds = [Entry] * 4 + [FuelEntry, ServiceEntry, RepairEntry, ParkingEntry,
                               TaxEntry, ConsumableEntry, Entry, Entry]
        rows = [
            kind(user_id=owner, vehicle_id=car, date=date(2026, 1, 1 if i == 11 else 2),
                 title=f'Title {i}' if i != 9 else None,
                 description={7: '  ', 8: '', 10: 'Résumé'}.get(i), notes='Private note',
                 amount=0 if i == 8 else 12.34, currency=('EUR', 'USD', 'GBP')[i % 3])
            for i, kind in enumerate(kinds)
        ]
        db.session.add_all(rows)
        db.session.flush()
        expected_ids = [row.id for row in rows[10:0:-1]]
        db.session.add(Attachment(user_id=owner, vehicle_id=car, entry_id=rows[4].id,
                                  filename='receipt.jpg', filepath='receipt.jpg'))
        db.session.add(InsurancePolicy(user_id=owner, vehicle_id=car, provider='Policy',
                                       premium=99, currency='USD', start_date=date(2026, 2, 1),
                                       end_date=date(2027, 2, 1)))
        db.session.commit()

    headers = auth_headers(owner)
    base = f'/api/vehicles/{car}'
    previous = client.get(f'{base}/timeline?page=1&type=all&per_page=10', headers=headers)
    assert previous.status_code == 200
    assert len(previous.json['insurance']) == 1
    fields = ('id', 'date', 'type', 'description', 'cost', 'currency')
    expected = [{key: row[key] for key in fields} for row in previous.json['entries']]
    assert [row['id'] for row in expected] == expected_ids
    assert [row['description'] for row in expected[:4]] == ['Résumé', '', 'Title 8', '  ']
    assert expected[2]['cost'] == 0

    selects.clear()
    result = client.get(f'{base}/recent-activity', headers=headers)
    assert result.status_code == 200
    assert result.json == {'entries': expected}
    _assert_preview_query(selects)


def test_preview_scopes_both_vehicle_and_owner(app, client, auth_headers, garage, selects):
    owner, other, car, archived = garage
    with app.app_context():
        db.session.add(Entry(vehicle_id=archived, user_id=owner, title='Archived expense', amount=10))
        # A mismatched legacy row must never appear in the owner's preview.
        db.session.add(Entry(vehicle_id=car, user_id=other, title='Unrelated', amount=15))
        db.session.commit()

    def read(vehicle_id, headers):
        return client.get(f'/api/vehicles/{vehicle_id}/recent-activity', headers=headers)

    headers = auth_headers(owner)
    selects.clear()
    empty = read(car, headers)
    assert empty.status_code == 200
    assert empty.json == {'entries': []}
    _assert_preview_query(selects)
    result = read(archived, headers)
    assert result.status_code == 200
    assert [row['description'] for row in result.json['entries']] == ['Archived expense']
    assert read(archived, {}).status_code == 401
    assert read(archived, auth_headers(other)).status_code == 404
    assert read(999999, headers).status_code == 404
