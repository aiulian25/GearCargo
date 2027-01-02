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
import tarfile

import pytest
from PIL import Image
from sqlalchemy import event, update
from sqlalchemy.exc import OperationalError
from werkzeug.datastructures import FileStorage

from app import db
from app.models import Vehicle
from app.services import image_decoder, vehicle_photos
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
    # The uploads folder exists on every install (the image creates it). Without it a deletion cannot
    # tell a file that is gone from storage that is away, and refuses (FIX-126).
    (application_root.parent / 'uploads').mkdir(exist_ok=True)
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


def send_a_photo(client, headers, vehicle_id, content=NEW_PHOTO):
    return client.post(PHOTO_ROUTE.format(vehicle_id=vehicle_id), headers=headers, content_type=MULTIPART,
                       data={PHOTO_FIELD: (BytesIO(content), UPLOAD_NAME, UPLOAD_TYPE)})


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


def real_png(size=(960, 480), orientation=1):
    output = BytesIO()
    exif = Image.Exif()
    exif[274] = orientation
    Image.new('RGB', size, 'green').save(output, 'PNG', exif=exif)
    return output.getvalue()


def backfill(app, *args):
    return app.test_cli_runner().invoke(args=['backfill-vehicle-thumbnails', *args])


def thumbnail_folder(photo_folder):
    return photo_folder.parent / vehicle_photos.THUMBNAIL_FOLDER_NAME


def file_snapshot(folder):
    return {path: path.read_bytes() for path in folder.rglob('*') if path.is_file()}


@pytest.mark.parametrize('size,orientation,expected', [
    ((960, 480), 1, {'128': (128, 64), '640': (640, 320)}),
    ((960, 480), 6, {'128': (64, 128), '640': (320, 640)}),
    ((48, 96), 1, {'128': (48, 96), '640': (48, 96)}),
])
def test_signed_variants_preserve_original_and_display_size(
        client, user, auth_headers, vehicle_id, photo_folder, size, orientation, expected):
    headers = auth_headers(user.id)
    content = real_png(size, orientation)
    upload = send_a_photo(client, headers, vehicle_id, content)
    assert upload.status_code == 200
    variants = upload.json['photo_thumbnails']
    assert set(variants) == set(expected)
    with client.get(upload.json['photo_url']) as response:
        assert response.data == content
    for edge, url in variants.items():
        public_path = url.split('?')[0]
        path = thumbnail_folder(photo_folder) / Path(public_path).name
        assert stat.S_IMODE(path.stat().st_mode) == PRIVATE_FILE_MODE
        assert client.get(public_path).status_code == 403
        assert client.get(url.replace('-' + edge + '.', '-other.')).status_code == 403
        with client.get(url) as response:
            assert response.status_code == 200
            assert response.mimetype == 'image/webp'
            assert response.cache_control.private
            with Image.open(BytesIO(response.data)) as image:
                assert image.format == 'WEBP'
                assert image.size == expected[edge]
                assert not image.getexif()
    detail = client.get(f'/api/vehicles/{vehicle_id}', headers=headers).json
    garage = client.get('/api/vehicles', headers=headers).json['vehicles']
    for vehicle in [detail, garage[0]]:
        assert vehicle['photo'] == vehicle['photo_url']
        assert {k: v.split('?')[0] for k, v in vehicle['photo_thumbnails'].items()} == {
            k: v.split('?')[0] for k, v in variants.items()}


@pytest.mark.parametrize('failure', ['decoder', 'publish'])
def test_thumbnail_failure_keeps_original_and_backfill_retries(
        app, client, user, auth_headers, vehicle_id, photo_folder, monkeypatch, failure):
    original = real_png()
    publish = os.replace

    def failed_decoder(source, stage):
        (Path(stage) / '128.webp').write_bytes(b'incomplete output')
        raise image_decoder.ImageDecodeError('decode failed')

    def failed_publish(source, destination):
        if Path(source).name == '640.webp':
            raise OSError(errno.ENOSPC, 'disk full')
        publish(source, destination)

    with monkeypatch.context() as patch:
        if failure == 'decoder':
            patch.setattr(image_decoder, 'vehicle_thumbnails', failed_decoder)
        else:
            patch.setattr(os, 'replace', failed_publish)
        answer = send_a_photo(client, auth_headers(user.id), vehicle_id, original)
    assert answer.status_code == 200
    assert answer.json['photo_thumbnails'] == {}
    assert list(thumbnail_folder(photo_folder).iterdir()) == []
    with client.get(answer.json['photo_url']) as response:
        assert response.data == original
    assert backfill(app).exit_code == 0
    assert len(file_snapshot(thumbnail_folder(photo_folder))) == 2


def test_missing_size_is_omitted_until_repaired_without_rewriting_other_size(
        app, client, user, auth_headers, vehicle_id, photo_folder, monkeypatch):
    headers = auth_headers(user.id)
    upload = send_a_photo(client, headers, vehicle_id, real_png())
    folder = thumbnail_folder(photo_folder)
    small = next(folder.glob('*-128.webp'))
    large = next(folder.glob('*-640.webp'))
    stat_before = small.stat()
    large.unlink()
    with monkeypatch.context() as patch:
        patch.setattr(image_decoder, 'vehicle_thumbnails', lambda *_: pytest.fail('decoder called on read'))
        assert client.get(upload.json['photo_thumbnails']['640']).status_code == 404
        car = client.get('/api/vehicles', headers=headers).json['vehicles'][0]
        assert set(car['photo_thumbnails']) == {'128'}
        assert car['photo_url']
    assert 'Created 1 thumbnails' in backfill(app).output
    assert large.exists()
    assert (small.stat().st_ino, small.stat().st_mtime_ns) == (stat_before.st_ino, stat_before.st_mtime_ns)
    monkeypatch.setattr(image_decoder, 'vehicle_thumbnails', lambda *_: pytest.fail('repeat decoded again'))
    assert 'Created 0 thumbnails' in backfill(app).output


def test_backfill_is_bounded_resumable_and_includes_archived_photos(app, user, vehicle_id, photo_folder):
    assert 'Scanned 0' in backfill(app).output
    photo_folder.mkdir(parents=True)
    name_as_photo(vehicle_id, REFERENCE_TO_A_MISSING_FILE)
    archived = Vehicle(user_id=user.id, name='Archived', photo=OLD_REFERENCE, archived=True)
    db.session.add(archived)
    db.session.commit()
    (photo_folder / OLD_FILE_NAME).write_bytes(real_png())
    assert backfill(app, '--limit', '101').exit_code == 2
    failed = backfill(app, '--limit', '1')
    assert failed.exit_code == 1
    assert f'Continue with --after {vehicle_id}' in failed.output
    assert not thumbnail_folder(photo_folder).exists()
    result = backfill(app, '--limit', '1', '--after', str(vehicle_id))
    assert result.exit_code == 0 and 'Continue' not in result.output
    assert set(archived.to_dict()['photo_thumbnails']) == {'128', '640'}
    (photo_folder / 'gone.png').write_bytes(real_png())
    assert backfill(app, '--limit', '1').exit_code == 0
    assert len(file_snapshot(thumbnail_folder(photo_folder))) == 4


def test_backfill_does_not_republish_a_photo_removed_during_decode(
        app, vehicle_id, photo_folder, monkeypatch):
    photo_folder.mkdir(parents=True)
    (photo_folder / OLD_FILE_NAME).write_bytes(real_png())
    name_as_photo(vehicle_id, OLD_REFERENCE)
    decode = image_decoder.vehicle_thumbnails

    def remove_mid_decode(*args):
        decode(*args)
        vehicle_photos.remove(db.session.get(Vehicle, vehicle_id))

    monkeypatch.setattr(image_decoder, 'vehicle_thumbnails', remove_mid_decode)
    assert backfill(app).exit_code == 0
    assert photo_named_by(vehicle_id) is None
    assert photos_once_the_deletion_cleanup_has_run(photo_folder) == {}
    assert list(thumbnail_folder(photo_folder).iterdir()) == []


def test_refused_replacement_preserves_only_committed_files(
        client, user, auth_headers, vehicle_id, photo_folder, database_refuses_photo_changes):
    headers = auth_headers(user.id)
    assert send_a_photo(client, headers, vehicle_id, real_png()).status_code == 200
    old = photo_named_by(vehicle_id)
    before = file_snapshot(photo_folder.parent)
    assert len(before) == 3
    database_refuses_photo_changes()
    assert send_a_photo(client, headers, vehicle_id, real_png((128, 256))).status_code == 500
    assert photo_named_by(vehicle_id) == old
    db.session.rollback()
    cleanup_pending()
    assert file_snapshot(photo_folder.parent) == before


def test_committed_replacement_and_removal_queue_both_sizes(
        client, user, auth_headers, vehicle_id, photo_folder):
    headers = auth_headers(user.id)
    assert send_a_photo(client, headers, vehicle_id, real_png()).status_code == 200
    old = file_snapshot(photo_folder.parent)
    assert len(old) == 3
    assert send_a_photo(client, headers, vehicle_id, real_png((128, 256))).status_code == 200
    both = file_snapshot(photo_folder.parent)
    assert len(both) == 6 and old.items() <= both.items()
    photos_once_the_deletion_cleanup_has_run(photo_folder)
    assert file_snapshot(photo_folder.parent) == {p: data for p, data in both.items() if p not in old}
    assert drop_the_photo(client, headers, vehicle_id).status_code == 200
    assert len(file_snapshot(photo_folder.parent)) == 3
    photos_once_the_deletion_cleanup_has_run(photo_folder)
    assert file_snapshot(photo_folder.parent) == {}


def test_system_media_archive_skips_generated_and_staged_thumbnails(
        client, user, auth_headers, vehicle_id, photo_folder):
    from app.routes.backup import _add_directory_to_tar

    assert send_a_photo(client, auth_headers(user.id), vehicle_id, real_png()).status_code == 200
    original = Path(photo_named_by(vehicle_id)).name
    stage = thumbnail_folder(photo_folder) / 'staging'
    stage.mkdir()
    (stage / '640.webp').write_bytes(b'incomplete')
    stream = BytesIO()
    with tarfile.open(fileobj=stream, mode='w') as output:
        checksums = _add_directory_to_tar(output, str(photo_folder.parent), 'media/uploads')
    assert set(checksums) == {f'media/uploads/vehicles/{original}'}
    stream.seek(0)
    with tarfile.open(fileobj=stream) as archive:
        assert not any('vehicle-thumbnails' in item for item in archive.getnames())
        assert archive.extractfile(f'media/uploads/vehicles/{original}').read() == real_png()


def test_lost_commit_reply_does_not_unlink_the_committed_replacement(
        client, user, auth_headers, vehicle_id, photo_folder, monkeypatch):
    headers = auth_headers(user.id)
    assert send_a_photo(client, headers, vehicle_id, real_png()).status_code == 200
    old = file_snapshot(photo_folder.parent)
    commit = db.session.commit

    def disconnect_after_commit():
        commit()
        raise OperationalError('COMMIT', {}, RuntimeError('lost response'))

    replacement = real_png((128, 256))
    with monkeypatch.context() as patch:
        patch.setattr(db.session, 'commit', disconnect_after_commit)
        vehicle = db.session.get(Vehicle, vehicle_id)
        with pytest.raises(OperationalError):
            vehicle_photos.replace(vehicle, FileStorage(stream=BytesIO(replacement)), 'png')
    reference = photo_named_by(vehicle_id)
    assert photos_once_the_deletion_cleanup_has_run(photo_folder) == {reference: replacement}
    current = file_snapshot(photo_folder.parent)
    assert len(current) == 3 and old.keys().isdisjoint(current)
    assert set(vehicle_photos.signed_thumbnails(reference)) == {'128', '640'}


def test_inaccessible_and_empty_previews_never_break_garage_reads(
        app, client, user, auth_headers, vehicle_id, photo_folder, monkeypatch):
    headers = auth_headers(user.id)
    assert send_a_photo(client, headers, vehicle_id, real_png()).status_code == 200
    folder = thumbnail_folder(photo_folder)
    large = next(folder.glob('*-640.webp'))
    large.write_bytes(b'')
    lstat = os.lstat

    def unavailable(path, *args, **kwargs):
        if str(path).endswith('-128.webp'):
            raise PermissionError
        return lstat(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(os, 'lstat', unavailable)
        response = client.get('/api/vehicles', headers=headers)
    assert response.status_code == 200
    car, = response.json['vehicles']
    assert car['photo_thumbnails'] == {} and car['photo_url']
    assert backfill(app).exit_code == 0
    with Image.open(large) as image:
        assert image.size == (640, 320)
