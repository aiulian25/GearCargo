"""Task estimates and reminder choices belong to the task across upgrades and restores."""
from copy import deepcopy
from datetime import date, datetime
from decimal import Decimal
from hashlib import sha256
from io import BytesIO

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import inspect, text
from sqlalchemy.exc import IntegrityError

from app import db
from app.models import ImportIdentity, InspectionResult, Todo
from app.routes.backup import gather_user_data, import_backup_data
from app.services import check_due_reminders
from app.services.backup_schema import USER_BACKUP_VERSION, BackupSchemaError, prepare_backup
from app.services.import_identity import ImportConflict
from tests.test_backup_full_roundtrip import make_target
from tests.test_backup_inspections import _migration, _task_history


def test_task_upgrade_preserves_links_and_requires_safe_downgrade(user):
    migration = _migration('f04c_task_options')
    task = _task_history(user)
    successor = Todo(user_id=user.id, vehicle_id=task.vehicle_id, title='Next', completed_from_id=task.id)
    db.session.add(successor)
    db.session.commit()
    previous_id, next_id = task.id, successor.id
    db.session.remove()
    with db.engine.begin() as connection:
        if connection.dialect.name == 'sqlite':
            connection.exec_driver_sql('PRAGMA foreign_keys=ON')
        migration.op = Operations(MigrationContext.configure(connection))
        migration.downgrade()
        additions = {'estimate_amount', 'estimate_currency', 'reminder_enabled', 'notification_state'}
        assert not additions.intersection(c['name'] for c in inspect(connection).get_columns('todos'))
        migration.upgrade()
        assert {c['name'] for c in inspect(connection).get_columns('todos')} == set(inspect(Todo).columns.keys())
        assert connection.scalar(text('SELECT count(*) FROM todos WHERE estimate_amount IS NULL '
            'AND estimate_currency IS NULL AND NOT reminder_enabled AND notification_state IS NULL')) == 2
        assert connection.scalar(text('SELECT todo_id FROM inspection_results WHERE todo_id IS NOT NULL')) == previous_id
        assert connection.scalar(text('SELECT completed_from_id FROM todos WHERE id=:id'), {'id': next_id}) == previous_id

        def change(assignment):
            connection.execute(text(f'UPDATE todos SET {assignment} WHERE id=:id'), {'id': next_id})

        for invalid in ("estimate_amount=0", "estimate_currency='GBP'", "estimate_amount=-1, estimate_currency='GBP'",
                        "reminder_enabled=true"):
            with pytest.raises(IntegrityError), connection.begin_nested():
                change(invalid)
        for values in ("estimate_amount=0, estimate_currency='RON'", "due_date='2026-03-27', reminder_enabled=true",
                       "notification_state='{}'"):
            with connection.begin_nested() as savepoint:
                change(values)
                with pytest.raises(RuntimeError, match='backup'):
                    migration.downgrade()
                savepoint.rollback()


def _options(user):
    task = _task_history(user)
    task.estimate_amount = Decimal('125.70')
    task.estimate_currency = 'RON'
    task.reminder_enabled = True
    task.notification_state = {
        'version': 1, 'occurrence': sha256(b'2026-01-01').hexdigest(),
        'channels': {
            'push': dict(status='sent', attempts=2, attempted_at='2026-01-01T10:00:00', sent_at='2026-01-01T10:00:01'),
            'email': dict(status='sending', attempts=1, attempted_at='2026-01-01T10:00:00',
                          claim='12345678-abcd-4321-abcd-123456789012', lease_until='2026-01-01T10:30:00'),
        },
    }
    successor = Todo(user_id=user.id, vehicle_id=task.vehicle_id, title='Next', due_date=date(2026, 2, 1),
                     completed_from_id=task.id, estimate_amount=Decimal('0.00'), estimate_currency='GBP',
                     reminder_enabled=False, notification_state={
                         'version': 1, 'occurrence': sha256(b'2026-02-01').hexdigest(),
                         'channels': {'email': dict(status='retry', attempts=1, attempted_at='2026-02-01T10:00:00',
                                                    next_attempt_at='2026-02-01T10:15:00')}})
    db.session.add(successor)
    db.session.commit()
    return task, successor


@pytest.mark.parametrize('mode', ['merge', 'replace'])
@pytest.mark.parametrize('kind', ['json', 'zip'])
def test_inspection_estimate_and_delivery_roundtrip_and_replay(client, user, auth_headers, mode, kind):
    task, successor = _options(user)
    exported = client.post('/api/backup/export', json={'format': kind}, headers=auth_headers(user.id))
    assert exported.status_code == 200, exported.json
    target = make_target()

    def restore():
        response = client.post('/api/backup/import', headers=auth_headers(target.id), data={
            'file': (BytesIO(exported.data), 'tasks.' + kind), 'merge_mode': mode})
        assert response.status_code == 200, response.json
        return response.json['imported']

    assert restore()['todos'] == 2
    rows = Todo.query.filter_by(user_id=target.id)
    original = rows.filter_by(completed=True).one()
    following = rows.filter_by(completed=False).one()
    assert InspectionResult.query.filter_by(user_id=target.id, todo_id=original.id).one().vehicle_id == original.vehicle_id
    assert original.id != task.id and following.completed_from_id == original.id
    assert original.estimate_amount == Decimal('125.70') and original.estimate_currency == 'RON'
    assert original.reminder_enabled and original.notification_state == task.notification_state
    assert 'notification_state' not in original.to_dict()
    assert following.estimate_amount == 0 and following.to_dict()['estimate_amount'] == '0.00'
    assert following.estimate_currency == 'GBP' and not following.reminder_enabled
    assert following.notification_state == successor.notification_state
    # A stale snapshot must not re-enable a reminder turned off after restore.
    original.reminder_enabled = False
    db.session.commit()
    assert restore()['exact_repeats'] == 8 and rows.count() == 2
    db.session.refresh(original)
    assert not original.reminder_enabled and original.notification_state == task.notification_state


def test_restored_partial_delivery_retries_only_unsent_task_channel(app, user, monkeypatch):
    task, _ = _options(user)
    task.mark_incomplete()
    user.timezone = 'UTC'
    user.notifications_enabled = user.email_reminder_alerts = True
    db.session.commit()
    archive = gather_user_data(user, False)
    user.alerts_paused = True  # Dispatch only for the destination account.
    target = make_target()
    import_backup_data(target, archive)
    db.session.commit()
    restored = Todo.query.filter_by(user_id=target.id, reminder_enabled=True).one()
    sent = deepcopy(restored.notification_state['channels']['push'])
    calls = []
    monkeypatch.setitem(app.config, 'MAIL_ENABLED', True)
    monkeypatch.setattr('app.routes.push.send_push_to_user', lambda *a, **kw: calls.append('push') or 1)
    monkeypatch.setattr('app.services.email_service.EmailService.send_alert_notification',
                        lambda *a, **kw: calls.append('email') or True)
    now = datetime(2026, 1, 1, 10, 20)
    monkeypatch.setattr('app.services.reminder_delivery.utc_naive_now', lambda: now)
    check_due_reminders(app)
    assert not calls  # The email's original delivery lease is still held.
    now = datetime(2026, 1, 1, 10, 31)
    check_due_reminders(app)
    assert calls == ['email']
    # Replaying the stale archive must not erase the successful retry.
    imported, *_ = import_backup_data(target, archive)
    db.session.commit()
    assert imported['exact_repeats'] == 8
    check_due_reminders(app)
    assert calls == ['email']
    db.session.refresh(restored)
    channels = restored.notification_state['channels']
    assert channels['push'] == sent
    assert channels['email']['status'] == 'sent' and channels['email']['attempts'] == 2
    prepare_backup(gather_user_data(target, False))


@pytest.mark.parametrize('mode', ['merge', 'replace'])
def test_older_backup_and_provenance_never_enable_reminders_or_invent_estimates(user, mode):
    _task_history(user)
    current = gather_user_data(user, False)
    assert current['version'] == USER_BACKUP_VERSION
    old = deepcopy(current)
    old['version'] = '4.11'
    additions = ('estimate_amount', 'estimate_currency', 'reminder_enabled', 'notification_state')
    for field in additions:
        del old['todos'][0][field]
    target = make_target()
    imported, *_ = import_backup_data(target, old, mode)
    db.session.commit()
    assert imported['todos'] == 1
    copy = Todo.query.filter_by(user_id=target.id).one()
    assert not copy.reminder_enabled and copy.notification_state is None
    assert copy.estimate_amount is copy.estimate_currency is None
    assert InspectionResult.query.filter_by(user_id=target.id, todo_id=copy.id).one().vehicle_id == copy.vehicle_id
    identity = ImportIdentity.query.filter_by(user_id=target.id, entity_kind='todos').one()
    identity.source_payload = {k: v for k, v in identity.source_payload.items() if k not in additions}
    db.session.commit()
    replay, *_ = import_backup_data(target, current, mode)
    db.session.commit()
    assert replay['exact_repeats'] == 7
    for changes in ({'estimate_amount': '0.00', 'estimate_currency': 'GBP'}, {'reminder_enabled': True}):
        changed = deepcopy(current)
        changed['todos'][0].update(changes)
        with pytest.raises(ImportConflict):
            import_backup_data(target, changed, mode)
        with pytest.raises(BackupSchemaError, match='4.12'):
            prepare_backup({**changed, 'version': '4.11'})


def test_task_options_preflight_rejects_bad_money_dates_and_delivery_state(user):
    _options(user)
    archive = gather_user_data(user, False)
    row = archive['todos'][0]
    assert row['estimate_amount'] == '125.70'
    state = row['notification_state']
    for changes in (
        dict(estimate_amount=None), dict(estimate_currency=None), dict(estimate_amount='-0.01'),
        dict(estimate_amount='0.001'), dict(estimate_amount='10000000000'), dict(estimate_amount=True),
        dict(estimate_currency='gbp'), dict(estimate_currency='ZZZ'), dict(reminder_enabled='false'),
        dict(reminder_enabled=None), dict(due_date=None), dict(due_date='2026-01-05'),
        dict(notification_state=[]), dict(notification_state={'version': 1}),
        dict(notification_state=dict(state, channels={'other': {}})),
        dict(notification_state=dict(state, channels={'email': dict(state['channels']['email'], lease_until='bad')})),
        dict(notification_state=dict(state, channels={'push': dict(state['channels']['push'], status='unknown')})),
    ):
        data = deepcopy(archive)
        data['todos'][0].update(changes)
        with pytest.raises(BackupSchemaError) as exc:
            prepare_backup(data)
        assert exc.value.issue['path'].startswith('todos')
    for field in ('estimate_amount', 'estimate_currency', 'notification_state', 'reminder_enabled'):
        data = deepcopy(archive)
        del data['todos'][0][field]
        with pytest.raises(BackupSchemaError):
            prepare_backup(data)
