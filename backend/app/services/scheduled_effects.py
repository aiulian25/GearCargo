"""Commit scheduled transport intents with their domain changes, then deliver.

The reminder dispatcher retains GC-021's own per-channel receipt protocol.
Other scheduled push/email and external backup work uses this encrypted outbox.
"""
from datetime import timedelta
import hashlib
import json
from pathlib import Path

from sqlalchemy import select, update, or_

from app import db
from app.models.job_run import ScheduledEffect
from app.services.scheduler_ownership import active_run, database_now, insert_for, item_failures
from app.utils.encryption import encrypt_field, decrypt_field


RETRY_NEEDED_MESSAGE = 'Scheduled external delivery requires retry'
ARCHIVE_GONE_MESSAGE = 'This backup was removed or replaced before it was copied to the external destination'
ARCHIVE_DIGEST_FIELD = 'sha256'

def effect_identity(kind, user_id, key):
    return hashlib.sha256(json.dumps([kind, user_id, key], sort_keys=True).encode()).hexdigest()


def generation_recorded(user_id, key):
    """A successor made by this occurrence must not become its next input."""
    run = active_run.get()
    if not run:
        return False
    return db.session.connection().execute(select(ScheduledEffect.id).where(
        ScheduledEffect.job_name == run.name, ScheduledEffect.occurrence_at == run.occurrence,
        ScheduledEffect.effect_key == effect_identity('generation', user_id, key))).first() is not None


def enqueue_effect(kind, user_id, key, payload):
    run = active_run.get()
    if not run or run.name == 'scheduled_deliveries':
        return False
    run.lock.check()
    connection = db.session.connection()
    now = database_now(connection)
    effect_key = effect_identity(kind, user_id, key)
    receipt = kind == 'generation'
    connection.execute(insert_for(connection, ScheduledEffect.__table__).values(
        user_id=user_id, job_name=run.name, occurrence_at=run.occurrence, effect_key=effect_key,
        kind=kind, payload=None if receipt else encrypt_field(json.dumps(payload)),
        status='recorded' if receipt else 'pending', attempts=0,
        next_attempt_at=now, created_at=now, completed_at=now if receipt else None).on_conflict_do_nothing(
            index_elements=['job_name', 'occurrence_at', 'effect_key']))
    return True


DOCUMENT_EXPIRY_TYPE = 'document_expiry'


def current_document_expiry(payload, user):
    """The queued document reminder as it should read now, or None when its deadline no longer applies.

    A reminder queued before the date was cleared, renewed or the file deleted was sent with its old
    text (FIX-226). The document must still exist, belong to the account, carry the date the reminder
    was made for (a reminder queued before the date was recorded takes the current date) and be
    within the reminder window; the remaining days are counted again at delivery.
    """
    from app import db
    from app.models import Attachment, Vehicle
    from app.services import DOCUMENT_EXPIRY_HORIZON_DAYS, document_expiry_text
    from app.utils.timeutils import utc_today
    data = payload.get('data') or {}
    attachment = db.session.get(Attachment, data.get('attachment_id'))
    if attachment is None or attachment.user_id != user.id or attachment.expires_at is None:
        return None
    queued_for = data.get('expires_at')
    if queued_for and queued_for != attachment.expires_at.isoformat():
        return None
    days_left = (attachment.expires_at - utc_today()).days
    if days_left > DOCUMENT_EXPIRY_HORIZON_DAYS:
        return None
    vehicle = db.session.get(Vehicle, attachment.vehicle_id) if attachment.vehicle_id else None
    return {**payload, 'body': document_expiry_text(attachment, vehicle, days_left)}


def current_wear_alert(payload, user):
    """A queued wear warning as it should read now, or None when the part is no longer due (FIX-253)."""
    from app import db
    from app.models import ConsumableEntry, Vehicle
    from app.services import wear_text
    consumable = db.session.get(ConsumableEntry, (payload.get('data') or {}).get('consumable_id'))
    if consumable is None or consumable.user_id != user.id:
        return None
    vehicle = db.session.get(Vehicle, consumable.vehicle_id)
    wear = consumable.wear_estimate(current_mileage=vehicle.current_mileage if vehicle else None)
    if wear.get('status') != 'replace':
        return None
    return {**payload, 'body': wear_text(wear.get('wear_percent'))}


def current_warranty_alert(payload, user):
    """A queued warranty warning as it should read now, or None when the warranty is no longer about to lapse (FIX-253)."""
    from app import db
    from app.models import Vehicle
    from app.services import WARRANTY_HORIZON_DAYS, warranty_sources, warranty_text
    from app.services.warranty import compute_item
    from app.utils.timeutils import utc_today
    data = payload.get('data') or {}
    model = warranty_sources().get(data.get('source_type'))
    entry = db.session.get(model, data.get('entry_id')) if model else None
    if entry is None or entry.user_id != user.id:
        return None
    vehicle = db.session.get(Vehicle, entry.vehicle_id)
    item = compute_item(entry, data['source_type'], current_mileage=vehicle.current_mileage if vehicle else None, today=utc_today())
    if not item or not item['in_force'] or item['days_left'] is None or not 0 <= item['days_left'] <= WARRANTY_HORIZON_DAYS:
        return None
    return {**payload, 'body': warranty_text(item)}


# Alerts whose source is checked again when they are delivered, by the `type` in their data.
CURRENT_ALERT_CHECKS = {
    DOCUMENT_EXPIRY_TYPE: current_document_expiry,
    'consumable_due': current_wear_alert,
    'warranty_expiry': current_warranty_alert,
}


def deliver(effect, payload, user):
    if effect.kind == 'push':
        from app.routes.push import send_push_to_user
        if user.alerts_paused:
            return None
        vehicle_id = (payload.get('data') or {}).get('vehicle_id')
        if vehicle_id:
            from app.models import Vehicle
            if not Vehicle.query.filter_by(id=vehicle_id, user_id=user.id, archived=False).first():
                return None
        recheck = CURRENT_ALERT_CHECKS.get((payload.get('data') or {}).get('type'))
        if recheck:
            payload = recheck(payload, user)
            if payload is None:
                return None
        return send_push_to_user(user.id, **payload) > 0
    if effect.kind == 'email':
        from app.services.email_service import EmailService, link_domain_for
        if not user.receives_email_alerts or user.get_effective_notification_email() != payload['to']:
            return None
        preference = {'send_daily_alerts': 'daily_alerts_enabled', 'send_weekly_reports': 'weekly_report_enabled',
                      'send_monthly_reports': 'monthly_report_enabled'}.get(effect.job_name)
        if preference and not getattr(user, preference):
            return None
        # Messages queued before FIX-142 carry no link domain; every message takes the account's current one.
        return EmailService.send_email(**{**payload, 'link_domain': link_domain_for(user)})
    if effect.kind == 'backup':
        from app.models import Backup, BackupSchedule
        from app.routes.backup import enabled_external_destinations, send_to_all_external_destinations
        backup = db.session.get(Backup, payload['backup_id'])
        schedule = db.session.get(BackupSchedule, payload['schedule_id'])
        if not backup or not schedule or backup.user_id != user.id or schedule.user_id != user.id:
            return None
        # The last destination may have been removed or switched off since this
        # was queued. Nothing is left to send, so the archive is not even read.
        # The last destination may have been removed or switched off since this
        # was queued. Nothing is left to send, so the archive is not even read.
        nothing_to_send = not enabled_external_destinations(schedule)
        archive = None if nothing_to_send else _queued_archive(backup, payload)
        if archive is None and not nothing_to_send:
            backup.error_message = ARCHIVE_GONE_MESSAGE
            return None
        errors = [] if nothing_to_send else send_to_all_external_destinations(
            archive, schedule, filename=backup.filename)[1]
        if errors:
            backup.error_message = RETRY_NEEDED_MESSAGE
            return False
        if backup.error_message == RETRY_NEEDED_MESSAGE:
            backup.error_message = None
        return None if nothing_to_send else True
    raise ValueError('Unsupported scheduled delivery')


def _queued_archive(backup, payload):
    """The bytes of the backup this delivery was queued for, or None when they are no longer stored.

    FIX-238: the file was read by name at dispatch, so a backup deleted and replaced by an upload of
    the same name went to the destination in its place. A delivery queued before the digest was
    recorded can only be held to the size in its history row.
    """
    archive = Path(backup.filepath)
    if not archive.parent.is_dir():
        raise OSError('Backup storage is unavailable')
    if not archive.is_file():
        return None
    content = archive.read_bytes()
    queued_digest = payload.get(ARCHIVE_DIGEST_FIELD)
    is_queued_archive = (hashlib.sha256(content).hexdigest() == queued_digest if queued_digest
                         else len(content) == backup.file_size)
    return content if is_queued_archive else None


def announce_exhausted(effect):
    """A push or email that gave up is only a missed message. A backup that never left the server is not."""
    if effect.kind != 'backup':
        return
    from app.services.backup_notices import notify_external_copy_failed
    notify_external_copy_failed(effect.user_id)


def process_scheduled_effects(app):
    from app.models import User
    from app.services.restore_transaction import guarded_app_context
    with guarded_app_context(app):
        now = database_now(db.session.connection())
        eligible = or_(ScheduledEffect.status.in_(['pending', 'retry']),
            (ScheduledEffect.status == 'sending') & (ScheduledEffect.lease_until <= now))
        ids = db.session.query(ScheduledEffect.id).filter(eligible,
            ScheduledEffect.next_attempt_at <= now).order_by(ScheduledEffect.next_attempt_at, ScheduledEffect.id).limit(50).all()
        db.session.commit()
        for (effect_id,) in ids:
            effect = db.session.get(ScheduledEffect, effect_id)
            if not effect:
                continue
            if effect.attempts >= 8:
                effect.status = 'failed'
                effect.last_error = 'delivery_retry_exhausted'
                effect.lease_until = None
                db.session.commit()
                announce_exhausted(effect)
                continue
            effect.status = 'sending'
            effect.attempts += 1
            effect.lease_until = database_now(db.session.connection()) + timedelta(minutes=2)
            db.session.commit()
            try:
                user = db.session.get(User, effect.user_id)
                # A transport that refuses this item logs an error; the item's own retry count records it.
                with item_failures():
                    accepted = deliver(effect, json.loads(decrypt_field(effect.payload)), user) if user and user.is_active else None
            except Exception:
                db.session.rollback()
                effect = db.session.get(ScheduledEffect, effect_id)
                if not effect:
                    continue
                accepted = False
            now = database_now(db.session.connection())
            effect.lease_until = None
            if accepted is None or accepted:
                effect.status = 'cancelled' if accepted is None else 'sent'
                effect.completed_at = now
                effect.payload = None
                effect.last_error = None
            else:
                effect.status = 'failed' if effect.attempts >= 8 else 'retry'
                effect.next_attempt_at = now + timedelta(minutes=min(60, 2 ** min(effect.attempts - 1, 6)))
                effect.last_error = 'transport_unavailable'
            db.session.commit()
            if effect.status == 'failed':
                announce_exhausted(effect)


def delivery_status():
    from sqlalchemy import func
    return dict(db.session.query(ScheduledEffect.status, func.count(ScheduledEffect.id))
                .group_by(ScheduledEffect.status).all())


def register_delivery_cli(app):
    import click

    @app.cli.command('scheduler-retry-deliveries')
    def retry():
        """Retry failed deliveries; acknowledged effects are never replayed."""
        count = db.session.execute(update(ScheduledEffect).where(ScheduledEffect.status.in_(['retry', 'failed']))
            .values(status='pending', attempts=0, next_attempt_at=database_now(db.session.connection()), last_error=None)).rowcount
        db.session.commit()
        click.echo(f'Queued {count} scheduled deliveries.')
