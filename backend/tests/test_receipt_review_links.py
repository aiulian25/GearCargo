"""F01-C. Document review needs a typed destination, independent of file labels."""
from datetime import date

from sqlalchemy import event, update

from app import db
from app.models import (
    Attachment, ConsumableEntry, Entry, FuelEntry, InsurancePolicy, ParkingEntry,
    RepairEntry, ServiceEntry, TaxEntry, User, Vehicle,
)


def add(row):
    db.session.add(row)
    db.session.flush()
    return row.id


def receipt(owner, car, entry=None):
    # No file exists. Only the document metadata and relationship are needed.
    return add(Attachment(user_id=owner, vehicle_id=car, entry_id=entry, category='receipt',
                          filename='receipt.pdf', file_type='application/pdf', filepath='unused',
                          ocr_text='Synthetic merchant', ocr_processed=True, ocr_state='done'))


def policy(owner, car, document=None, policy_id=None):
    return add(InsurancePolicy(id=policy_id, user_id=owner, vehicle_id=car, provider='Example',
                               premium=20, start_date=date(2026, 1, 1), end_date=date(2027, 1, 1),
                               document_attachment_id=document))


def test_document_page_and_single_read_resolve_actual_parent_without_writes(client, user, auth_headers):
    owner = user.id
    car = add(Vehicle(user_id=owner, name='Car'))
    expected = {receipt(owner, car): None}
    for kind, model in [('fuel', FuelEntry), ('service', ServiceEntry), ('repair', RepairEntry),
                        ('tax', TaxEntry), ('parking', ParkingEntry), ('consumable', ConsumableEntry)]:
        entry = add(model(user_id=owner, vehicle_id=car, amount=20))
        expected[receipt(owner, car, entry)] = {'kind': kind, 'id': entry}
    # Insurance has a separate ID space, and labels can be edited after upload.
    document = receipt(owner, car)
    policy(owner, car, document, policy_id=entry)
    expected[document] = {'kind': 'insurance', 'id': entry}
    another = add(Vehicle(user_id=owner, name='Other'))
    receipt(owner, another)
    db.session.commit()
    headers = auth_headers(owner)

    statements = []

    def capture(conn, cursor, statement, parameters, context, executemany):
        sql = statement.lower()
        if any(table in sql for table in ('attachments', 'insurance_policies', 'entries')):
            statements.append(sql)

    event.listen(db.engine, 'before_cursor_execute', capture)
    try:
        for size in [1, 100]:
            db.session.remove()
            statements.clear()
            response = client.get(f'/api/attachments?vehicle_id={car}&per_page={size}&q=merchant', headers=headers)
            assert response.status_code == 200
            assert response.json['total'] == len(expected)
            rows = response.json['attachments']
            assert len(rows) == min(len(expected), size)
            # Page, count and one projection of relationships, regardless of page size.
            assert len(statements) <= 3
            assert all(sql.startswith('select') for sql in statements)
            links = [sql for sql in statements if 'insurance_policies' in sql]
            assert len(links) == 1
            assert 'ocr_text' not in links[0] and 'filepath' not in links[0]
            for row in rows:
                assert row['expense_link'] == expected[row['id']]
                assert row['ocr_snippet'] == 'Synthetic merchant'
                assert 'ocr_text' not in row
        assert {row['id'] for row in rows} == set(expected)
    finally:
        event.remove(db.engine, 'before_cursor_execute', capture)

    for attachment_id, link in expected.items():
        item = client.get(f'/api/attachments/{attachment_id}', headers=headers).json
        assert item['expense_link'] == link
        assert 'ocr_text' not in item
    assert Entry.query.count() == 6
    assert InsurancePolicy.query.count() == 1
    assert not any('expense_link' in row for row in client.get('/api/attachments', headers=headers).json['attachments'])


def test_inconsistent_or_ambiguous_links_never_look_unlinked(client, user, auth_headers):
    owner = user.id
    other = add(User(username='second', email='second@example.invalid', password_hash='unused'))
    car = add(Vehicle(user_id=owner, name='Car'))
    second = add(Vehicle(user_id=owner, name='Other'))
    foreign = add(Vehicle(user_id=other, name='Foreign'))
    entry = add(FuelEntry(user_id=owner, vehicle_id=car))
    unsupported = add(Entry(user_id=owner, vehicle_id=car))
    wrong_car = add(FuelEntry(user_id=owner, vehicle_id=second))
    wrong_owner = add(FuelEntry(user_id=other, vehicle_id=foreign))
    ids = [receipt(owner, car) for _ in range(6)]
    receipt(owner, car, unsupported)
    valid = receipt(owner, car, entry)
    foreign_doc = receipt(other, foreign)
    policy_ids = [policy(owner, car), policy(other, foreign), policy(owner, second),
                  policy(owner, car), policy(owner, car)]
    db.session.commit()

    # Maintenance SQL represents historic inconsistencies predating GC-017.
    with db.engine.begin() as connection:
        for aid, target in zip(ids, [wrong_car, wrong_owner, entry]):
            connection.execute(update(Attachment.__table__).where(Attachment.id == aid).values(entry_id=target))
        for pid, aid in zip(policy_ids, [ids[2], ids[3], ids[4], ids[5], ids[5]]):
            connection.execute(update(InsurancePolicy.__table__).where(InsurancePolicy.id == pid)
                               .values(document_attachment_id=aid))
    db.session.remove()
    headers = auth_headers(owner)
    response = client.get(f'/api/attachments?vehicle_id={car}', headers=headers)
    assert response.status_code == 200
    rows = response.json['attachments']
    assert len(rows) == 8
    for row in rows:
        expected = {'kind': 'fuel', 'id': entry} if row['id'] == valid else {'kind': 'unavailable'}
        assert row['expense_link'] == expected
        assert client.get(f"/api/attachments/{row['id']}", headers=headers).json['expense_link'] == expected
    assert client.get(f'/api/attachments/{foreign_doc}', headers=headers).status_code == 404
    assert client.get(f'/api/attachments?vehicle_id={foreign}', headers=headers).json['attachments'] == []


def test_archived_history_and_standalone_document_remain_readable(client, user, auth_headers):
    owner = user.id
    car = add(Vehicle(user_id=owner, name='Old car', archived=True))
    entry = add(ServiceEntry(user_id=owner, vehicle_id=car))
    linked = receipt(owner, car, entry)
    unassigned = receipt(owner, None)
    db.session.commit()
    headers = auth_headers(owner)
    page = client.get(f'/api/attachments?vehicle_id={car}', headers=headers).json
    assert [a['id'] for a in page['attachments']] == [linked]
    assert page['attachments'][0]['expense_link'] == {'kind': 'service', 'id': entry}
    assert client.get(f'/api/attachments/{unassigned}', headers=headers).json['expense_link'] is None
    empty = client.get(f'/api/attachments?vehicle_id={car}&page=2', headers=headers).json
    assert empty['total'] == 1 and empty['attachments'] == []
