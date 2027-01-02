"""Administrator maintenance cleanup: what it may remove and what it must leave.

Personal backups belong to each account's own retention (backup_retention), never to this
cleanup. Orphaned attachment files are found in the configured upload folder.
"""

import json
import os
from datetime import timedelta
from app.utils.timeutils import utc_naive_now

from flask import current_app

from app import db
import pytest
from sqlalchemy import event

from app.models import ActivityLog, Attachment, Backup, ScheduledEffect, User
from app.utils.encryption import encrypt_field


def _admin(email):
    u = User(username=email.split("@")[0], email=email, is_active=True, is_admin=True)
    u.set_password("StrongPass123!")
    db.session.add(u)
    db.session.commit()
    return u


CLEANUP_URL = "/api/admin/maintenance/cleanup"


def _reviewed(client, headers):
    """A run request for what a fresh preview shows: a run removes only reviewed files (FIX-097)."""
    preview = client.post(CLEANUP_URL, json={"preview": True}, headers=headers).get_json()
    return {"preview": False, "selection": preview["selection"]}
LONG_AGO = timedelta(days=40)


def _stored_backup(app, user_id, name, **fields):
    """A backup row older than any cleanup cutoff, with its file unless told otherwise."""
    path = os.path.join(app.config["BACKUP_FOLDER"], str(user_id), name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as archive:
        archive.write(b"backup bytes")
    row = Backup(user_id=user_id, backup_type="manual", filename=name, filepath=path,
                 created_at=utc_naive_now() - LONG_AGO, **{"status": "completed", **fields})
    db.session.add(row)
    db.session.commit()
    return row.id, path


def test_cleanup_leaves_every_personal_backup_and_its_history(app, client, auth_headers):
    """FIX-130: one 30-day rule removed the only copy, a copy still waiting for delivery,
    a running backup and the history of cloud-only and missing copies."""
    with app.app_context():
        admin_id = _admin("cleanadmin1@example.com").id
        only_copy, only_copy_path = _stored_backup(app, admin_id, "only.zip")
        waiting, waiting_path = _stored_backup(app, admin_id, "waiting.zip")
        db.session.add(ScheduledEffect(
            user_id=admin_id, kind="backup", status="pending", job_name="scheduled_backups",
            occurrence_at=utc_naive_now(), effect_key="waiting", next_attempt_at=utc_naive_now(),
            created_at=utc_naive_now(), payload=encrypt_field(json.dumps({"backup_id": waiting}))))
        running, running_path = _stored_backup(app, admin_id, "running.zip", status="in_progress")
        missing, missing_path = _stored_backup(app, admin_id, "missing.zip")
        os.remove(missing_path)
        cloud_only = Backup(user_id=admin_id, backup_type="manual", status="completed",
                            cloud_file_id="remote-1", created_at=utc_naive_now() - LONG_AGO)
        db.session.add(cloud_only)
        db.session.commit()
        kept_rows = [only_copy, waiting, running, missing, cloud_only.id]
    headers = auth_headers(admin_id, is_admin=True)

    preview = client.post(CLEANUP_URL, json={"preview": True}, headers=headers)
    executed = client.post(CLEANUP_URL, json={"preview": False, "selection": preview.get_json()["selection"]},
                           headers=headers)

    for response in (preview, executed):
        assert response.status_code == 200, response.get_json()
        assert [item["type"] for item in response.get_json()["items"]] == [
            "old_activity_logs", "orphaned_attachments"]
        assert response.get_json()["total_count"] == 0
    assert all(os.path.exists(path) for path in (only_copy_path, waiting_path, running_path))
    with app.app_context():
        assert all(db.session.get(Backup, row_id) is not None for row_id in kept_rows)
        assert ScheduledEffect.query.one().status == "pending"


# ---------------------------------------------------------------------------
# A3: the orphan-attachment scan must scan the CONFIGURED UPLOAD_FOLDER, not a
# cwd-derived path. Under the test/CI config UPLOAD_FOLDER is a tmp dir, so the
# pre-fix os.getcwd()-based scan looked at the wrong (nonexistent) directory and
# found nothing. These tests place a real orphan + a DB-referenced file in
# UPLOAD_FOLDER and assert only the orphan is detected/removed.
# ---------------------------------------------------------------------------

def test_cleanup_detects_orphan_in_configured_upload_folder(app, client, auth_headers):
    """An unreferenced file in UPLOAD_FOLDER is reported; a referenced one is not."""
    with app.app_context():
        admin = _admin("cleanadmin3@example.com")
        aid = admin.id
        upload_folder = current_app.config["UPLOAD_FOLDER"]
        os.makedirs(upload_folder, exist_ok=True)

        # Orphan: on disk, no Attachment row.
        orphan = os.path.join(upload_folder, "orphan_deadbeef.jpg")
        with open(orphan, "wb") as fh:
            fh.write(b"orphan bytes")

        # Referenced: on disk AND has an Attachment row pointing at it.
        referenced = os.path.join(upload_folder, "kept_cafef00d.jpg")
        with open(referenced, "wb") as fh:
            fh.write(b"kept bytes")
        db.session.add(Attachment(
            user_id=aid, filename="kept_cafef00d.jpg", filepath=referenced,
            file_type="image/jpeg", file_size=10,
        ))
        db.session.commit()

    resp = client.post(
        "/api/admin/maintenance/cleanup",
        json={"preview": True},
        headers=auth_headers(aid, is_admin=True),
    )
    assert resp.status_code == 200, resp.get_json()
    orphans = next(i for i in resp.get_json()["items"] if i["type"] == "orphaned_attachments")
    assert orphans["count"] == 1  # only the orphan, not the referenced file


def test_cleanup_real_removes_only_the_orphan_file(app, client, auth_headers):
    """Real mode deletes the orphan and leaves the DB-referenced file intact."""
    with app.app_context():
        admin = _admin("cleanadmin4@example.com")
        aid = admin.id
        upload_folder = current_app.config["UPLOAD_FOLDER"]
        os.makedirs(upload_folder, exist_ok=True)

        orphan = os.path.join(upload_folder, "orphan_11112222.jpg")
        with open(orphan, "wb") as fh:
            fh.write(b"orphan bytes")

        referenced = os.path.join(upload_folder, "kept_33334444.jpg")
        with open(referenced, "wb") as fh:
            fh.write(b"kept bytes")
        db.session.add(Attachment(
            user_id=aid, filename="kept_33334444.jpg", filepath=referenced,
            file_type="image/jpeg", file_size=10,
        ))
        db.session.commit()

    headers = auth_headers(aid, is_admin=True)
    resp = client.post("/api/admin/maintenance/cleanup", json=_reviewed(client, headers), headers=headers)
    assert resp.status_code == 200, resp.get_json()
    assert not os.path.exists(orphan)      # orphan removed
    assert os.path.exists(referenced)      # referenced file preserved


# ---------------------------------------------------------------------------
# FIX-094: the completed run reports what it removed, not what it meant to remove, and a
# database failure must not come after files are already gone.
# ---------------------------------------------------------------------------

def _orphans(app, **contents):
    folder = app.config["UPLOAD_FOLDER"]
    os.makedirs(folder, exist_ok=True)
    paths = {}
    for name, content in contents.items():
        paths[name] = os.path.join(folder, f"{name}.jpg")
        with open(paths[name], "wb") as file:
            file.write(content)
    return paths


def _old_log(user_id):
    db.session.add(ActivityLog(user_id=user_id, event_type="login", event_category="auth",
                               created_at=utc_naive_now() - timedelta(days=120)))
    db.session.commit()


def _cleanup_log():
    return ActivityLog.query.filter_by(event_type="maintenance_cleanup").one()


def test_a_run_counts_only_the_files_it_removed_and_a_retry_finishes(app, client, auth_headers, monkeypatch):
    with app.app_context():
        admin_id = _admin("cleanadmin5@example.com").id
        paths = _orphans(app, removable=b"thirteen byte", stuck=b"abc", vanishing=b"gone before the run")
        _old_log(admin_id)
    headers = auth_headers(admin_id, is_admin=True)
    remove = os.remove

    def remove_unless_stuck(path):
        if path == paths["stuck"]:
            raise PermissionError("read-only file")
        if path == paths["vanishing"]:
            remove(path)
            raise FileNotFoundError(path)
        remove(path)

    preview = client.post(CLEANUP_URL, json={"preview": True}, headers=headers).get_json()
    with monkeypatch.context() as broken:
        broken.setattr("app.routes.admin.os.remove", remove_unless_stuck)
        executed = client.post(CLEANUP_URL, json={"preview": False, "selection": preview["selection"]},
                               headers=headers).get_json()

    assert (preview["total_count"], preview["total_size"], preview["failed_count"]) == (4, 35, 0)
    assert (executed["total_count"], executed["total_size"], executed["failed_count"]) == (2, 13, 1)
    assert executed["items"] == [
        {"type": "old_activity_logs", "label": "Old activity logs (>90 days)", "count": 1, "size": 0, "failed": 0},
        {"type": "orphaned_attachments", "label": "Orphaned attachment files", "count": 1, "size": 13, "failed": 1}]
    assert executed["message"] != preview["message"]
    assert os.path.exists(paths["stuck"]) and not os.path.exists(paths["removable"])
    with app.app_context():
        entry = _cleanup_log()
        assert entry.success is False
        assert entry.extra_data == {"deleted_logs": 1, "deleted_orphans": 1, "failed_orphans": 1, "freed_space": 13}
        db.session.delete(entry)
        db.session.commit()

    retried = client.post(CLEANUP_URL, json=_reviewed(client, headers), headers=headers).get_json()

    assert (retried["total_count"], retried["total_size"], retried["failed_count"]) == (1, 3, 0)
    assert not os.path.exists(paths["stuck"])
    with app.app_context():
        assert _cleanup_log().success is True


def test_a_commit_that_fails_removes_no_file_and_the_run_can_be_repeated(app, client, auth_headers):
    with app.app_context():
        admin_id = _admin("cleanadmin6@example.com").id
        orphan = _orphans(app, orphan=b"abc")["orphan"]
        _old_log(admin_id)
    headers = auth_headers(admin_id, is_admin=True)

    def refuse(_session):
        raise RuntimeError("database went away")

    event.listen(db.session, "before_commit", refuse)
    try:
        with pytest.raises(RuntimeError):
            client.post(CLEANUP_URL, json=_reviewed(client, headers), headers=headers)
    finally:
        event.remove(db.session, "before_commit", refuse)
    with app.app_context():
        db.session.rollback()

    assert os.path.exists(orphan)
    with app.app_context():
        assert ActivityLog.query.filter_by(event_type="login").count() == 1

    repeated = client.post(CLEANUP_URL, json=_reviewed(client, headers), headers=headers).get_json()

    assert (repeated["total_count"], repeated["total_size"], repeated["failed_count"]) == (2, 3, 0)
    assert not os.path.exists(orphan)


# ---------------------------------------------------------------------------
# R4-18 — the orphan scan ran one `filepath LIKE '%name'` query per file on
# disk (an unindexed suffix match), so an attachments folder with thousands of
# files meant thousands of queries. R4-17 — the admin user list called
# `self.vehicles.count()` once per user through `User.to_dict()`.
# ---------------------------------------------------------------------------

from app.models import Vehicle


@pytest.fixture
def statement_counter(app):
    """Count SQL statements issued while the block runs."""
    counted = []

    def _before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        counted.append(statement)

    with app.app_context():
        engine = db.engine
    event.listen(engine, 'before_cursor_execute', _before_cursor_execute)
    yield counted
    event.remove(engine, 'before_cursor_execute', _before_cursor_execute)


def _seed_upload_folder(app, admin_id, file_count, referenced_count):
    """`file_count` files on disk, the first `referenced_count` with a DB row."""
    with app.app_context():
        upload_folder = current_app.config["UPLOAD_FOLDER"]
        os.makedirs(upload_folder, exist_ok=True)
        for index in range(file_count):
            name = f"scan_{index:04d}_cafe.jpg"
            with open(os.path.join(upload_folder, name), "wb") as fh:
                fh.write(b"x" * 10)
            if index < referenced_count:
                db.session.add(Attachment(
                    user_id=admin_id, filename=name,
                    filepath=os.path.join(upload_folder, name),
                    file_type="image/jpeg", file_size=10,
                ))
        db.session.commit()


def test_orphan_scan_query_count_does_not_grow_with_the_folder(
        app, client, auth_headers, statement_counter):
    """One query for the whole folder, not one per file."""
    with app.app_context():
        aid = _admin("cleanadmin_count@example.com").id

    _seed_upload_folder(app, aid, file_count=10, referenced_count=2)
    statement_counter.clear()
    client.post("/api/admin/maintenance/cleanup", json={"preview": True},
                headers=auth_headers(aid, is_admin=True))
    ten_files = len(statement_counter)

    _seed_upload_folder(app, aid, file_count=50, referenced_count=10)
    statement_counter.clear()
    response = client.post("/api/admin/maintenance/cleanup", json={"preview": True},
                           headers=auth_headers(aid, is_admin=True))
    fifty_files = len(statement_counter)

    assert response.status_code == 200, response.get_json()
    assert fifty_files == ten_files, (
        f'{fifty_files} statements for 50 files vs {ten_files} for 10 — '
        'the scan is still querying per file')


def test_orphan_scan_result_is_unchanged(app, client, auth_headers):
    with app.app_context():
        aid = _admin("cleanadmin_result@example.com").id
    _seed_upload_folder(app, aid, file_count=50, referenced_count=10)

    response = client.post("/api/admin/maintenance/cleanup", json={"preview": True},
                           headers=auth_headers(aid, is_admin=True))

    assert response.status_code == 200
    orphans = next(i for i in response.get_json()["items"]
                   if i["type"] == "orphaned_attachments")
    assert orphans["count"] == 40          # 50 on disk - 10 referenced
    assert orphans["size"] == 40 * 10


def test_orphan_scan_matches_the_whole_filename_not_a_suffix(app, client, auth_headers):
    """A file whose name is a SUFFIX of a referenced one is still an orphan.

    `filepath LIKE '%1.jpg'` also matched `.../kept_1.jpg`, so `1.jpg` was
    wrongly treated as referenced and survived cleanup forever.
    """
    with app.app_context():
        admin = _admin("cleanadmin_suffix@example.com")
        aid = admin.id
        upload_folder = current_app.config["UPLOAD_FOLDER"]
        os.makedirs(upload_folder, exist_ok=True)

        referenced = os.path.join(upload_folder, "kept_1.jpg")
        with open(referenced, "wb") as fh:
            fh.write(b"kept bytes")
        db.session.add(Attachment(
            user_id=aid, filename="kept_1.jpg", filepath=referenced,
            file_type="image/jpeg", file_size=10,
        ))
        # Its name is a suffix of the referenced file's name, but it has no row.
        suffix_orphan = os.path.join(upload_folder, "1.jpg")
        with open(suffix_orphan, "wb") as fh:
            fh.write(b"orphan bytes")
        db.session.commit()

    response = client.post("/api/admin/maintenance/cleanup", json={"preview": True},
                           headers=auth_headers(aid, is_admin=True))

    assert response.status_code == 200
    orphans = next(i for i in response.get_json()["items"]
                   if i["type"] == "orphaned_attachments")
    assert orphans["count"] == 1           # was 0 — the suffix match hid it


def test_admin_user_list_query_count_does_not_grow_with_the_user_count(
        app, client, auth_headers, statement_counter):
    with app.app_context():
        aid = _admin("cleanadmin_users@example.com").id

    def _add_users_with_vehicles(count, offset):
        with app.app_context():
            for index in range(count):
                user = User(username=f'listed{offset + index}',
                            email=f'listed{offset + index}@example.com',
                            is_active=True)
                user.set_password('StrongPass123!')
                db.session.add(user)
                db.session.flush()
                for vehicle_index in range(2):
                    db.session.add(Vehicle(user_id=user.id,
                                           name=f'Car {vehicle_index}'))
            db.session.commit()

    _add_users_with_vehicles(2, 0)
    statement_counter.clear()
    client.get("/api/admin/users", headers=auth_headers(aid, is_admin=True))
    few_users = len(statement_counter)

    _add_users_with_vehicles(8, 100)
    statement_counter.clear()
    response = client.get("/api/admin/users", headers=auth_headers(aid, is_admin=True))
    many_users = len(statement_counter)

    assert response.status_code == 200, response.get_json()
    assert many_users == few_users, (
        f'{many_users} statements for 11 users vs {few_users} for 3 — '
        'to_dict is still counting vehicles per user')


def test_admin_user_list_still_reports_the_vehicle_count(app, client, auth_headers):
    with app.app_context():
        admin = _admin("cleanadmin_vcount@example.com")
        aid = admin.id
        owner = User(username='owner2', email='owner2@example.com', is_active=True)
        owner.set_password('StrongPass123!')
        db.session.add(owner)
        db.session.commit()
        db.session.add(Vehicle(user_id=owner.id, name='One'))
        db.session.add(Vehicle(user_id=owner.id, name='Two'))
        db.session.commit()

    response = client.get("/api/admin/users", headers=auth_headers(aid, is_admin=True))

    assert response.status_code == 200
    listed = {u['email']: u['vehicle_count'] for u in response.get_json()['users']}
    assert listed['owner2@example.com'] == 2
    assert listed['cleanadmin_vcount@example.com'] == 0   # admin has none


# FIX-097: a run removes the files its preview showed, or nothing.
def test_a_run_after_the_orphans_changed_removes_nothing_and_shows_the_new_preview(app, client, auth_headers):
    with app.app_context():
        admin_id = _admin("cleanadmin7@example.com").id
        previewed = _orphans(app, first=b"abc")["first"]
    headers = auth_headers(admin_id, is_admin=True)
    reviewed = _reviewed(client, headers)
    os.remove(previewed)
    replacement = _orphans(app, second=b"xyz")["second"]

    refused = client.post(CLEANUP_URL, json=reviewed, headers=headers)

    assert refused.status_code == 409 and refused.get_json()["code"] == "CLEANUP_PREVIEW_CHANGED"
    fresh = refused.get_json()["preview"]
    assert (fresh["total_count"], fresh["total_size"]) == (1, 3) and fresh["selection"] != reviewed["selection"]
    assert os.path.exists(replacement)
    executed = client.post(CLEANUP_URL, json={"preview": False, "selection": fresh["selection"]}, headers=headers)
    assert executed.status_code == 200 and not os.path.exists(replacement)


@pytest.mark.parametrize("body", [{"preview": False}, {}, {"preview": False, "selection": "0" * 64}])
def test_a_run_without_its_preview_removes_nothing(app, client, auth_headers, body):
    with app.app_context():
        admin_id = _admin(f"cleanadmin8{len(body)}{len(str(body))}@example.com").id
        orphan = _orphans(app, orphan=b"abc")["orphan"]
        _old_log(admin_id)
    headers = auth_headers(admin_id, is_admin=True)

    refused = client.post(CLEANUP_URL, json=body, headers=headers)

    assert refused.status_code == 409 and refused.get_json()["code"] == "CLEANUP_PREVIEW_CHANGED"
    assert os.path.exists(orphan)
    with app.app_context():
        assert ActivityLog.query.filter(ActivityLog.event_type == "maintenance_cleanup").count() == 0
