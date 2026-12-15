"""Audit N-12: a CSV import reports a bounded sample of the rows it rejects and refuses a file over its budget.

Before, every rejected row was kept until the answer was built, about 300 bytes for a two-byte row. The route also
took a file as large as a backup (200 MB by default) and read any number of rows.
"""
import gc
from http import HTTPStatus
from io import BytesIO
import tracemalloc

import pytest

from app import db
from app.models import FuelEntry, Vehicle
from app.services.csv_io import import_entries_csv

IMPORT_URL = '/api/backup/import/csv'
ENTRY_TYPE = 'fuel'
HEADER = 'vehicle_id,date\n'
FIRST_DATA_LINE = 2
ENTRY_DATE = '2026-01-05'
ROW_FOR_A_VEHICLE_NOBODY_OWNS = '0\n'
LONG_ROW_FOR_A_VEHICLE_NOBODY_OWNS = '0,' + 'x' * 297 + '\n'
REPORTED_ERRORS = 50
ROW_BUDGET = 10_000
ROW_BUDGET_AS_THE_REFUSAL_WRITES_IT = '10,000'
REJECTED_ROWS = 120
FEW_REJECTED_ROWS = 1_000
LONG_ROWS_UNDER_THE_REQUEST_LIMIT = 5_000
# The csv module refuses a field longer than 131,072 characters, so a file read as far as this row is refused for it.
ROW_THE_READER_CANNOT_READ = '0,' + 'x' * 140_000 + '\n'
# The text of a two-byte row costs about 10 bytes while it is parsed; a rejected row that is kept costs about 300.
BYTES_A_REJECTED_ROW_MAY_ADD = 64
EVERY_MODE = pytest.mark.parametrize('preview', [True, False], ids=['preview', 'apply'])


def csv_of(rows):
    return HEADER + ''.join(rows)


def rejected_rows(count):
    return [ROW_FOR_A_VEHICLE_NOBODY_OWNS] * count


def a_vehicle(user):
    vehicle = Vehicle(user_id=user.id, name='Focus', make='Ford', model='Focus')
    db.session.add(vehicle)
    db.session.commit()
    return vehicle.id


def post_csv(client, headers, text, preview):
    return client.post(IMPORT_URL, headers=headers, data={
        'file': (BytesIO(text.encode()), 'entries.csv'), 'type': ENTRY_TYPE, 'preview': str(preview).lower()})


def report_of(answer):
    body = answer.get_json()
    return body.get('preview', body)


def allocation_peak_of_a_preview(user, rejected):
    text = csv_of(rejected_rows(rejected))
    gc.collect()
    tracemalloc.start()
    try:
        import_entries_csv(user, ENTRY_TYPE, text, preview=True)
        return tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


@EVERY_MODE
def test_every_rejected_row_is_counted_and_the_first_fifty_are_reported(client, user, auth_headers, preview):
    answer = post_csv(client, auth_headers(user.id), csv_of(rejected_rows(REJECTED_ROWS)), preview)

    report = report_of(answer)
    assert answer.status_code == HTTPStatus.OK
    assert report['error_count'] == REJECTED_ROWS
    assert [issue['row'] for issue in report['errors']] == list(range(FIRST_DATA_LINE, FIRST_DATA_LINE + REPORTED_ERRORS))


def test_a_valid_row_after_the_reported_errors_is_still_imported(client, user, auth_headers):
    valid_row = f'{a_vehicle(user)},{ENTRY_DATE}\n'

    answer = post_csv(client, auth_headers(user.id), csv_of(rejected_rows(REJECTED_ROWS) + [valid_row]), preview=False)

    report = report_of(answer)
    assert (report['created'], report['error_count'], len(report['errors'])) == (1, REJECTED_ROWS, REPORTED_ERRORS)
    assert FuelEntry.query.count() == 1


def test_rejected_rows_beyond_the_report_are_not_kept(app, user):
    import_entries_csv(user, ENTRY_TYPE, csv_of(rejected_rows(1)), preview=True)
    few = allocation_peak_of_a_preview(user, FEW_REJECTED_ROWS)
    many = allocation_peak_of_a_preview(user, ROW_BUDGET)

    extra_bytes_a_row = (many - few) / (ROW_BUDGET - FEW_REJECTED_ROWS)
    assert extra_bytes_a_row < BYTES_A_REJECTED_ROW_MAY_ADD


def test_a_file_of_exactly_the_row_budget_is_read(client, user, auth_headers):
    answer = post_csv(client, auth_headers(user.id), csv_of(rejected_rows(ROW_BUDGET)), preview=True)

    assert answer.status_code == HTTPStatus.OK
    assert report_of(answer)['error_count'] == ROW_BUDGET


@EVERY_MODE
def test_a_file_over_the_row_budget_is_refused_and_nothing_is_imported(client, user, auth_headers, preview):
    row_that_would_import = f'{a_vehicle(user)},{ENTRY_DATE}\n'

    answer = post_csv(client, auth_headers(user.id), csv_of([row_that_would_import] + rejected_rows(ROW_BUDGET)), preview)

    assert answer.status_code == HTTPStatus.BAD_REQUEST
    assert ROW_BUDGET_AS_THE_REFUSAL_WRITES_IT in answer.get_json()['error']
    assert FuelEntry.query.count() == 0


def test_a_file_over_the_row_budget_is_not_read_past_it(client, user, auth_headers):
    rows = rejected_rows(ROW_BUDGET + 1) + [ROW_THE_READER_CANNOT_READ]

    answer = post_csv(client, auth_headers(user.id), csv_of(rows), preview=True)

    assert answer.status_code == HTTPStatus.BAD_REQUEST
    assert ROW_BUDGET_AS_THE_REFUSAL_WRITES_IT in answer.get_json()['error']


def test_a_file_under_the_request_limit_is_read(client, user, auth_headers):
    rows = [LONG_ROW_FOR_A_VEHICLE_NOBODY_OWNS] * LONG_ROWS_UNDER_THE_REQUEST_LIMIT

    answer = post_csv(client, auth_headers(user.id), csv_of(rows), preview=True)

    assert answer.status_code == HTTPStatus.OK
    assert report_of(answer)['error_count'] == LONG_ROWS_UNDER_THE_REQUEST_LIMIT


def test_a_file_over_the_request_limit_is_refused(app, client, user, auth_headers):
    rows_past_the_limit = app.config['MAX_CONTENT_LENGTH'] // len(LONG_ROW_FOR_A_VEHICLE_NOBODY_OWNS) + 1
    assert rows_past_the_limit < ROW_BUDGET

    answer = post_csv(client, auth_headers(user.id), csv_of([LONG_ROW_FOR_A_VEHICLE_NOBODY_OWNS] * rows_past_the_limit),
                      preview=True)

    assert answer.status_code == HTTPStatus.REQUEST_ENTITY_TOO_LARGE
