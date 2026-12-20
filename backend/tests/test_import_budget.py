"""Finding acf_75d61617: imports any account may run are bounded before the work each ceiling protects.

A ZIP's file list is refused from its end record before ZipFile parses it, a high-ratio member from its declared
sizes before it is decompressed, a JSON backup before parsing when it holds too many values and before any copy
or database write when it holds too many records or is nested too deeply, and a LubeLogger database scan stops
at its record and time ceilings. The costliest JSON the value budget accepts stays within a fixed cost per value.
"""
import io
import json
import struct
import tracemalloc
import zipfile
from types import SimpleNamespace

import pytest

from app import db
from app.models import User, Vehicle
from app.services import backup_schema, import_budget
from app.services.backup_schema import BackupSchemaError, export_user_data, prepare_backup
from test_lubelog_import import VEHICLE_ONE, _lubelog_zip

IMPORT_URL = '/api/backup/import'
UPLOAD_URL = '/api/backup/upload'
LUBELOG_URL = '/api/backup/import/lubelog'
ARCHIVE_URLS = pytest.mark.parametrize('url', [IMPORT_URL, UPLOAD_URL, LUBELOG_URL])
IMPORTED = 200
BAD_REQUEST = 400
FILE_BUDGET = 5
FILES_OVER_THE_BUDGET = FILE_BUDGET + 1
LISTED_FILES = 50
END_RECORD_BYTES = 22
END_RECORD_ENTRY_COUNTS_OFFSET = 8
ZEROS_THAT_COMPRESS_A_THOUSANDFOLD = 2 * 1024 * 1024
RECORD_BUDGET = 2
SOURCE_VEHICLES = RECORD_BUDGET + 1
VALUE_BUDGET = 20
NESTING_OVER_THE_BUDGET = import_budget.MAX_JSON_DEPTH + 8
NESTING_PAST_THE_PARSER = 200_000
NESTED_PLACEHOLDER = '<nested>'
SMALL_DOCUMENT_BUDGET = 64
SCALED_VALUE_BUDGET = 30_000
# Measured 2026-12-20 on Python 3.12: at most 282 bytes per counted value, for an object of distinct keys in a
# legacy vehicle (parsed once, copied three times). At MAX_JSON_VALUES (600,000) that is about 170 MB.
BYTES_PER_ACCEPTED_VALUE = 320
LUBELOG_DOCUMENT_BUDGET = 2


def archive_of(members):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
        for name, content in members.items():
            archive.writestr(name, content)
    buffer.seek(0)
    return buffer


def post_file(client, headers, url, body, filename):
    return client.post(url, headers=headers, content_type='multipart/form-data',
                       data={'file': (body, filename), 'merge_mode': 'merge'})


def error_of(answer):
    return (answer.get_json() or {}).get('error', '')


def refusal(name):
    def refuse(*_arguments, **_keywords):
        raise AssertionError(f'{name} ran before the budget refused the import')
    return refuse


def source_backup(vehicles):
    source = User(username='budget-source', email='budget-source@example.invalid')
    source.set_password('FixturePassword123!')
    db.session.add(source)
    db.session.commit()
    for index in range(vehicles):
        db.session.add(Vehicle(user_id=source.id, name=f'Car {index}'))
    db.session.commit()
    return export_user_data(source)


def vehicles_of(user):
    return Vehicle.query.filter_by(user_id=user.id).count()


def lubelog_vehicles(count):
    return [dict(VEHICLE_ONE, _id=index, LicensePlate=f'PLATE{index}') for index in range(count)]


@ARCHIVE_URLS
def test_an_archive_over_the_file_budget_is_refused_before_zipfile_parses_it(client, user, auth_headers,
                                                                             monkeypatch, url):
    archive = archive_of({f'attachments/{index}/file.txt': b'x' for index in range(FILES_OVER_THE_BUDGET)})
    monkeypatch.setattr(import_budget, 'MAX_ARCHIVE_MEMBERS', FILE_BUDGET)
    monkeypatch.setattr(zipfile, 'ZipFile', refusal('ZipFile'))

    answer = post_file(client, auth_headers(user.id), url, archive, 'backup.zip')

    assert answer.status_code == BAD_REQUEST, answer.get_json()
    assert 'more files' in error_of(answer)


def test_a_file_list_larger_than_its_count_claims_is_refused_by_its_size(app, monkeypatch):
    content = bytearray(archive_of({f'attachments/{index}/file.txt': b'x' for index in range(LISTED_FILES)}).getvalue())
    struct.pack_into('<HH', content, len(content) - END_RECORD_BYTES + END_RECORD_ENTRY_COUNTS_OFFSET, 1, 1)
    # ZipFile ignores the count and parses every entry the file list holds.
    assert len(zipfile.ZipFile(io.BytesIO(bytes(content))).infolist()) == LISTED_FILES
    file_list_bytes = zipfile._EndRecData(io.BytesIO(bytes(content)))[zipfile._ECD_SIZE]
    monkeypatch.setattr(import_budget, 'MAX_CENTRAL_DIRECTORY_BYTES', file_list_bytes - 1)
    monkeypatch.setattr(zipfile, 'ZipFile', refusal('ZipFile'))

    with pytest.raises(BackupSchemaError, match='more files'):
        import_budget.open_archive(io.BytesIO(bytes(content)))


def test_a_high_ratio_member_is_refused_before_it_is_decompressed(client, user, auth_headers, monkeypatch):
    archive = archive_of({'backup_data.json': b'{}',
                          'attachments/1/zeros.bin': bytes(ZEROS_THAT_COMPRESS_A_THOUSANDFOLD)})
    monkeypatch.setattr(zipfile.ZipFile, 'open', refusal('ZipFile.open'))

    answer = post_file(client, auth_headers(user.id), IMPORT_URL, archive, 'backup.zip')

    assert answer.status_code == BAD_REQUEST, answer.get_json()
    assert 'expands more than' in error_of(answer)


@pytest.mark.parametrize('packaging', ['json', 'zip'])
def test_a_backup_over_the_record_budget_is_refused_before_any_copy_or_write(client, user, auth_headers,
                                                                            monkeypatch, packaging):
    data = json.dumps(source_backup(SOURCE_VEHICLES)).encode()
    body, filename = io.BytesIO(data), 'backup.json'
    if packaging == 'zip':
        body, filename = archive_of({'backup_data.json': data}), 'backup.zip'
    monkeypatch.setattr(import_budget, 'MAX_IMPORT_RECORDS', RECORD_BUDGET)
    monkeypatch.setattr(backup_schema, 'deepcopy', refusal('deepcopy'))

    answer = post_file(client, auth_headers(user.id), IMPORT_URL, body, filename)

    assert answer.status_code == BAD_REQUEST, answer.get_json()
    assert 'more records' in error_of(answer)
    assert vehicles_of(user) == 0


def test_the_same_backup_within_the_record_budget_imports(client, user, auth_headers, monkeypatch):
    data = json.dumps(source_backup(SOURCE_VEHICLES)).encode()
    monkeypatch.setattr(import_budget, 'MAX_IMPORT_RECORDS', SOURCE_VEHICLES)

    answer = post_file(client, auth_headers(user.id), IMPORT_URL, io.BytesIO(data), 'backup.json')

    assert answer.status_code == IMPORTED, answer.get_json()
    assert vehicles_of(user) == SOURCE_VEHICLES


def test_json_over_the_value_budget_is_refused_before_it_is_parsed(client, user, auth_headers, monkeypatch):
    data = json.dumps(source_backup(SOURCE_VEHICLES)).encode()
    monkeypatch.setattr(import_budget, 'MAX_JSON_VALUES', VALUE_BUDGET)
    monkeypatch.setattr(import_budget, 'json', SimpleNamespace(loads=refusal('json.loads')))

    answer = post_file(client, auth_headers(user.id), IMPORT_URL, io.BytesIO(data), 'backup.json')

    assert answer.status_code == BAD_REQUEST, answer.get_json()
    assert 'more values' in error_of(answer)


def test_json_larger_than_a_document_is_refused(client, user, auth_headers, monkeypatch):
    data = json.dumps(source_backup(SOURCE_VEHICLES)).encode()
    monkeypatch.setattr(import_budget, 'MAX_JSON_DOCUMENT_BYTES', SMALL_DOCUMENT_BUDGET)

    answer = post_file(client, auth_headers(user.id), IMPORT_URL, io.BytesIO(data), 'backup.json')

    assert answer.status_code == BAD_REQUEST, answer.get_json()
    assert 'larger than an import reads' in error_of(answer)


@pytest.mark.parametrize('depth', [NESTING_OVER_THE_BUDGET, NESTING_PAST_THE_PARSER])
def test_deeply_nested_json_is_refused_before_any_copy(client, user, auth_headers, monkeypatch, depth):
    payload = source_backup(1)
    payload['vehicles'][0]['notes'] = NESTED_PLACEHOLDER
    data = json.dumps(payload).encode().replace(json.dumps(NESTED_PLACEHOLDER).encode(), b'[' * depth + b']' * depth)
    monkeypatch.setattr(backup_schema, 'deepcopy', refusal('deepcopy'))

    answer = post_file(client, auth_headers(user.id), IMPORT_URL, io.BytesIO(data), 'backup.json')

    assert answer.status_code == BAD_REQUEST, answer.get_json()
    assert 'nested too deeply' in error_of(answer)


def legacy_backup_holding(crafted, in_entry):
    vehicle = {'id': 1, 'name': 'Car', 'notes': crafted}
    if in_entry:
        vehicle = {'id': 1, 'name': 'Car', 'fuel_entries': [{'id': 1, 'notes': crafted}]}
    return json.dumps({'version': '1.0', 'vehicles': [vehicle]}).encode()


def most_accepted(shape, in_entry):
    """The document holding the most items of `shape` that the value budget still accepts."""
    fewest, most = 0, import_budget.MAX_JSON_VALUES
    while fewest < most:
        middle = (fewest + most + 1) // 2
        document = legacy_backup_holding(shape(middle), in_entry)
        if import_budget._most_values(document) <= import_budget.MAX_JSON_VALUES:
            fewest = middle
        else:
            most = middle - 1
    return legacy_backup_holding(shape(fewest), in_entry)


COSTLY_SHAPES = {
    'empty objects': lambda count: [{}] * count,
    'empty lists': lambda count: [[]] * count,
    'distinct keys': lambda count: {f'k{index}': 0 for index in range(count)},
    'short strings': lambda count: ['ab'] * count,
}


@pytest.mark.parametrize('in_entry', [False, True], ids=['in a vehicle', 'in an entry'])
@pytest.mark.parametrize('shape', COSTLY_SHAPES.values(), ids=COSTLY_SHAPES.keys())
def test_the_costliest_accepted_json_stays_within_its_memory_ceiling(app, monkeypatch, shape, in_entry):
    monkeypatch.setattr(import_budget, 'MAX_JSON_VALUES', SCALED_VALUE_BUDGET)
    raw = most_accepted(shape, in_entry)

    with app.app_context():
        tracemalloc.start()
        data = import_budget.load_json(raw, import_budget.RECORDS_PATH)
        import_budget.check_record_count(data)
        try:
            prepare_backup(data)
        except BackupSchemaError:
            pass
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()

    print(f'peak {peak:,} bytes, {peak / SCALED_VALUE_BUDGET:.0f} per counted value')
    assert peak <= SCALED_VALUE_BUDGET * BYTES_PER_ACCEPTED_VALUE


def test_a_lubelog_database_over_its_size_is_refused(client, user, auth_headers, monkeypatch):
    monkeypatch.setattr(import_budget, 'MAX_LUBELOG_DATABASE_BYTES', SMALL_DOCUMENT_BUDGET)

    answer = post_file(client, auth_headers(user.id), LUBELOG_URL, _lubelog_zip([VEHICLE_ONE]), 'lube.zip')

    assert answer.status_code == BAD_REQUEST, answer.get_json()
    assert 'larger than an import reads' in error_of(answer)


def test_a_lubelog_scan_stops_at_its_record_ceiling(client, user, auth_headers, monkeypatch):
    archive = _lubelog_zip(lubelog_vehicles(LUBELOG_DOCUMENT_BUDGET + 1))
    monkeypatch.setattr(import_budget, 'MAX_LUBELOG_DOCUMENTS', LUBELOG_DOCUMENT_BUDGET)

    answer = post_file(client, auth_headers(user.id), LUBELOG_URL, archive, 'lube.zip')

    assert answer.status_code == BAD_REQUEST, answer.get_json()
    assert 'more records' in error_of(answer)
    assert vehicles_of(user) == 0


def test_a_lubelog_scan_stops_at_its_deadline(client, user, auth_headers, monkeypatch):
    monkeypatch.setattr(import_budget, 'LUBELOG_SCAN_SECONDS', -1)

    answer = post_file(client, auth_headers(user.id), LUBELOG_URL, _lubelog_zip([VEHICLE_ONE]), 'lube.zip')

    assert answer.status_code == BAD_REQUEST, answer.get_json()
    assert 'could not be read within' in error_of(answer)


def test_a_lubelog_backup_over_the_record_budget_is_refused_before_any_write(client, user, auth_headers, monkeypatch):
    archive = _lubelog_zip(lubelog_vehicles(RECORD_BUDGET + 1))
    monkeypatch.setattr(import_budget, 'MAX_IMPORT_RECORDS', RECORD_BUDGET)

    answer = post_file(client, auth_headers(user.id), LUBELOG_URL, archive, 'lube.zip')

    assert answer.status_code == BAD_REQUEST, answer.get_json()
    assert 'more records' in error_of(answer)
    assert vehicles_of(user) == 0
