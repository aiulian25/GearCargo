"""FIX-122: a CSV whose amount cannot be read one way is refused, in the preview and on apply.

A repeated column kept its last cell and a row with too many cells kept its first, so
"29.95,5.50" under "amount,amount" was imported as 5.50 and an unquoted "29,95" as 29.00,
with a preview that reported one new record and no error.
"""
from decimal import Decimal
from io import BytesIO

import pytest

from app import db
from app.models import Entry, Vehicle

IMPORT_URL = '/api/backup/import/csv'
NON_CHARGING_TYPES = ['fuel', 'service', 'repair', 'tax', 'parking', 'consumable']
COMMON_HEADER = 'vehicle_id,date,currency,'


@pytest.fixture()
def car(user):
    vehicle = Vehicle(user_id=user.id, name='Car')
    db.session.add(vehicle)
    db.session.commit()
    return vehicle


def post(client, headers, entry_type, header, row, **options):
    text = f'{COMMON_HEADER}{header}\n{row}\n'
    return client.post(IMPORT_URL, headers=headers, data={
        'file': (BytesIO(text.encode()), f'{entry_type}.csv'), 'type': entry_type,
        'merge_mode': 'merge', **options})


def preview_then_apply(client, headers, entry_type, header, row):
    preview = post(client, headers, entry_type, header, row, preview='true')
    token = (preview.json or {}).get('preview', {}).get('preview_token')
    applied = post(client, headers, entry_type, header, row, **({'preview_token': token} if token else {}))
    return preview, applied


@pytest.mark.parametrize('entry_type', NON_CHARGING_TYPES)
def test_a_repeated_amount_column_refuses_the_whole_file_in_both_phases(client, user, auth_headers, car, entry_type):
    preview, applied = preview_then_apply(client, auth_headers(user.id), entry_type,
                                          'amount,amount', f'{car.id},2026-01-03,GBP,29.95,5.50')

    assert (preview.status_code, applied.status_code) == (400, 400), (preview.json, applied.json)
    assert 'amount' in preview.json['error'] and preview.json['error'] == applied.json['error']
    assert Entry.query.count() == 0


@pytest.mark.parametrize('entry_type', NON_CHARGING_TYPES)
def test_a_row_with_too_many_cells_is_an_error_for_that_row_and_writes_nothing(
        client, user, auth_headers, car, entry_type):
    preview, applied = preview_then_apply(client, auth_headers(user.id), entry_type,
                                          'amount', f'{car.id},2026-01-03,GBP,29,95')

    review = preview.json['preview']
    assert (review['new_records'], review['error_count']) == (0, 1), review
    assert review['errors'][0]['row'] == 2 and 'more values than the header' in review['errors'][0]['error']
    assert applied.status_code == 200, applied.json
    assert Entry.query.count() == 0


def test_a_valid_row_is_still_imported_beside_a_row_with_too_many_cells(client, user, auth_headers, car):
    rows = f'{car.id},2026-01-03,GBP,29,95\n{car.id},2026-01-04,GBP,12.50'

    preview, applied = preview_then_apply(client, auth_headers(user.id), 'service', 'amount', rows)

    assert (preview.json['preview']['new_records'], preview.json['preview']['error_count']) == (1, 1)
    assert applied.status_code == 200, applied.json
    assert [entry.amount for entry in Entry.query.all()] == [Decimal('12.50')]


@pytest.mark.parametrize('header, row, amount', [
    ('amount,memo', '29.95,invoice', Decimal('29.95')),
    ('amount', '"29.95"', Decimal('29.95')),
    ('amount,notes', '29.95', Decimal('29.95')),
], ids=['named extra column', 'quoted amount', 'optional cell left out'])
def test_files_that_can_be_read_one_way_are_imported_as_before(client, user, auth_headers, car, header, row, amount):
    preview, applied = preview_then_apply(client, auth_headers(user.id), 'service', header,
                                          f'{car.id},2026-01-03,GBP,{row}')

    assert (preview.json['preview']['new_records'], preview.json['preview']['error_count']) == (1, 0)
    assert applied.status_code == 200, applied.json
    assert [entry.amount for entry in Entry.query.all()] == [amount]


def test_an_amount_with_a_decimal_comma_in_quotes_is_refused_as_a_value(client, user, auth_headers, car):
    preview, applied = preview_then_apply(client, auth_headers(user.id), 'service', 'amount',
                                          f'{car.id},2026-01-03,GBP,"29,95"')

    assert (preview.json['preview']['new_records'], preview.json['preview']['error_count']) == (0, 1)
    assert Entry.query.count() == 0
