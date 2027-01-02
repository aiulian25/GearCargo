"""One logical push/email per date-or-mileage occurrence, with retryable claims.

An explicit reschedule or snooze starts a new delivery cycle. A transport's
positive acknowledgement means accepted, not read. A crash after acceptance
but before recording it can still cause a retry; SMTP has no idempotency key.
"""
from copy import deepcopy
from datetime import timedelta, timezone
import hashlib
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import update

from app import db
from app.models import DueDismissal, Reminder, Todo, User
from app.services.maintenance_reminders import begin_schedule_write
from app.services.restore_transaction import guarded_app_context
from app.services.scheduler_ownership import item_failures
from app.services.vehicle_archive import active_vehicle_condition
from app.utils.timeutils import naive_utc, utc_naive_now
from app.utils.reminder_routes import reminder_path

CHANNELS = ('push', 'email')
LEASE = timedelta(minutes=30)


def task_occurrence_key(due_date):
    return hashlib.sha256(due_date.isoformat().encode()).hexdigest()


def occurrence_key(reminder):
    if isinstance(reminder, Todo):
        return task_occurrence_key(reminder.due_date) if reminder.due_date else None
    snooze = naive_utc(reminder.snoozed_until)
    fields = (reminder.due_date.isoformat() if reminder.due_date else '',
              str(reminder.due_mileage) if reminder.due_mileage is not None else '',
              snooze.isoformat() if snooze else '')
    return hashlib.sha256('|'.join(fields).encode()).hexdigest()


def delivery_state(reminder):
    key = occurrence_key(reminder)
    stored = reminder.notification_state
    if isinstance(stored, dict) and stored.get('occurrence') == key and isinstance(stored.get('channels'), dict):
        return deepcopy(stored)
    channels = {}
    # Old backups, like the schema migration, cannot prove which channel sent.
    # Do not reinterpret an unknown old attempt as a fresh unsent occurrence.
    if isinstance(reminder, Reminder) and not stored and (reminder.last_notified_at or reminder.mileage_notified):
        channels = {channel: {'status': 'legacy_unknown'} for channel in CHANNELS}
    return {'version': 1, 'occurrence': key, 'channels': channels}


def _today(user, now):
    try:
        zone = ZoneInfo(user.timezone or 'UTC')
    except (ZoneInfoNotFoundError, ValueError):
        zone = timezone.utc
    return now.replace(tzinfo=timezone.utc).astimezone(zone).date()


def eligibility(reminder, user, now, trigger):
    if (not user or not user.is_active or user.alerts_paused
            or reminder.completed or reminder.user_id != user.id
            or (reminder.vehicle and (reminder.vehicle.archived or reminder.vehicle.user_id != user.id))):
        return False
    if isinstance(reminder, Todo):
        if (trigger != 'date' or not reminder.reminder_enabled or not reminder.due_date
                or reminder.due_date > _today(user, now) or (reminder.vehicle_id and not reminder.vehicle)):
            return False
        return not db.session.query(DueDismissal.id).filter_by(
            user_id=user.id, kind='todo', ref_id=reminder.id, due_date=reminder.due_date).first()
    if reminder.dismissed:
        return False
    snooze = naive_utc(reminder.snoozed_until)
    if snooze and snooze > now:
        return False
    if reminder.reminder_type == 'workshop_preparation':
        from app.models import Appointment
        appointment = Appointment.query.filter_by(preparation_reminder_id=reminder.id, user_id=user.id).first()
        return bool(trigger != 'mileage' and appointment and appointment.status == 'confirmed' and not appointment.dropoff_at and snooze and now >= snooze)
    if trigger == 'mileage':
        vehicle = reminder.vehicle
        return bool(vehicle and vehicle.user_id == user.id and vehicle.current_mileage is not None
                    and reminder.due_mileage is not None and vehicle.current_mileage >= reminder.due_mileage)
    today = _today(user, now)
    return reminder.due_date is not None and (reminder.due_date - today).days <= max(0, reminder.notify_days_before or 0)


def channel_enabled(reminder, user, channel, app):
    task = isinstance(reminder, Todo)
    if channel == 'push':
        return task or reminder.notify_push
    return ((task or reminder.notify_email) and user.notifications_enabled and user.email_reminder_alerts
            and app.config.get('MAIL_ENABLED'))


def save_state(reminder, state, **values):
    """Portable atomic claim on SQLite/Postgres, including competing job workers."""
    model = type(reminder)
    if model is Todo:
        # Delivery bookkeeping must not invalidate a user's queued cancellation.
        # Compare the prior channel state under a short lock, in addition to the
        # task revision. Release it before invoking either transport.
        begin_schedule_write()
        previous = db.session.execute(db.select(Todo.notification_state).where(
            Todo.id == reminder.id, Todo.revision == reminder.revision).with_for_update()).one_or_none()
        if previous is None or previous[0] != reminder.notification_state:
            db.session.rollback()
            return False
        values['updated_at'] = Todo.updated_at
    else:
        values['revision'] = Reminder.revision + 1
    changed = db.session.execute(update(model).where(
        model.id == reminder.id, model.revision == reminder.revision).values(
            notification_state=state, **values),
        execution_options={'synchronize_session': False}).rowcount
    db.session.commit()
    return changed == 1


def _can_attempt(previous, now):
    if previous.get('status') in ('sent', 'legacy_unknown'):
        return False
    if previous.get('status') == 'sending' and (naive_utc(previous.get('lease_until')) or now) > now:
        return False
    return (naive_utc(previous.get('next_attempt_at')) or now) <= now


def claim(reminder_id, channel, trigger, now, app, model=Reminder):
    for _ in range(10):
        reminder = db.session.get(model, reminder_id, populate_existing=True)
        if not reminder:
            return None
        state = delivery_state(reminder)
        previous = state['channels'].get(channel, {})
        if not isinstance(previous, dict):
            previous = {}
        if not _can_attempt(previous, now):
            return None
        user = db.session.get(User, reminder.user_id, populate_existing=True)
        if not eligibility(reminder, user, now, trigger) or not channel_enabled(reminder, user, channel, app):
            return None
        token = str(uuid4())
        attempts = previous.get('attempts', 0)
        attempts = attempts if isinstance(attempts, int) and 0 <= attempts < 1000000 else 0
        state['channels'][channel] = {'status': 'sending', 'claim': token,
            'attempts': attempts + 1, 'attempted_at': now.isoformat(), 'lease_until': (now + LEASE).isoformat()}
        if save_state(reminder, state):
            return state['occurrence'], token
    return None


def finish(reminder_id, channel, claimed, accepted, now, model=Reminder):
    for _ in range(10):
        reminder = db.session.get(model, reminder_id, populate_existing=True)
        if not reminder:
            return
        state = delivery_state(reminder)
        outcome = state['channels'].get(channel, {})
        if state['occurrence'] != claimed[0] or outcome.get('claim') != claimed[1]:
            return
        outcome.pop('claim', None)
        outcome.pop('lease_until', None)
        outcome['status'] = 'sent' if accepted else 'retry'
        updates = {}
        if accepted:
            outcome['sent_at'] = now.isoformat()
            if model is Reminder:
                updates['last_notified_at'] = now
                if eligibility(reminder, db.session.get(User, reminder.user_id), now, 'mileage'):
                    updates['mileage_notified'] = True
        else:
            minutes = min(1440, 15 * 2 ** min(outcome['attempts'] - 1, 7))
            outcome['next_attempt_at'] = (now + timedelta(minutes=minutes)).isoformat()
        if save_state(reminder, state, **updates):
            return


def send(reminder, user, channel, trigger):
    task = isinstance(reminder, Todo)
    if channel == 'push':
        from app.routes.push import send_push_to_user
        if task:
            url = f'/vehicles/{reminder.vehicle_id}/todo/add?edit={reminder.id}' if reminder.vehicle_id else '/vehicles'
            return send_push_to_user(user.id, reminder.title, f'Due on {reminder.due_date.isoformat()}',
                data={'type': 'todo_reminder', 'todo_id': reminder.id,
                      'vehicle_id': reminder.vehicle_id, 'url': url}, tag=f'todo-{reminder.id}') > 0
        body = reminder.description or ('Odometer threshold reached' if trigger == 'mileage' else 'This reminder is due soon or overdue')
        if trigger == 'mileage' and reminder.vehicle:
            body += f' — {reminder.due_mileage:,} {reminder.vehicle.distance_unit or "km"}'
        if reminder.vehicle:
            body += f' ({reminder.vehicle.name})'
        return send_push_to_user(user.id, f'Reminder: {reminder.title}', body,
            data={'type': 'reminder_mileage' if trigger == 'mileage' else 'reminder',
                  'reminder_id': reminder.id, 'vehicle_id': reminder.vehicle_id,
                  'url': reminder_path(reminder.id)}, tag=f'reminder-{reminder.id}') > 0
    from app.services.email_service import EmailService
    subtitle = (f'Odometer threshold: {reminder.due_mileage:,} {reminder.vehicle.distance_unit or "km"}'
                if trigger == 'mileage' else f'Due on {reminder.due_date.isoformat()}')
    return EmailService.send_alert_notification(user, [{'title': reminder.title, 'subtitle': subtitle,
        'details': None if task else reminder.description, 'vehicle': reminder.vehicle.name if reminder.vehicle else None,
        'severity': 'warning', 'due_date': reminder.due_date.isoformat() if reminder.due_date else None}], 'reminder') is True


def _candidates(trigger, now):
    for (ident,) in db.session.query(Reminder.id).filter(active_vehicle_condition(Reminder),
            Reminder.completed.is_(False), Reminder.dismissed.is_(False)).all():
        yield Reminder, ident
    if trigger != 'date':
        return
    # Date-only tasks share the existing job. Bound the working set even
    # when a garage has years of history. Recheck in the user's zone later.
    query = db.session.query(Todo.id, Todo.notification_state).filter(active_vehicle_condition(Todo), Todo.completed.is_(False),
        Todo.reminder_enabled.is_(True), Todo.due_date <= now.date() + timedelta(days=1))
    last = 0
    while batch := query.filter(Todo.id > last).order_by(Todo.id).limit(200).all():
        for ident, state in batch:
            # Completed deliveries and backoff windows need no per-task reads.
            channels = (state or {}).get('channels', {})
            if any(_can_attempt(channels.get(channel, {}), now) for channel in CHANNELS):
                yield Todo, ident
        last = batch[-1].id


def dispatch_reminders(app, trigger):
    with guarded_app_context(app):
        now = utc_naive_now()
        for model, reminder_id in _candidates(trigger, now):
            for channel in CHANNELS:
                claimed = None
                try:
                    claimed = claim(reminder_id, channel, trigger, now, app, model)
                    if not claimed:
                        continue
                    reminder = db.session.get(model, reminder_id, populate_existing=True)
                    if not reminder:
                        continue
                    state = delivery_state(reminder)
                    if (state['occurrence'] != claimed[0]
                            or state['channels'].get(channel, {}).get('claim') != claimed[1]):
                        continue
                    user = db.session.get(User, reminder.user_id, populate_existing=True) if reminder else None
                    # Preferences/snooze may have changed while acquiring the claim.
                    # A channel that refuses this reminder logs an error; its receipt keeps the retry (FIX-252).
                    with item_failures():
                        accepted = bool(reminder and eligibility(reminder, user, now, trigger)
                                        and channel_enabled(reminder, user, channel, app)
                                        and send(reminder, user, channel, trigger))
                except Exception:
                    db.session.rollback()
                    app.logger.warning('%s %s %s delivery failed; eligible attempts remain retryable',
                                       model.__name__, reminder_id, channel)
                    if not claimed:
                        continue
                    accepted = False
                finish(reminder_id, channel, claimed, accepted, now, model)
