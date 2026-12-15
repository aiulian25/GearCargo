"""A CSV line the csv module refuses to read stops the import with a message for the user, not a server error.

The csv module refuses a field longer than its size limit, 131,072 characters. The import route answered that
refusal with a 500 "Import failed", and recorded it as a failed import, for a preview and for an import alike.
"""
import csv
from http import HTTPStatus

from app.models import FuelEntry
from tests.test_csv_import_budget import ENTRY_DATE, EVERY_MODE, HEADER, a_vehicle, csv_of, post_csv, report_of

BLANK_LINE = '\n'


def row_for_a_vehicle_nobody_owns_with_a_field_of(characters):
    return '0,' + 'x' * characters + '\n'


def row_the_reader_refuses():
    return row_for_a_vehicle_nobody_owns_with_a_field_of(csv.field_size_limit() + 1)


def row_that_would_import(user):
    return f'{a_vehicle(user)},{ENTRY_DATE}\n'


def refusal_of(answer):
    assert answer.status_code == HTTPStatus.BAD_REQUEST
    return answer.get_json()['error']


@EVERY_MODE
def test_a_row_the_reader_refuses_stops_the_import_with_its_line(client, user, auth_headers, preview):
    text = csv_of([row_that_would_import(user), row_the_reader_refuses()])

    answer = post_csv(client, auth_headers(user.id), text, preview)

    assert 'line 3 ' in refusal_of(answer)
    assert FuelEntry.query.count() == 0


def test_the_line_named_is_the_line_of_the_file(client, user, auth_headers):
    text = csv_of([row_that_would_import(user), BLANK_LINE, BLANK_LINE, row_the_reader_refuses()])

    answer = post_csv(client, auth_headers(user.id), text, preview=True)

    assert 'line 5 ' in refusal_of(answer)


def test_a_header_the_reader_refuses_stops_the_import_with_line_one(client, user, auth_headers):
    header_the_reader_refuses = HEADER.rstrip('\n') + ',' + 'x' * (csv.field_size_limit() + 1) + '\n'
    text = header_the_reader_refuses + row_that_would_import(user)

    answer = post_csv(client, auth_headers(user.id), text, preview=True)

    assert 'line 1 ' in refusal_of(answer)


def test_a_field_of_exactly_the_reader_limit_is_read(client, user, auth_headers):
    text = csv_of([row_for_a_vehicle_nobody_owns_with_a_field_of(csv.field_size_limit())])

    answer = post_csv(client, auth_headers(user.id), text, preview=True)

    assert answer.status_code == HTTPStatus.OK
    assert report_of(answer)['error_count'] == 1
