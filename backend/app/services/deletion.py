"""GC-003: explicit relational deletion and a transactional cleanup outbox.

No file/Redis mutation happens in the deleting transaction. Cleanup reads only
committed tasks through an independent session. All participating application
activity is excluded during deletion/cleanup by the shared restore lease.
"""
from pathlib import Path
import contextlib
import uuid

import click
from flask import current_app
from sqlalchemy import delete, or_, select, update
from sqlalchemy.orm import Session

from app import db
from app.models import (Attachment, Backup, DeletionTask, User, Vehicle)
from app.services import attachment_files, backup_mirror, dashboard_layout
from app.services.restore_transaction import activity_guard, digest, sync_dir

# A deleted account's copies in the backup mirror. DeletionTask.kind holds 20 characters.
# The task names the mirror folder. A release that cannot check it does not know this kind and leaves the task.
MIRROR_ACCOUNT_TASK = 'mirror_destination'
# Queued before tasks named their folder: nothing proves where those copies are.
UNBOUND_MIRROR_ACCOUNT_TASK = 'mirror_account'
MIRROR_TASKS = (MIRROR_ACCOUNT_TASK, UNBOUND_MIRROR_ACCOUNT_TASK)


class DeletionConflict(ValueError):
    """Data needs repair before deletion can safely proceed."""


class StorageUnavailable(DeletionConflict):
    """The folder that holds the files is not there, so nothing can be said about one file in it."""


STORAGE_UNAVAILABLE_MESSAGE = ('Stored files cannot be reached right now, so nothing was deleted. '
                               'Try again when storage is available.')


def _require_storage(storage):
    """A file missing from a folder that is there is gone; a file missing with its folder is unknown.

    Planning a deletion skips files that no longer exist. With the whole storage folder away, as
    when a volume is not mounted, every file looked gone: the records were deleted, no cleanup was
    planned, and the files were still there when the folder came back (FIX-126).
    """
    if not storage_roots()[storage].is_dir():
        raise StorageUnavailable(STORAGE_UNAVAILABLE_MESSAGE)


def storage_roots():
    from app.routes.backup import get_attachment_folder, get_backup_folder, get_uploads_folder
    return {name: Path(path).absolute() for name, path in (
        ('attachments', get_attachment_folder()), ('uploads', get_uploads_folder()),
        ('backups', get_backup_folder()))}


def safe_path(storage, relative):
    root = storage_roots()[storage]
    path = root / relative
    if not relative or Path(relative).is_absolute() or '..' in Path(relative).parts:
        raise DeletionConflict('Invalid media path. Ask an administrator to repair it before deleting.')
    if root.is_symlink() or path.resolve() == root.resolve() or root.resolve() not in path.resolve().parents:
        raise DeletionConflict('Media path leaves its storage folder. Repair it before deleting.')
    for part in [path, *path.parents]:
        if part == root:
            break
        if part.is_symlink():
            raise DeletionConflict('Linked media paths need administrator review before deletion.')
    return path


def relative_path(storage, value):
    root = storage_roots()[storage]
    path = Path(value)
    if storage == 'uploads' and value.startswith('/uploads/'):
        path = Path(value[len('/uploads/'):])
    if path.is_absolute():
        try:
            path = path.relative_to(root)
        except ValueError:
            raise DeletionConflict('Media path leaves its storage folder. Repair it before deleting.') from None
    safe_path(storage, str(path))
    return str(path)


def queue_file(operation_id, storage, value, seen):
    if not value:
        return
    relative = relative_path(storage, value)
    if (storage, relative) in seen:
        return
    seen.add((storage, relative))
    path = safe_path(storage, relative)
    _require_storage(storage)
    if not path.exists():
        return
    if not path.is_file():
        raise DeletionConflict('Expected a media file. Ask an administrator to repair this record.')
    db.session.add(DeletionTask(operation_id=operation_id, kind='file', payload={
        'storage': storage, 'path': relative, 'sha256': digest(path),
    }))


def queue_vehicle_photo(operation_id, photo, seen):
    """Track each existing file independently so partial cleanup can be retried."""
    from app.services.vehicle_photos import thumbnail_references

    queue_file(operation_id, 'uploads', photo, seen)
    for variant in thumbnail_references(photo).values():
        queue_file(operation_id, 'uploads', variant, seen)


def _queue_folder(operation_id, storage, relative, seen):
    """Every file left in a folder that belonged to the account, whether a record names it or not."""
    folder = safe_path(storage, relative)
    # A sweep for leftovers no record names: an installation that never stored such a file has no folder.
    if not folder.exists():
        return
    for path in folder.rglob('*'):
        if path.is_file() or path.is_symlink():
            queue_file(operation_id, storage, str(path), seen)


def _table(name):
    return db.metadata.tables[name]


def _ids(name, condition):
    table = _table(name)
    return set(db.session.execute(select(table.c.id).where(condition)).scalars())


def _plan(user_id, vehicle_ids, account):
    """Inventory every FK-owned row, including links with no vehicle_id set."""
    chosen = {'vehicles': set(vehicle_ids)}
    for name in ('entries', 'insurance_policies', 'reminders', 'inspection_results',
                 'todos', 'attachments', 'notification_logs', 'tire_sets', 'tires', 'tire_fitments', 'tread_readings', 'appointments', 'appointment_tasks', 'appointment_expenses'):
        table = _table(name)
        condition = table.c.vehicle_id.in_(vehicle_ids)
        if account:
            condition = or_(condition, table.c.user_id == user_id)
        chosen[name] = _ids(name, condition)
    for name in ('fuel_entries', 'charging_entries', 'electric_reviews', 'service_entries', 'repair_entries', 'tax_entries',
                 'parking_entries', 'consumable_entries'):
        chosen[name] = _ids(name, _table(name).c.id.in_(chosen['entries']))
    chosen['statement_matches'] = _ids('statement_matches', _table('statement_matches').c.entry_id.in_(chosen['entries']))
    # Legacy/imported documents and generated reminders can omit vehicle_id.
    chosen['attachments'] |= _ids('attachments', _table('attachments').c.entry_id.in_(chosen['entries']))
    chosen['reminders'] |= _ids('reminders', _table('reminders').c.source_service_id.in_(chosen['service_entries']))
    chosen['attachments'] |= _ids('attachments', or_(_table('attachments').c.reminder_id.in_(chosen['reminders']),
                                                     _table('attachments').c.todo_id.in_(chosen['todos'])))
    logs = _table('notification_logs')
    chosen['notification_logs'] |= _ids('notification_logs', logs.c.reminder_id.in_(chosen['reminders']))
    if account:
        chosen['users'] = {user_id}
        for name in ('backups', 'backup_schedules', 'push_subscriptions', 'email_consent_logs',
                     'activity_logs', 'user_sessions', 'passkeys', 'report_shares', 'due_dismissals', 'mutation_operations', 'import_identities', 'import_batches', 'calendar_outbox', 'scheduled_effects', 'statement_batches', 'statement_transactions', 'statement_matches'):
            chosen[name] = _ids(name, _table(name).c.user_id == user_id)
        chosen['notification_logs'] |= _ids('notification_logs', logs.c.subscription_id.in_(chosen['push_subscriptions']))
    else:
        kinds = {'todo': 'todos', 'service': 'service_entries', 'tax': 'tax_entries',
                 'insurance': 'insurance_policies', 'document': 'attachments',
                 'parking': 'parking_entries', 'fine': 'parking_entries',
                 'consumable': 'consumable_entries',
                 'reminder': 'reminders', 'tire_rotation': 'tire_sets', 'tire_tread': 'tire_sets'}
        dismissals = _table('due_dismissals')
        chosen['due_dismissals'] = _ids('due_dismissals', (dismissals.c.user_id == user_id) & or_(
            *((dismissals.c.kind == kind) & dismissals.c.ref_id.in_(chosen[table]) for kind, table in kinds.items())))
    # A malformed cross-owner reference must never turn into an implicit cascade.
    for name, ids in chosen.items():
        table = _table(name)
        if 'user_id' in table.c:
            if db.session.execute(select(table.c.id).where(
                    table.c.id.in_(ids), table.c.user_id.is_not(None), table.c.user_id != user_id)).first():
                raise DeletionConflict('Related records belong to another account. Ask an administrator to repair the links.')
        if not account and 'vehicle_id' in table.c:
            if db.session.execute(select(table.c.id).where(
                    table.c.id.in_(ids), table.c.vehicle_id.is_not(None), ~table.c.vehicle_id.in_(vehicle_ids))).first():
                raise DeletionConflict('Related records belong to another vehicle. Repair the links before deleting.')
    if not account:
        from app.services.attachment_consistency import read_graph, relationship_issues
        issues = relationship_issues(read_graph(db.session.connection(),
            attachment_ids=chosen['attachments'], policy_ids=chosen['insurance_policies']))
        # Legacy omitted vehicle IDs are safe only when every known parent is
        # this vehicle. A contradictory explicit vehicle/owner is never guessed.
        unsafe = [issue for issue in issues if not (
            issue['code'] in ('entry_vehicle_mismatch', 'policy_vehicle_mismatch')
            and issue['vehicle_id'] is None and issue['parent_vehicle_id'] in vehicle_ids)]
        if unsafe:
            raise DeletionConflict('Attachment links disagree with their parents. Review the consistency report before deleting.')
    return chosen


def _check_restrictions(chosen, account):
    """Retain database restrictions, including any future/uninventoried child."""
    for table in db.metadata.tables.values():
        for fk in table.foreign_keys:
            parent_ids = chosen.get(fk.column.table.name, set())
            if not parent_ids:
                continue
            if account and table.name in ('blocked_ips', 'blocked_devices'):
                continue  # Explicitly detached/scrubbed below; these are instance security records.
            remaining = select(table.c.id).where(fk.parent.in_(parent_ids))
            if table.name in chosen:
                remaining = remaining.where(~table.c.id.in_(chosen[table.name]))
            if db.session.execute(remaining).first():
                raise DeletionConflict('Other records still reference this data. Ask an administrator to repair the links before deleting.')


def delete_owned_data(user_id, *, vehicle_id=None, actor_id=None):
    """Commit records and cleanup tasks together; callers own rollback on errors."""
    with activity_guard(exclusive=True):
        return _delete_owned_data(user_id, vehicle_id=vehicle_id, actor_id=actor_id)


def _delete_owned_data(user_id, *, vehicle_id=None, actor_id=None):
    account = vehicle_id is None
    user = db.session.get(User, user_id)
    if user is None:
        raise DeletionConflict('Account no longer exists. Refresh and try again.')
    vehicles = Vehicle.query.filter_by(user_id=user_id)
    if not account:
        vehicles = vehicles.filter_by(id=vehicle_id).with_for_update()
    vehicles = vehicles.all()
    if not account and not vehicles:
        raise DeletionConflict('Vehicle no longer exists. Refresh and try again.')
    chosen = _plan(user_id, [v.id for v in vehicles], account)
    _check_restrictions(chosen, account)
    if not account:
        # Core bulk deletion bypasses ORM flush events; retain remote tombstones.
        from app.services.calendar_outbox import models, enqueue
        for kind, model in models().items():
            for entry in model.query.filter(model.id.in_(chosen.get(model.__tablename__, set()))):
                enqueue(user, kind, entry, 'delete')
    operation_id, seen = uuid.uuid4().hex, set()
    for attachment in Attachment.query.filter(Attachment.id.in_(chosen['attachments'])):
        # Publishing changes no content: it gives a saved upload the name this cleanup will look for.
        attachment_files.publish_staged(attachment.filepath)
        queue_file(operation_id, 'attachments', attachment.filepath, seen)
    for vehicle in vehicles:
        queue_vehicle_photo(operation_id, vehicle.photo, seen)
    if account:
        for backup in Backup.query.filter(Backup.id.in_(chosen['backups'])):
            queue_file(operation_id, 'backups', backup.filepath, seen)
        # Retention trims records and files separately, so an archive can outlive its record.
        _queue_folder(operation_id, 'backups', str(user_id), seen)
        for value in [user.avatar, *(user.preferences or {}).get('avatar_history', [])]:
            queue_file(operation_id, 'uploads', value, seen)
        # Include superseded avatars no longer in the bounded history list.
        _queue_folder(operation_id, 'uploads', f'avatars/{user_id}', seen)
        db.session.add(DeletionTask(operation_id=operation_id, kind='redis_user', payload={
            'user_id': user_id, 'email': user.email.lower(),
        }))
        if backup_mirror.mirror_root() is not None:
            db.session.add(DeletionTask(operation_id=operation_id, kind=MIRROR_ACCOUNT_TASK,
                                        payload={'user_id': user_id,
                                                 'destination': backup_mirror.known_destination()}))
        for name in ('blocked_ips', 'blocked_devices'):
            table = _table(name)
            # Keep the instance block effective, but erase the deleted target's
            # email and descriptive PII. Actor-only links are simply detached.
            db.session.execute(update(table).where(or_(table.c.target_user_id == user_id,
                table.c.target_email == user.email)).values(target_user_id=None, target_email=None,
                    reason=None, unblock_reason=None))
            for column in ('blocked_by_id', 'unblocked_by_id'):
                db.session.execute(update(table).where(table.c[column] == user_id).values({column: None}))
        # Insert the success audit in THIS transaction, without the deleted PII.
        from app.models import ActivityLog
        for log in ActivityLog.query.filter(ActivityLog.user_id != user_id):
            data = log.extra_data or {}
            if any(data.get(key) == user_id for key in ('created_user_id', 'target_user_id', 'deleted_user_id')):
                log.description = 'Account administration event (deleted account)'
                log.extra_data = {key: value for key, value in data.items() if key not in (
                    'created_user_id', 'target_user_id', 'deleted_user_id', 'deleted_email', 'target_email')}
        db.session.add(ActivityLog(user_id=actor_id, event_type='user_deleted', event_category='admin',
                                   description='Account permanently deleted', success=True))
    else:
        from app.models import ReportShare
        dashboard_layout.clear_favourite(user, vehicle_id)
        for share in ReportShare.query.filter_by(user_id=user_id):
            if share.vehicle_ids and set(share.vehicle_ids).intersection(chosen['vehicles']):
                share.revoked = True
    # Flush the outbox/audit before issuing ordered Core deletes. Joined-table
    # subclasses must be removed before entries; policy documents after policies,
    # and before the reminders and to-dos they may belong to.
    db.session.flush()
    order = ('statement_matches', 'statement_transactions', 'statement_batches', 'appointment_expenses', 'appointment_tasks', 'appointments', 'tread_readings', 'tire_fitments', 'tires', 'tire_sets', 'notification_logs', 'due_dismissals',
             'inspection_results', 'tax_entries', 'insurance_policies', 'attachments', 'reminders', 'todos', 'fuel_entries', 'service_entries', 'repair_entries', 'parking_entries',
             'consumable_entries', 'charging_entries', 'electric_reviews', 'entries', 'vehicles',
             'backup_schedules', 'backups', 'push_subscriptions', 'email_consent_logs',
             'activity_logs', 'user_sessions', 'passkeys', 'report_shares', 'mutation_operations', 'import_identities', 'import_batches', 'calendar_outbox', 'scheduled_effects', 'users')
    for name in order:
        if chosen.get(name):
            table = _table(name)
            db.session.execute(delete(table).where(table.c.id.in_(chosen[name])))
    db.session.commit()
    db.session.expire_all()
    return operation_id


class _SurvivingReferences:
    """Every file a surviving record names, read once per exclusive cleanup pass (FIX-128).

    The pass holds the exclusive lease, so no record changes meanwhile; reading attachments,
    backups, photos, thumbnails and avatars again for every file repeated the same scan.
    A historical duplicate path must not erase another surviving record.
    """

    def __init__(self, session):
        from app.services.vehicle_photos import thumbnail_references

        values = [('attachments', value) for value in session.execute(select(Attachment.filepath)).scalars()]
        values.extend(('backups', value) for value in session.execute(select(Backup.filepath)).scalars())
        self.thumbnails = set()
        for photo in session.scalars(select(Vehicle.photo).where(Vehicle.photo.is_not(None))):
            # Variants have no database column: the photo names them.
            self.thumbnails.update(thumbnail_references(photo).values())
            values.append(('uploads', photo))
        for avatar, preferences in session.execute(select(User.avatar, User.preferences)):
            values.extend(('uploads', value) for value in [avatar, *(preferences or {}).get('avatar_history', [])])
        self.paths = set()
        for namespace, value in values:
            if not value:
                continue
            # Operators can configure overlapping storage roots: compare actual paths across categories.
            with contextlib.suppress(DeletionConflict):  # A malformed record cannot name a safe path.
                self.paths.add(safe_path(namespace, relative_path(namespace, value)).resolve())

    def name(self, storage, relative):
        from app.services.vehicle_photos import THUMBNAIL_FOLDER_NAME

        target = safe_path(storage, relative).resolve()
        # Check the actual destination even when an overlapping attachment or backup root supplied the task.
        is_thumbnail = target.parent == storage_roots()['uploads'].resolve() / THUMBNAIL_FOLDER_NAME
        if is_thumbnail and f'/uploads/{THUMBNAIL_FOLDER_NAME}/{target.name}' in self.thumbnails:
            return True
        return target in self.paths


def _remove_file(references, payload):
    storage, relative = payload['storage'], payload['path']
    if not storage_roots()[storage].is_dir():
        raise OSError('Media storage is unavailable')
    path = safe_path(storage, relative)
    if references.name(storage, relative):
        return  # Still owned: retain the shared file, retire this cleanup request.
    if not path.exists():
        # A crash/failure can happen after unlink but before the directory fsync.
        # Persist absence before retiring that task, including on this retry.
        if path.parent.is_dir():
            sync_dir(path.parent)
        return
    if not path.is_file() or digest(path) != payload['sha256']:
        raise DeletionConflict('File changed since deletion; operator review required.')
    path.unlink()
    sync_dir(path.parent)


def _require_account_gone(session, user_id):
    if session.get(User, user_id) is not None:
        raise DeletionConflict('Account identifier reused; operator review required.')


def _remove_mirrored_account(session, payload):
    user_id = payload['user_id']
    _require_account_gone(session, user_id)
    # The mirror job copies back whatever the local folder still holds, so those files go first.
    if any(path.is_file() for path in safe_path('backups', str(user_id)).rglob('*')):
        raise DeletionConflict('Local backups of the deleted account are still pending removal')
    backup_mirror.remove_mirrored_account(user_id, payload['destination'])


def _remove_redis_user(session, payload):
    from app import redis_client
    user_id = payload['user_id']
    _require_account_gone(session, user_id)
    if redis_client is None:
        if current_app.config.get('REDIS_URL') not in (None, '', 'memory://'):
            raise RuntimeError('Redis unavailable')
        return
    # SCAN stays bounded and every pattern is scoped to this former account.
    for pattern in (f'session:{user_id}:*',):
        for key in redis_client.scan_iter(match=pattern, count=100):
            redis_client.delete(key)
    redis_client.delete(f'known_devices:{user_id}', f'known_locations:{user_id}', f'2fa_pending:{user_id}')
    # A new owner can register the same email while cleanup was pending.
    if not session.execute(select(User.id).where(User.email == payload['email'])).first():
        redis_client.delete(f'failed_login:{payload["email"]}', f'lockout:{payload["email"]}',
                            f'security_answer_attempts:{payload["email"]}')


def cleanup_pending(operation_id=None, limit=100):
    """Retry committed tasks only. Failure retains the task; missing files succeed."""
    with activity_guard(exclusive=True):
        with Session(db.engine) as session:
            # A deleted account's mirror copies wait for its local files: see _remove_mirrored_account.
            statement = select(DeletionTask).order_by(
                DeletionTask.attempts, DeletionTask.kind.in_(MIRROR_TASKS),
                DeletionTask.created_at, DeletionTask.id).limit(limit)
            if operation_id:
                statement = statement.where(DeletionTask.operation_id == operation_id)
            tasks = session.execute(statement).scalars().all()
            completed = 0
            references = None
            for task in tasks:
                try:
                    if task.kind == 'file':
                        references = references or _SurvivingReferences(session)
                        _remove_file(references, task.payload)
                    elif task.kind == 'redis_user':
                        _remove_redis_user(session, task.payload)
                    elif task.kind == MIRROR_ACCOUNT_TASK:
                        _remove_mirrored_account(session, task.payload)
                    elif task.kind == UNBOUND_MIRROR_ACCOUNT_TASK:
                        raise backup_mirror.MirrorDestinationUnknown()
                    else:
                        raise DeletionConflict('Unknown cleanup task kind')
                except Exception as exc:
                    task.attempts += 1
                    task.last_error = type(exc).__name__
                    current_app.logger.warning('Deletion cleanup task %s remains pending (%s)', task.id, task.last_error)
                else:
                    session.delete(task)
                    completed += 1
                session.commit()
            remaining = select(db.func.count()).select_from(DeletionTask)
            if operation_id:
                remaining = remaining.where(DeletionTask.operation_id == operation_id)
            return {'completed': completed, 'pending': session.execute(remaining).scalar_one()}


def finish_cleanup(operation_id):
    """Post-commit errors must never misreport the relational deletion as failed."""
    try:
        result = cleanup_pending(operation_id)
        return {'state': 'pending' if result['pending'] else 'completed', **result}
    except Exception:
        current_app.logger.exception('Committed deletion cleanup will be retried')
        return {'state': 'pending'}


def cleanup_is_pending():
    # A connection of its own, closed at once. Asked through the job's session it would open that
    # session's transaction, which holds the job's row; the cleanup works in another session that
    # then waits for that row for ever (seen on PostgreSQL).
    with db.engine.connect() as connection:
        return connection.execute(select(DeletionTask.id).limit(1)).first() is not None


def scheduled_cleanup(app):
    """The scheduled retry. The scheduler runs it under the exclusive lease when cleanup is pending.

    It used to ask for that lease itself, inside the shared one every job holds; a lease is never
    upgraded, so the request was refused, the refusal was swallowed, and the job reported success
    without having tried anything (FIX-127).
    """
    with app.app_context():
        if not cleanup_is_pending():
            return
        try:
            cleanup_pending()
        except Exception:
            app.logger.exception('Deletion cleanup deferred')


def init_deletion_cleanup(app):
    @app.cli.command('cleanup-deleted-files')
    @click.option('--limit', type=click.IntRange(1, 10000), default=100)
    def cleanup_command(limit):
        """Retry committed file/account cleanup; pending tasks cause a nonzero exit."""
        try:
            result = cleanup_pending(limit=limit)
        except Exception as exc:
            raise click.ClickException('Cleanup unavailable; check application logs and restore status.') from exc
        click.echo(f"Completed: {result['completed']}; pending: {result['pending']}")
        if result['pending']:
            raise click.ClickException('Cleanup remains pending. Check storage/Redis availability and retry.')
