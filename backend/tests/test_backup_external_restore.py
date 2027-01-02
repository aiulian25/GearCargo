"""Regression tests for M5 + A2 (Step 9).

M5: restore_from_external no longer re-implements ~130 lines of ZIP restore; it
delegates to restore_from_zip, so external restores now get the existing-
attachment DEDUP (no row multiplication on repeat) and os.chmod(0o640) on the
written files — both of which the inline copy had lost.

A2: import_backup_data no longer attaches an orphaned insurance policy (whose
vehicle isn't in the backup) to an arbitrary vehicle; it skips + counts it.
"""

import os
from datetime import date

from app import db
from app.models import Attachment, FuelEntry, InsurancePolicy, User, Vehicle
from tests.streamed_response import remote_file


def _make_user(email):
    u = User(username=email.split("@")[0], email=email, is_active=True)
    u.set_password("StrongPass123!")
    db.session.add(u)
    db.session.commit()
    return u


# ---------------------------------------------------------------------------
# A2 — orphaned insurance policy is skipped, not reassigned.
# ---------------------------------------------------------------------------

def test_unmatched_insurance_policy_is_skipped_not_reassigned(app):
    from app.routes.backup import import_backup_data
    with app.app_context():
        u = _make_user("a2@example.com")
        backup_data = {
            "vehicles": [{"id": 1, "name": "Real Car", "make": "Ford", "model": "Focus"}],
            "insurance_policies": [
                {"vehicle_id": 1, "provider": "GoodIns", "start_date": "2026-01-01",
                 "end_date": "2027-01-01", "premium": 500},
                # vehicle 999 is NOT in the backup — must be skipped, never
                # attached to the real vehicle.
                {"vehicle_id": 999, "provider": "OrphanIns", "start_date": "2026-01-01",
                 "end_date": "2027-01-01", "premium": 999},
            ],
        }
        imported, _vmap, _emap = import_backup_data(u, backup_data, "merge")

        assert imported["insurance_policies"] == 1
        assert imported["skipped_unmatched_policies"] == 1
        providers = {p.provider for p in InsurancePolicy.query.filter_by(user_id=u.id).all()}
        assert providers == {"GoodIns"}  # OrphanIns was NOT imported anywhere


# ---------------------------------------------------------------------------
# M5 — restore_from_external delegates: dedup on repeat + 0o640 file mode.
# ---------------------------------------------------------------------------

def test_external_restore_dedups_on_repeat_and_chmods(app, client, user, auth_headers, monkeypatch):
    from app.routes.backup import create_backup_zip, get_attachment_folder

    # --- build a real backup ZIP from a seeded SOURCE user (plate, no VIN, so
    #     the per-user plate dedup works and there is no global VIN collision) ---
    with app.app_context():
        src = _make_user("extsrc@example.com")
        v = Vehicle(user_id=src.id, name="Car", make="Ford", model="Focus", license_plate="ABC123")
        db.session.add(v)
        db.session.commit()
        e = FuelEntry(user_id=src.id, vehicle_id=v.id, date=date(2026, 1, 1), amount=50.0, total_price=50.0)
        db.session.add(e)
        db.session.commit()
        up = os.path.join(get_attachment_folder(), str(src.id))
        os.makedirs(up, exist_ok=True)
        fp = os.path.join(up, "ext_att.jpg")
        with open(fp, "wb") as fh:
            fh.write(b"bytes")
        db.session.add(Attachment(
            user_id=src.id, vehicle_id=v.id, entry_id=e.id,
            filename="ext_att.jpg", original_filename="a.jpg",
            filepath=fp, file_type="image/jpeg", file_size=5,
        ))
        db.session.commit()
        zbytes = create_backup_zip(src, include_attachments=True)[0].getvalue()

    # Replace the real WebDAV GET with our in-memory ZIP.
    monkeypatch.setattr("app.routes.backup._safe_webdav_request", lambda *a, **k: remote_file(zbytes))

    uid = user.id  # restore target = the `user` fixture (starts with no vehicles)
    body = {"filename": "x.zip", "url": "https://example.com/dav", "api_key": "u:p"}

    r1 = client.post("/api/backup/external/restore", json=body, headers=auth_headers(uid))
    assert r1.status_code == 200, r1.get_json()
    r2 = client.post("/api/backup/external/restore", json=body, headers=auth_headers(uid))
    assert r2.status_code == 200, r2.get_json()

    with app.app_context():
        atts = Attachment.query.filter_by(user_id=uid).all()
        assert len(atts) == 1, [(a.id, a.filepath) for a in atts]  # dedup: not multiplied
        mode = oct(os.stat(atts[0].filepath).st_mode)[-3:]
        assert mode == "640", mode  # chmod applied (the old inline copy never did)


# ---------------------------------------------------------------------------
# FIX-037: a restore that is refused or rolled back used to have replaced the
# stored backup of the same name already, and the mirror then copied that file.
# ---------------------------------------------------------------------------

import zipfile
from io import BytesIO
from pathlib import Path

import pytest

from app.models import ImportBatch
from app.routes import backup
from app.services import restore_transaction
from tests.test_import_identity import zip_graph

STORED_NAME = 'stored.zip'
STORED_BYTES = b'the stored backup that restores'
RESTORE_URL = '/api/backup/external/restore'


def _not_a_backup():
    archive = BytesIO()
    with zipfile.ZipFile(archive, 'w') as members:
        members.writestr('notes.txt', 'no backup_data.json here')
    return archive.getvalue()


def _serve(monkeypatch, content):
    monkeypatch.setattr(backup, '_is_allowed_webdav_url', lambda *a: True)
    monkeypatch.setattr(backup, '_resolve_webdav_auth', lambda *a: (('fixture', 'fixture'), None))
    monkeypatch.setattr(backup, '_safe_webdav_request', lambda *a, **k: remote_file(content))


@pytest.fixture()
def stored_backup(app, user):
    folder = Path(backup.get_backup_folder()) / str(user.id)
    folder.mkdir(parents=True, exist_ok=True)
    stored = folder / STORED_NAME
    stored.write_bytes(STORED_BYTES)
    return stored


def _restore(client, auth_headers, target, **options):
    return client.post(RESTORE_URL, headers=auth_headers(target.id),
                       json={'filename': STORED_NAME, 'url': 'https://fixture.invalid', **options})


def test_a_stale_review_keeps_the_stored_backup_and_a_fresh_one_replaces_it(
        app, user, client, auth_headers, tmp_path, monkeypatch):
    target = _make_user('external-target@example.com')
    reviewed, _ = zip_graph(user, tmp_path, monkeypatch)
    folder = Path(backup.get_backup_folder()) / str(target.id)
    folder.mkdir(parents=True, exist_ok=True)
    stored = folder / STORED_NAME
    stored.write_bytes(STORED_BYTES)
    _serve(monkeypatch, reviewed)
    token = _restore(client, auth_headers, target, preview=True).json['preview']['preview_token']
    (tmp_path / 'receipt.jpg').write_bytes(b'changed after the review')
    changed = backup.create_backup_zip(user)[0].getvalue()
    _serve(monkeypatch, changed)

    stale = _restore(client, auth_headers, target, preview_token=token)

    assert stale.status_code == 409, stale.json
    assert stored.read_bytes() == STORED_BYTES
    assert Vehicle.query.filter_by(user_id=target.id).count() == ImportBatch.query.count() == 0

    fresh = _restore(client, auth_headers, target, preview=True).json['preview']['preview_token']
    applied = _restore(client, auth_headers, target, preview_token=fresh)

    assert applied.status_code == 200, applied.json
    assert stored.read_bytes() == changed
    assert Vehicle.query.filter_by(user_id=target.id).count() == Vehicle.query.filter_by(user_id=user.id).count() > 0


def test_a_file_that_is_no_backup_keeps_the_stored_backup_and_its_second_copy(
        app, user, client, auth_headers, monkeypatch, stored_backup, tmp_path):
    """The next mirror run used to copy the refused bytes over the good second copy."""
    from app.services.backup_mirror import MIRROR_MARKER_NAME, mirror_backups
    mirror = tmp_path / 'mirror'
    mirror.mkdir()
    (mirror / MIRROR_MARKER_NAME).touch()
    app.config['BACKUP_MIRROR_FOLDER'] = str(mirror)
    mirror_backups(app)
    _serve(monkeypatch, _not_a_backup())

    response = _restore(client, auth_headers, user)
    mirror_backups(app)

    assert response.status_code == 400, response.json
    assert stored_backup.read_bytes() == STORED_BYTES
    assert (mirror / str(user.id) / STORED_NAME).read_bytes() == STORED_BYTES
    assert not list(restore_transaction.state_root().glob('stored-*'))


def test_a_restore_that_is_rolled_back_keeps_the_stored_backup(
        app, user, client, auth_headers, tmp_path, monkeypatch):
    target = _make_user('external-rollback@example.com')
    archive, _ = zip_graph(user, tmp_path, monkeypatch)
    folder = Path(backup.get_backup_folder()) / str(target.id)
    folder.mkdir(parents=True, exist_ok=True)
    stored = folder / STORED_NAME
    stored.write_bytes(STORED_BYTES)
    _serve(monkeypatch, archive)

    def fail_after_the_records(name, journal):
        if name == 'after_db_write':
            raise OSError(5, 'synthetic input/output error')

    with monkeypatch.context() as broken:
        broken.setattr(restore_transaction, 'checkpoint', fail_after_the_records)
        failed = _restore(client, auth_headers, target)

    assert failed.status_code == 500 and failed.json['recovery']['state'] == 'rolled_back'
    assert stored.read_bytes() == STORED_BYTES
    assert Vehicle.query.filter_by(user_id=target.id).count() == 0

    replayed = _restore(client, auth_headers, target)

    assert replayed.status_code == 200, replayed.json
    assert stored.read_bytes() == archive
    assert not list(restore_transaction.state_root().glob('stored-*'))


def test_a_restore_refused_for_room_keeps_the_stored_backup(app, user, client, auth_headers, tmp_path, monkeypatch):
    """The downloaded file fits in place of the stored one; the documents inside it do not."""
    target = _make_user('external-full@example.com')
    archive, _ = zip_graph(user, tmp_path, monkeypatch)
    folder = Path(backup.get_backup_folder()) / str(target.id)
    folder.mkdir(parents=True, exist_ok=True)
    stored = folder / STORED_NAME
    stored.write_bytes(b'x' * len(archive))
    monkeypatch.setattr('app.services.account_storage.limit_for', lambda account: len(archive) + 1)
    _serve(monkeypatch, archive)

    response = _restore(client, auth_headers, target)

    assert response.status_code == 413, response.json
    assert stored.read_bytes() == b'x' * len(archive)
    assert Vehicle.query.filter_by(user_id=target.id).count() == 0
