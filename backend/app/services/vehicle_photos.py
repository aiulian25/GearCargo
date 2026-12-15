"""Audit N-14: a vehicle keeps the photo it has until the change that replaces or removes it is saved.

The photo routes removed the old file before they saved the change. A replacement whose file could not be
written, or a change the database refused, left the vehicle naming a file that was gone. Here the new file is
written first, the change is committed together with a deletion task for the old file, and the deletion cleanup
removes that file afterwards: docs/DELETION_RECOVERY.md.
"""
import os
import uuid

from app import db
from app.services.deletion import queue_file, storage_roots

UPLOADS_STORAGE = 'uploads'
PHOTO_FOLDER_NAME = 'vehicles'
PHOTO_REFERENCE = '/uploads/vehicles/{file_name}'
PHOTO_FILE_NAME = '{vehicle_id}_{unique_part}.{extension}'
PHOTO_FOLDER_MODE = 0o750
PHOTO_FILE_MODE = 0o640


def _store(vehicle, upload, extension):
    """Write the uploaded image into the photo folder. A file that cannot be finished is not left there."""
    folder = storage_roots()[UPLOADS_STORAGE] / PHOTO_FOLDER_NAME
    os.makedirs(folder, mode=PHOTO_FOLDER_MODE, exist_ok=True)
    path = folder / PHOTO_FILE_NAME.format(vehicle_id=vehicle.id, unique_part=uuid.uuid4().hex, extension=extension)
    try:
        upload.save(path)
        os.chmod(path, PHOTO_FILE_MODE)
    except OSError:
        path.unlink(missing_ok=True)
        raise
    return path


def _queue_removal_of(photo):
    """The file a vehicle had is the one in the photo folder with the name its stored value ends in."""
    if not photo:
        return
    file_it_had = PHOTO_REFERENCE.format(file_name=os.path.basename(photo))
    queue_file(uuid.uuid4().hex, UPLOADS_STORAGE, file_it_had, set())


def _save(vehicle, reference):
    """One transaction: the vehicle names its new photo, or none, and a deletion task names the file it had."""
    _queue_removal_of(vehicle.photo)
    vehicle.photo = reference
    db.session.commit()


def replace(vehicle, upload, extension):
    """Make the uploaded image the vehicle's photo. A change that cannot be saved leaves the photo it had."""
    path = _store(vehicle, upload, extension)
    try:
        _save(vehicle, PHOTO_REFERENCE.format(file_name=path.name))
    except Exception:
        path.unlink(missing_ok=True)
        raise


def remove(vehicle):
    """Leave the vehicle without a photo. A change that cannot be saved leaves the photo it had."""
    _save(vehicle, None)
