"""Audit N-14: a vehicle keeps the photo it has until the change that replaces or removes it is saved.

The photo routes removed the old file first. A replacement whose file could not be written, or a change the
database refused, then left the vehicle naming a file that was gone, and a refused upload left its new file
behind with nothing naming it. Each test reads the answer, the vehicle's row and the photo folder together.

The old file now goes with the deletion cleanup, which refuses some files: a symbolic link out of the uploads
folder is one. A vehicle with such a photo keeps it, and the answer gives the cleanup's reason.
"""
import errno
from http import HTTPStatus
from io import BytesIO
import os
from pathlib import Path
import re
import stat

import pytest
from sqlalchemy import event, update
from sqlalchemy.exc import OperationalError
from werkzeug.datastructures import FileStorage

from app import db
from app.models import Vehicle
from app.services.deletion import cleanup_pending

PHOTO_ROUTE = '/api/vehicles/{vehicle_id}/photo'
PHOTO_FIELD = 'photo'
MULTIPART = 'multipart/form-data'
APPLICATION_ROOT = Path('photo-store') / 'app'
PHOTO_FOLDER = Path('photo-store') / 'uploads' / 'vehicles'
VEHICLE_NAME = 'Photographed car'
PNG_SIGNATURE = b'\x89PNG\r\n\x1a\n'
OLD_PHOTO = PNG_SIGNATURE + b'the photo the vehicle has'
NEW_PHOTO = PNG_SIGNATURE + b'the photo sent in its place'
PHOTO_REFERENCE = '/uploads/vehicles/{file_name}'
OLD_FILE_NAME = 'old.png'
OLD_REFERENCE = PHOTO_REFERENCE.format(file_name=OLD_FILE_NAME)
REFERENCE_TO_A_MISSING_FILE = PHOTO_REFERENCE.format(file_name='gone.png')
UPLOAD_NAME = 'car.png'
UPLOAD_TYPE = 'image/png'
PRIVATE_FILE_MODE = 0o640
BYTES_WRITTEN_BEFORE_THE_DISK_IS_FULL = 12
PHOTO_WRITE = re.compile(r'UPDATE vehicles SET .*\bphoto=', re.DOTALL)
COMMIT = 'COMMIT'
INJECTED_FAILURE = 'injected commit failure'
FILE_KEPT_ELSEWHERE = 'kept-elsewhere.png'
ERROR_FIELD = 'error'
REASON_A_FILE_KEPT_ELSEWHERE_IS_REFUSED = 'Media path leaves its storage folder. Repair it before deleting.'


@pytest.fixture(autouse=True)
def failures_answer_as_in_production(app):
    """A request that fails answers 500, as it does outside tests, instead of raising into the test."""
    app.config['PROPAGATE_EXCEPTIONS'] = False


@pytest.fixture()
def photo_folder(app, tmp_path, monkeypatch):
    """Vehicle photos live in uploads/vehicles beside the application's root: move that root into the test's folder."""
    application_root = tmp_path / APPLICATION_ROOT
    application_root.mkdir(parents=True)
    monkeypatch.setattr(app, 'root_path', str(application_root))
    return tmp_path / PHOTO_FOLDER


@pytest.fixture()
def vehicle_id(user):
    vehicle = Vehicle(user_id=user.id, name=VEHICLE_NAME)
    db.session.add(vehicle)
    db.session.commit()
    return vehicle.id


@pytest.fixture()
def full_disk(monkeypatch):
    """Saving an uploaded file writes its first bytes and then fails, as a disk that fills up makes it."""
    def save_until_the_disk_is_full(upload, destination, buffer_size=None):
        Path(destination).write_bytes(upload.stream.read(BYTES_WRITTEN_BEFORE_THE_DISK_IS_FULL))
        raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))

    monkeypatch.setattr(FileStorage, 'save', save_until_the_disk_is_full)


@pytest.fixture()
def refused_permissions(monkeypatch, photo_folder):
    """The photo folder's file system refuses to change a file's permissions."""
    change_permissions = os.chmod

    def refuse_in_the_photo_folder(path, mode, **options):
        if Path(os.path.abspath(path)).parent == photo_folder:
            raise PermissionError(errno.EPERM, os.strerror(errno.EPERM))
        change_permissions(path, mode, **options)

    monkeypatch.setattr(os, 'chmod', refuse_in_the_photo_folder)


@pytest.fixture()
def vehicle_changed_meanwhile(monkeypatch, vehicle_id):
    """While the uploaded file is saved another request changes the vehicle, so this request's change is stale."""
    save = FileStorage.save

    def save_while_the_vehicle_changes(upload, destination, buffer_size=None):
        save(upload, destination)
        with db.engine.begin() as connection:
            connection.execute(update(Vehicle.__table__).where(Vehicle.id == vehicle_id)
                               .values(revision=Vehicle.revision + 1))

    monkeypatch.setattr(FileStorage, 'save', save_while_the_vehicle_changes)


@pytest.fixture()
def database_refuses_photo_changes(user):
    """Once called, the commit of every transaction that wrote a vehicle's photo fails, as a lost connection makes it."""
    connections_that_wrote_a_photo = set()
    engine = db.engine

    def note_a_photo_write(connection, cursor, statement, parameters, context, executemany):
        if PHOTO_WRITE.match(statement):
            connections_that_wrote_a_photo.add(connection)

    def refuse(connection):
        if connection in connections_that_wrote_a_photo:
            connections_that_wrote_a_photo.discard(connection)
            raise OperationalError(COMMIT, {}, RuntimeError(INJECTED_FAILURE))

    listeners = {'before_cursor_execute': note_a_photo_write, 'commit': refuse}

    def start_refusing():
        for moment, listener in listeners.items():
            event.listen(engine, moment, listener)

    yield start_refusing
    for moment, listener in listeners.items():
        if event.contains(engine, moment, listener):
            event.remove(engine, moment, listener)
    # A refused commit never reached the database, so its connection is still inside the transaction. A test that
    # fails before its own rollback would hand that connection to the teardown and to the next test.
    db.session.rollback()


@pytest.fixture()
def photo_kept_elsewhere(vehicle_id, photo_folder, tmp_path):
    """The vehicle's photo is a symbolic link out of the uploads folder: the deletion cleanup will not remove it."""
    file_kept_elsewhere = tmp_path / FILE_KEPT_ELSEWHERE
    file_kept_elsewhere.write_bytes(OLD_PHOTO)
    photo_folder.mkdir(parents=True)
    (photo_folder / OLD_FILE_NAME).symlink_to(file_kept_elsewhere)
    name_as_photo(vehicle_id, OLD_REFERENCE)


def name_as_photo(vehicle_id, reference):
    db.session.get(Vehicle, vehicle_id).photo = reference
    db.session.commit()


def give_the_old_photo(vehicle_id, photo_folder):
    photo_folder.mkdir(parents=True)
    (photo_folder / OLD_FILE_NAME).write_bytes(OLD_PHOTO)
    name_as_photo(vehicle_id, OLD_REFERENCE)


def send_a_photo(client, headers, vehicle_id):
    return client.post(PHOTO_ROUTE.format(vehicle_id=vehicle_id), headers=headers, content_type=MULTIPART,
                       data={PHOTO_FIELD: (BytesIO(NEW_PHOTO), UPLOAD_NAME, UPLOAD_TYPE)})


def drop_the_photo(client, headers, vehicle_id):
    return client.delete(PHOTO_ROUTE.format(vehicle_id=vehicle_id), headers=headers)


def photo_named_by(vehicle_id):
    # The test shares its session with the request, and a refused change leaves it unusable until rolled back.
    db.session.rollback()
    db.session.expire_all()
    return db.session.get(Vehicle, vehicle_id).photo


def photos_once_the_deletion_cleanup_has_run(photo_folder):
    """What every file in the photo folder holds, under the reference a vehicle names that file by."""
    db.session.rollback()
    cleanup_pending()  # the scheduled job, every five minutes
    if not photo_folder.exists():
        return {}
    return {PHOTO_REFERENCE.format(file_name=path.name): path.read_bytes() for path in photo_folder.iterdir()}


def assert_the_old_photo_is_kept(answer, vehicle_id, photo_folder):
    assert answer.status_code == HTTPStatus.INTERNAL_SERVER_ERROR
    assert photo_named_by(vehicle_id) == OLD_REFERENCE
    assert photos_once_the_deletion_cleanup_has_run(photo_folder) == {OLD_REFERENCE: OLD_PHOTO}


def assert_the_new_photo_is_the_only_one(answer, vehicle_id, photo_folder):
    assert answer.status_code == HTTPStatus.OK
    assert photos_once_the_deletion_cleanup_has_run(photo_folder) == {photo_named_by(vehicle_id): NEW_PHOTO}


def assert_the_change_is_refused_with_the_reason(answer, vehicle_id, photo_folder):
    assert answer.status_code == HTTPStatus.CONFLICT
    assert answer.get_json() == {ERROR_FIELD: REASON_A_FILE_KEPT_ELSEWHERE_IS_REFUSED}
    assert photo_named_by(vehicle_id) == OLD_REFERENCE
    assert photos_once_the_deletion_cleanup_has_run(photo_folder) == {OLD_REFERENCE: OLD_PHOTO}


def test_a_new_photo_takes_the_place_of_the_old_one(client, user, auth_headers, vehicle_id, photo_folder):
    give_the_old_photo(vehicle_id, photo_folder)

    answer = send_a_photo(client, auth_headers(user.id), vehicle_id)

    assert_the_new_photo_is_the_only_one(answer, vehicle_id, photo_folder)


def test_a_stored_photo_is_closed_to_other_users_of_the_server(client, user, auth_headers, vehicle_id, photo_folder):
    answer = send_a_photo(client, auth_headers(user.id), vehicle_id)

    assert answer.status_code == HTTPStatus.OK
    stored = photo_folder / os.path.basename(photo_named_by(vehicle_id))
    assert stat.S_IMODE(stored.stat().st_mode) == PRIVATE_FILE_MODE


def test_a_replacement_that_cannot_be_written_keeps_the_old_photo(
        client, user, auth_headers, vehicle_id, photo_folder, full_disk):
    give_the_old_photo(vehicle_id, photo_folder)

    answer = send_a_photo(client, auth_headers(user.id), vehicle_id)

    assert_the_old_photo_is_kept(answer, vehicle_id, photo_folder)


def test_a_replacement_whose_permissions_cannot_be_set_keeps_the_old_photo(
        client, user, auth_headers, vehicle_id, photo_folder, refused_permissions):
    give_the_old_photo(vehicle_id, photo_folder)

    answer = send_a_photo(client, auth_headers(user.id), vehicle_id)

    assert_the_old_photo_is_kept(answer, vehicle_id, photo_folder)


def test_a_replacement_the_database_refuses_keeps_the_old_photo(
        client, user, auth_headers, vehicle_id, photo_folder, database_refuses_photo_changes):
    give_the_old_photo(vehicle_id, photo_folder)
    database_refuses_photo_changes()

    answer = send_a_photo(client, auth_headers(user.id), vehicle_id)

    assert_the_old_photo_is_kept(answer, vehicle_id, photo_folder)


def test_a_replacement_that_loses_to_another_change_keeps_the_old_photo(
        client, user, auth_headers, vehicle_id, photo_folder, vehicle_changed_meanwhile):
    give_the_old_photo(vehicle_id, photo_folder)

    answer = send_a_photo(client, auth_headers(user.id), vehicle_id)

    assert_the_old_photo_is_kept(answer, vehicle_id, photo_folder)


def test_a_first_photo_the_database_refuses_leaves_no_file(
        client, user, auth_headers, vehicle_id, photo_folder, database_refuses_photo_changes):
    database_refuses_photo_changes()

    answer = send_a_photo(client, auth_headers(user.id), vehicle_id)

    assert answer.status_code == HTTPStatus.INTERNAL_SERVER_ERROR
    assert photo_named_by(vehicle_id) is None
    assert photos_once_the_deletion_cleanup_has_run(photo_folder) == {}


def test_a_removed_photo_goes_with_the_deletion_cleanup(client, user, auth_headers, vehicle_id, photo_folder):
    give_the_old_photo(vehicle_id, photo_folder)

    answer = drop_the_photo(client, auth_headers(user.id), vehicle_id)

    assert answer.status_code == HTTPStatus.OK
    assert photo_named_by(vehicle_id) is None
    assert photos_once_the_deletion_cleanup_has_run(photo_folder) == {}


def test_a_removal_the_database_refuses_keeps_the_photo(
        client, user, auth_headers, vehicle_id, photo_folder, database_refuses_photo_changes):
    give_the_old_photo(vehicle_id, photo_folder)
    database_refuses_photo_changes()

    answer = drop_the_photo(client, auth_headers(user.id), vehicle_id)

    assert_the_old_photo_is_kept(answer, vehicle_id, photo_folder)


def test_a_vehicle_naming_a_missing_file_can_take_a_new_photo(client, user, auth_headers, vehicle_id, photo_folder):
    name_as_photo(vehicle_id, REFERENCE_TO_A_MISSING_FILE)

    answer = send_a_photo(client, auth_headers(user.id), vehicle_id)

    assert_the_new_photo_is_the_only_one(answer, vehicle_id, photo_folder)


def test_a_vehicle_naming_a_missing_file_can_drop_it(client, user, auth_headers, vehicle_id, photo_folder):
    name_as_photo(vehicle_id, REFERENCE_TO_A_MISSING_FILE)

    answer = drop_the_photo(client, auth_headers(user.id), vehicle_id)

    assert answer.status_code == HTTPStatus.OK
    assert photo_named_by(vehicle_id) is None


def test_a_photo_the_cleanup_refuses_to_remove_cannot_be_replaced(
        client, user, auth_headers, vehicle_id, photo_folder, photo_kept_elsewhere):
    answer = send_a_photo(client, auth_headers(user.id), vehicle_id)

    assert_the_change_is_refused_with_the_reason(answer, vehicle_id, photo_folder)


def test_a_photo_the_cleanup_refuses_to_remove_cannot_be_dropped(
        client, user, auth_headers, vehicle_id, photo_folder, photo_kept_elsewhere):
    answer = drop_the_photo(client, auth_headers(user.id), vehicle_id)

    assert_the_change_is_refused_with_the_reason(answer, vehicle_id, photo_folder)
