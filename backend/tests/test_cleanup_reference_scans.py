"""FIX-128: one exclusive cleanup pass reads the surviving references once, however many files it removes.

Each file used to read every surviving attachment, backup, photo and avatar again, so the work grew with
files × survivors while the exclusive lease was held.
"""
import uuid

import pytest
from sqlalchemy import event

from app import db
from app.models import Attachment, DeletionTask, Vehicle
from app.services import deletion

ATTACHMENT_PATH_READ = 'FROM attachments'


def _write(root, name):
    path = root / name
    path.write_bytes(name.encode())
    return path


@pytest.fixture()
def attachments_root(app):
    root = deletion.storage_roots()['attachments']
    root.mkdir(parents=True, exist_ok=True)
    return root


def _scenario(user, root, files, survivors, shared=False):
    vehicle = Vehicle(user_id=user.id, name='Second car')
    db.session.add(vehicle)
    db.session.flush()
    kept = []
    for number in range(survivors):
        path = _write(root, f'kept-{uuid.uuid4().hex}.pdf')
        kept.append(path)
        db.session.add(Attachment(user_id=user.id, vehicle_id=vehicle.id, filename=path.name, filepath=path.name))
    targets = [_write(root, f'gone-{uuid.uuid4().hex}.pdf') for _ in range(files)]
    if shared:
        targets.append(kept[0])
    operation = uuid.uuid4().hex
    for path in targets:
        db.session.add(DeletionTask(operation_id=operation, kind='file', payload={
            'storage': 'attachments', 'path': path.name, 'sha256': deletion.digest(path)}))
    db.session.commit()
    return operation, targets, kept


def _attachment_reads_during(operation):
    statements = []
    collect = lambda conn, cursor, statement, *rest: statements.append(statement)
    event.listen(db.engine, 'before_cursor_execute', collect)
    try:
        result = deletion.cleanup_pending(operation)
    finally:
        event.remove(db.engine, 'before_cursor_execute', collect)
    return result, sum(1 for statement in statements
                       if statement.lstrip().upper().startswith('SELECT') and ATTACHMENT_PATH_READ in statement)


@pytest.mark.parametrize('files, survivors', [(5, 0), (5, 30), (40, 30)])
def test_one_pass_reads_the_surviving_attachments_once(app, user, attachments_root, files, survivors):
    operation, targets, kept = _scenario(user, attachments_root, files, survivors)

    result, reads = _attachment_reads_during(operation)

    assert result == {'completed': files, 'pending': 0}
    assert reads == 1
    assert not any(path.exists() for path in targets)
    assert all(path.exists() for path in kept)


def test_a_file_a_surviving_record_still_names_is_kept(app, user, attachments_root):
    operation, targets, kept = _scenario(user, attachments_root, files=3, survivors=2, shared=True)

    result, reads = _attachment_reads_during(operation)

    assert result == {'completed': 4, 'pending': 0} and reads == 1
    assert kept[0].exists() and kept[1].exists()
    assert not any(path.exists() for path in targets[:3])
