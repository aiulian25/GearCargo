"""FIX-232: a backup that travelled to another account and back leaves the next backup restorable.

A copy of this account's own record came back under the other account's numbering, was imported as
a second record, and that record was linked to the first one's number. The next export then claimed
one number for two rows, and no account could import it.
"""
import json
from copy import deepcopy
from datetime import date
from decimal import Decimal
from io import BytesIO

import pytest

from app import db
from app.models import ImportBatch, ImportIdentity, ServiceEntry, Vehicle
from app.services.backup_schema import (
    COMPETING_SOURCE_LINKS, ENTRY_COLLECTIONS, BackupSchemaError, export_user_data, prepare_backup,
)
from app.services.import_identity import ImportConflict, ImportPlan, digest, native_namespace
from tests.test_import_identity import apply, other_user, vehicle

PRICE = Decimal('45')


def service(user, car, title='Service'):
    entry = ServiceEntry(user_id=user.id, vehicle_id=car.id, date=date(2026, 1, 1), amount=PRICE, title=title)
    db.session.add(entry)
    db.session.commit()
    return entry


def preview(user, payload):
    return ImportPlan(user, prepare_backup(payload)).preview


def counts(user):
    return (Vehicle.query.filter_by(user_id=user.id).count(), ServiceEntry.query.filter_by(user_id=user.id).count())


def there_and_back(user, change_in_between=None):
    """This account's export, imported by another account, optionally changed there, and exported again."""
    visited = other_user('visited')
    apply(visited, export_user_data(user))
    if change_in_between:
        change_in_between(visited)
        db.session.commit()
    return export_user_data(visited)


def restores_elsewhere(user):
    destination = other_user('fresh')
    apply(destination, export_user_data(user))
    return counts(destination)


def test_an_unchanged_copy_coming_back_is_this_accounts_own_record(app, user):
    service(user, vehicle(user))
    returned = there_and_back(user)

    review = preview(user, returned)
    apply(user, returned)

    assert (review['new_records'], review['exact_repeats'], review['conflicts']) == (0, 2, 0)
    assert counts(user) == (1, 1)
    assert restores_elsewhere(user) == (1, 1)


def test_a_copy_changed_elsewhere_asks_for_a_decision_and_never_becomes_a_second_record(app, user):
    service(user, vehicle(user))
    returned = there_and_back(user, lambda visited: setattr(
        ServiceEntry.query.filter_by(user_id=visited.id).one(), 'title', 'Service, corrected elsewhere'))

    review = preview(user, returned)
    with pytest.raises(ImportConflict):
        apply(user, returned)
    db.session.rollback()
    apply(user, returned, conflict_policy='keep_existing')

    assert (review['new_records'], review['conflicts']) == (0, 1)
    assert counts(user) == (1, 1)
    assert ServiceEntry.query.filter_by(user_id=user.id).one().title == 'Service'
    assert restores_elsewhere(user) == (1, 1)


def test_a_copy_of_a_record_deleted_here_comes_back_as_a_new_record(app, user):
    car = vehicle(user)
    entry = service(user, car)
    returned = there_and_back(user)
    db.session.delete(entry)
    db.session.commit()

    review = preview(user, returned)
    apply(user, returned)

    assert (review['new_records'], review['exact_repeats']) == (1, 1)
    assert counts(user) == (1, 1)
    assert restores_elsewhere(user) == (1, 1)


def test_the_trip_repeated_in_both_directions_adds_nothing(app, user):
    service(user, vehicle(user))
    visited = other_user('visited')
    apply(visited, export_user_data(user))
    apply(user, export_user_data(visited))

    back_again = preview(visited, export_user_data(user))
    apply(visited, export_user_data(user))
    once_more = preview(user, export_user_data(visited))

    assert (back_again['new_records'], once_more['new_records']) == (0, 0)
    assert counts(user) == counts(visited) == (1, 1)
    assert restores_elsewhere(user) == (1, 1)


def test_two_purchases_of_the_same_price_stay_two_through_the_trip(app, user):
    car = vehicle(user)
    service(user, car)
    service(user, car)
    returned = there_and_back(user)

    apply(user, returned)

    assert counts(user) == (1, 2)
    assert restores_elsewhere(user) == (1, 2)


def test_a_link_written_by_the_earlier_fault_is_left_out_and_reported(app, user):
    """The state an account is in after the fault: a second car linked to the first car's number."""
    first = vehicle(user)
    service(user, first)
    returned = there_and_back(user)
    second = vehicle(user)
    assert ImportIdentity.query.filter_by(user_id=user.id).count() == 0
    batch = ImportBatch.query.first()  # any batch will do to hang the hand-made link on
    db.session.add(ImportIdentity(
        user_id=user.id, namespace=native_namespace(user), entity_kind='vehicles', source_id=str(first.id),
        target_id=second.id, target_created_at=second.created_at.isoformat(), source_hash='0' * 64,
        source_payload={}, original_payload={}, first_batch_id=batch.id, last_batch_id=batch.id))
    db.session.commit()

    exported = export_user_data(user)

    assert [item['code'] for item in exported['warnings']] == [COMPETING_SOURCE_LINKS]
    assert exported['source_metadata'] == []
    assert ImportIdentity.query.filter_by(user_id=user.id).count() == 1
    assert restores_elsewhere(user) == (2, 1)


def test_rows_that_claim_one_identity_are_refused_as_a_backup_error(app, user, client, auth_headers):
    service(user, vehicle(user))
    payload = export_user_data(user)
    original = payload['vehicles'][0]
    twin = {**original, 'id': original['id'] + 100, **{kind: [] for kind in ENTRY_COLLECTIONS}}
    payload['vehicles'].append(twin)
    payload['source_metadata'] = [dict(
        kind='vehicles', target_id=twin['id'], namespace=payload['source_namespace'], source_id=str(original['id']),
        source_hash=digest({}),
        source_payload={}, original_payload={}, first_batch='a' * 64, last_batch='a' * 64)]

    fresh = other_user('fresh')
    with pytest.raises(BackupSchemaError, match='Duplicate source identity'):
        ImportPlan(fresh, prepare_backup(deepcopy(payload)))

    uploaded = client.post('/api/backup/import', headers=auth_headers(fresh.id), data={
        'file': (BytesIO(json.dumps(payload).encode()), 'backup.json')})

    assert uploaded.status_code == 400, uploaded.json
    assert counts(fresh) == (0, 0)
