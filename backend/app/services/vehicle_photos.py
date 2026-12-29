"""Audit N-14: a vehicle keeps the photo it has until the change that replaces or removes it is saved.

The photo routes removed the old file before they saved the change. A replacement whose file could not be
written, or a change the database refused, left the vehicle naming a file that was gone. Here the new file is
written first, the change is committed together with a deletion task for the old file, and the deletion cleanup
removes that file afterwards: docs/DELETION_RECOVERY.md.
"""
from contextlib import contextmanager, nullcontext
import fcntl
import hashlib
import os
from pathlib import Path
import stat
from tempfile import TemporaryDirectory
import uuid

import click
from flask import current_app
from flask.cli import with_appcontext
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

from app import db
from app.models import Vehicle
from app.services import image_decoder
from app.services.decoder_slots import DecoderBusy
from app.services.deletion import DeletionConflict, queue_vehicle_photo, safe_path
from app.services.restore_transaction import RestoreBusy, activity_guard
from app.utils import sign_upload_url

UPLOADS_STORAGE = 'uploads'
PHOTO_FOLDER_NAME = 'vehicles'
THUMBNAIL_FOLDER_NAME = 'vehicle-thumbnails'
PHOTO_REFERENCE = '/uploads/vehicles/{file_name}'
PHOTO_FILE_NAME = '{vehicle_id}_{unique_part}.{extension}'
PHOTO_FOLDER_MODE = 0o750
PHOTO_FILE_MODE = 0o640


def thumbnail_references(photo):
    """Key derived files by the immutable upload name, including after a restore."""
    if not photo:
        return {}
    relative = photo.removeprefix('/uploads/')
    name = os.path.basename(relative)
    if not name or name in ('.', '..') or relative != f'{PHOTO_FOLDER_NAME}/{name}':
        return {}
    key = hashlib.sha256(name.encode()).hexdigest()
    return {edge: f'/uploads/{THUMBNAIL_FOLDER_NAME}/{key}-{edge}.webp' for edge in (128, 640)}


def _ready(path):
    """A single lookup rejects links and empty output without opening a decoder."""
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return False
    return stat.S_ISREG(info.st_mode) and info.st_size > 0


def signed_thumbnails(photo):
    """Reads only advertise available files. Never start a decoder on a garage read."""
    refs = thumbnail_references(photo)
    if not refs:
        return {}
    from app.routes.backup import get_uploads_folder

    root = get_uploads_folder()
    folder = os.path.join(root, THUMBNAIL_FOLDER_NAME)
    if os.path.islink(root) or os.path.islink(folder):
        return {}
    result = {}
    for edge, ref in refs.items():
        # If preview storage is unavailable the garage still loads.
        try:
            if _ready(os.path.join(folder, os.path.basename(ref))):
                result[str(edge)] = sign_upload_url(ref)
        except OSError:
            continue
    return result


@contextmanager
def _publication_lock(source):
    """Order backfill publication against queuing this original for removal."""
    if not source.is_file():
        yield False
        return
    try:
        stream = source.open('rb')
    except FileNotFoundError:
        # A missing original can still be replaced or removed.
        yield False
        return
    with stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        yield True


def _generate(photo, *, existing_id=None):
    """Stage both sizes privately, publishing only missing files on the same filesystem."""
    refs = thumbnail_references(photo)
    if not refs:
        raise image_decoder.ImageDecodeError('Unsupported photo reference')
    source = safe_path(UPLOADS_STORAGE, photo.removeprefix('/uploads/'))
    if not source.is_file():
        raise FileNotFoundError
    targets = {edge: safe_path(UPLOADS_STORAGE, ref.removeprefix('/uploads/')) for edge, ref in refs.items()}
    if all(_ready(path) for path in targets.values()):
        return []
    folder = targets[128].parent
    folder.mkdir(mode=PHOTO_FOLDER_MODE, exist_ok=True)
    created = []
    with TemporaryDirectory(dir=folder) as stage:
        image_decoder.vehicle_thumbnails(source, stage)
        # Decode without holding the lock. A concurrent edit may already have
        # queued the old files by now, so re-read the committed row under lock.
        with _publication_lock(source) as present:
            if not present:
                raise FileNotFoundError
            if existing_id is not None:
                with db.engine.connect() as connection:
                    if connection.scalar(select(Vehicle.photo).where(Vehicle.id == existing_id)) != photo:
                        return []
            try:
                for edge, target in targets.items():
                    if _ready(target):
                        continue
                    staged = Path(stage) / f'{edge}.webp'
                    staged.chmod(PHOTO_FILE_MODE)
                    os.replace(staged, target)
                    created.append(target)
            except OSError:
                for path in created:
                    path.unlink(missing_ok=True)
                raise
    return created


def _try_generate(photo, *, existing_id=None):
    try:
        return _generate(photo, existing_id=existing_id)
    except (OSError, image_decoder.ImageDecodeError, DecoderBusy, DeletionConflict) as exc:
        # A thumbnail is optional. Keep the original usable and retry via the CLI.
        current_app.logger.warning('Vehicle thumbnail generation skipped (%s)', type(exc).__name__)
        return None


@click.command('backfill-vehicle-thumbnails')
@click.option('--after', type=click.IntRange(min=0), default=0, show_default=True, help='Last vehicle ID scanned.')
@click.option('--limit', type=click.IntRange(1, 100), default=25, show_default=True, help='Photos per batch.')
@with_appcontext
def backfill_vehicle_thumbnails(after, limit):
    """Fill missing vehicle thumbnail sizes, including archived vehicles, in ID order."""
    created = failed = 0
    try:
        with activity_guard(), db.engine.connect() as connection:
            rows = connection.execute(select(Vehicle.id, Vehicle.photo).where(
                Vehicle.id > after, Vehicle.photo.is_not(None)).order_by(Vehicle.id).limit(limit + 1)).all()
        for vehicle_id, photo in rows[:limit]:
            with activity_guard():
                paths = _try_generate(photo, existing_id=vehicle_id)
            if paths is None:
                failed += 1
                click.echo(f'Could not generate thumbnails for vehicle {vehicle_id}.', err=True)
            else:
                created += len(paths)
    except RestoreBusy as exc:
        raise click.ClickException(str(exc)) from exc
    click.echo(f'Scanned {min(limit, len(rows))} vehicles. Created {created} thumbnails. Failed {failed}.')
    if len(rows) > limit:
        click.echo(f'Continue with --after {rows[limit - 1].id}')
    if failed:
        raise click.ClickException('Retry failed vehicles by repeating this batch after resolving the cause.')


def _store(vehicle, upload, extension):
    """Write the uploaded image into the photo folder. A file that cannot be finished is not left there."""
    folder = safe_path(UPLOADS_STORAGE, PHOTO_FOLDER_NAME)
    os.makedirs(folder, mode=PHOTO_FOLDER_MODE, exist_ok=True)
    path = folder / PHOTO_FILE_NAME.format(vehicle_id=vehicle.id, unique_part=uuid.uuid4().hex, extension=extension)
    try:
        upload.save(path)
        os.chmod(path, PHOTO_FILE_MODE)
    except OSError:
        path.unlink(missing_ok=True)
        raise
    return path


def _save(vehicle, reference):
    """Queue old media in the same transaction as the photo change."""
    guard = nullcontext()
    if vehicle.photo:
        old = PHOTO_REFERENCE.format(file_name=os.path.basename(vehicle.photo))
        guard = _publication_lock(safe_path(UPLOADS_STORAGE, old.removeprefix('/uploads/')))
    with guard:
        if vehicle.photo:
            queue_vehicle_photo(uuid.uuid4().hex, old, set())
        vehicle.photo = reference
        db.session.commit()


def _uncommitted(reference):
    """A disconnect after COMMIT can look like a rejected write. Never unlink a live photo."""
    try:
        db.session.rollback()
        with db.engine.connect() as connection:
            return connection.scalar(select(Vehicle.id).where(Vehicle.photo == reference).limit(1)) is None
    except SQLAlchemyError:
        current_app.logger.error('Could not verify photo commit. Preserving the uploaded files.')
        return False


def replace(vehicle, upload, extension):
    """Make the uploaded image the vehicle's photo. A change that cannot be saved leaves the photo it had."""
    path = _store(vehicle, upload, extension)
    reference = PHOTO_REFERENCE.format(file_name=path.name)
    variants = []
    try:
        variants = _try_generate(reference) or []
        _save(vehicle, reference)
    except Exception:
        if _uncommitted(reference):
            for variant in variants:
                variant.unlink(missing_ok=True)
            path.unlink(missing_ok=True)
        raise


def remove(vehicle):
    """Leave the vehicle without a photo. A change that cannot be saved leaves the photo it had."""
    _save(vehicle, None)
