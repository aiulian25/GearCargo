"""
GearCargo - Background Task Scheduler Service
"""

from app.services.restore_transaction import guarded_app_context
from app.services.vehicle_archive import active_vehicle_condition
import logging
from datetime import datetime, date, timedelta, timezone
from app.utils.timeutils import utc_naive_now, utc_today
from flask_apscheduler import APScheduler

scheduler = APScheduler()
APSCHEDULER_LOGGER_NAME = 'apscheduler'


def init_scheduler(app):
    """Start polling durable cursors only in the designated scheduler process."""
    if app.config.get('PROCESS_ROLE') != 'scheduler':
        raise RuntimeError('Scheduler must run in the scheduler process role')
    # APScheduler logs every cursor poll at INFO. Keep its warnings and errors;
    # LOG_LEVEL=DEBUG still shows the polls and stricter levels already hide them.
    if logging.getLogger().getEffectiveLevel() == logging.INFO:
        logging.getLogger(APSCHEDULER_LOGGER_NAME).setLevel(logging.WARNING)
    from app.services.scheduler_registry import job_definitions
    from app.services.scheduler_ownership import run_due_job
    definitions = job_definitions(app)
    app.config.setdefault('SCHEDULER_EXECUTORS', {'default': {'type': 'threadpool', 'max_workers': 4}})
    scheduler.init_app(app)
    for name in definitions:
        scheduler.add_job(id=name, func=run_due_job, trigger='interval', seconds=15,
            args=[app, name], replace_existing=True, coalesce=True,
            misfire_grace_time=60, max_instances=1)
    scheduler.start()
    app.logger.info('Dedicated scheduler started with durable job ownership')


def check_due_reminders(app):
    """Dispatch eligible reminder occurrences with per-channel retry/dedup."""
    from app.services.reminder_delivery import dispatch_reminders
    dispatch_reminders(app, 'date')
    _check_mileage_reminders(app)


def _check_mileage_reminders(app):
    """Mileage uses the same occurrence, preferences and delivery state as dates."""
    from app.services.reminder_delivery import dispatch_reminders
    dispatch_reminders(app, 'mileage')


def check_consumables_due(app):
    """Push a once-only notification when a consumable first reaches 'replace' wear.

    Uses the ConsumableEntry.replace_notified boolean as a sentinel so we never
    push twice for the same item. Wear is the
    conservative MAX of mileage- and time-based progress (see wear_estimate), so
    this also fires for time-expired parts, not just odometer-driven ones.
    """
    with guarded_app_context(app):
        from app.models import Vehicle, ConsumableEntry
        from app import db
        from sqlalchemy import func

        # Only items not yet notified, on the user's non-archived vehicles.
        consumables = (
            ConsumableEntry.query.join(Vehicle)
            .filter(
                Vehicle.archived == False,  # noqa: E712
                db.or_(
                    ConsumableEntry.replace_notified.is_(None),
                    ConsumableEntry.replace_notified == False,  # noqa: E712
                ),
            )
            .all()
        )

        # F43 — supersede map: newest same-type entry per vehicle. A replaced
        # consumable (a fresh same-type entry) must not push for the old row.
        latest_cons = {
            (vid, ctype): mx
            for vid, ctype, mx in db.session.query(
                ConsumableEntry.vehicle_id, ConsumableEntry.consumable_type,
                func.max(func.coalesce(ConsumableEntry.install_date, ConsumableEntry.date)),
            ).join(Vehicle).filter(Vehicle.archived == False)  # noqa: E712
            .group_by(ConsumableEntry.vehicle_id, ConsumableEntry.consumable_type).all()
        } if consumables else {}

        notified = 0
        for c in consumables:
            vehicle = db.session.get(Vehicle, c.vehicle_id)
            if not vehicle:
                continue

            own = c.install_date or c.date
            mx = latest_cons.get((c.vehicle_id, c.consumable_type))
            if mx and own and mx > own:
                continue  # superseded by a newer same-type entry

            wear = c.wear_estimate(current_mileage=vehicle.current_mileage)
            if wear.get('status') != 'replace':
                continue  # only push on the replace crossing (not 'monitor')

            try:
                # A savepoint: a refused insert undoes this alert only, not the records before it.
                with db.session.begin_nested():
                    from app.routes.push import send_push_to_user
                    vehicle_name = vehicle.name or f"{vehicle.make or ''} {vehicle.model or ''}".strip() or 'Vehicle'
                    label = (c.consumable_type or 'part').replace('_', ' ')
                    send_push_to_user(
                        vehicle.user_id,
                        f"\U0001f527 {vehicle_name}: {label} due for replacement",
                        wear_text(wear.get('wear_percent')),
                        data={
                            'type': 'consumable_due',
                            'consumable_id': c.id,
                            'vehicle_id': vehicle.id,
                            'url': f'/vehicles/{vehicle.id}/consumables',
                        },
                        tag=f'consumable-due-{c.id}',
                    )
            except Exception as push_exc:
                app.logger.warning(
                    f'Consumable-due push failed for consumable {c.id}: {push_exc}'
                )
                continue  # not queued: the flag stays unset and the next pass tries again (FIX-251)

            # Set only with the queued alert: one commit holds both.
            c.replace_notified = True
            notified += 1

        if notified:
            db.session.commit()
            app.logger.info(f'Sent {notified} consumable-due push notifications')


WARRANTY_HORIZON_DAYS = 30


def wear_text(percent):
    return f"Estimated {percent:.0f}% worn — consider replacing soon." if percent is not None else "This part is due for replacement."


def warranty_text(item):
    return f"{item['label']} warranty expires in {item['days_left']} day(s)."


def warranty_sources():
    from app.models import ServiceEntry, RepairEntry, ConsumableEntry
    return {'service': ServiceEntry, 'repair': RepairEntry, 'consumable': ConsumableEntry}


def check_warranty_expiry(app):
    """Push a once-only notification when a warranty is within 30 days of lapsing.

    Time-based only (a mileage-limited warranty has no calendar date to alert on).
    Uses the per-model warranty_notified boolean so we never push twice for the
    same item. Mirrors check_due_reminders / check_consumables_due.
    """
    with guarded_app_context(app):
        from app.models import Vehicle
        from app.services.warranty import compute_item
        from app import db

        today = utc_today()
        specs = tuple(warranty_sources().items())

        notified = 0
        for source_type, Model in specs:
            candidates = (
                Model.query.join(Vehicle)
                .filter(
                    Vehicle.archived == False,  # noqa: E712
                    db.or_(Model.warranty_notified.is_(None),
                           Model.warranty_notified == False),  # noqa: E712
                )
                .all()
            )
            for entry in candidates:
                vehicle = db.session.get(Vehicle, entry.vehicle_id)
                if not vehicle:
                    continue
                item = compute_item(entry, source_type,
                                    current_mileage=vehicle.current_mileage, today=today)
                if not item or not item['in_force'] or item['days_left'] is None:
                    continue
                if not (0 <= item['days_left'] <= WARRANTY_HORIZON_DAYS):
                    continue

                try:
                    # A savepoint: a refused insert undoes this alert only, not the records before it.
                    with db.session.begin_nested():
                        from app.routes.push import send_push_to_user
                        vehicle_name = vehicle.name or f"{vehicle.make or ''} {vehicle.model or ''}".strip() or 'Vehicle'
                        send_push_to_user(
                            vehicle.user_id,
                            f"\U0001f6e1️ {vehicle_name}: warranty expiring soon",
                            warranty_text(item),
                            data={
                                'type': 'warranty_expiry',
                                'source_type': source_type,
                                'entry_id': entry.id,
                                'vehicle_id': vehicle.id,
                                'url': f'/vehicles/{vehicle.id}/health',
                            },
                            tag=f'warranty-{source_type}-{entry.id}',
                        )
                except Exception as push_exc:
                    app.logger.warning(
                        f'Warranty-expiry push failed for {source_type} {entry.id}: {push_exc}'
                    )
                    continue  # not queued: the flag stays unset and the next pass tries again (FIX-251)

                entry.warranty_notified = True
                notified += 1

        if notified:
            db.session.commit()
            app.logger.info(f'Sent {notified} warranty-expiry push notifications')


DOCUMENT_EXPIRY_HORIZON_DAYS = 14


def document_expiry_text(attachment, vehicle, days_left):
    label = attachment.original_filename or attachment.filename or attachment.category or 'Document'
    where = f' ({vehicle.name})' if vehicle and vehicle.name else ''
    if days_left >= 0:
        return f'{label}{where} expires in {days_left} day(s).'
    return f'{label}{where} expired {abs(days_left)} day(s) ago.'


def check_document_expiry(app):
    """Push a once-only notification when a document is within 14 days of expiry.

    F42 — the Attachment.expires_at / expiry_notified columns and the due-feed
    'document' kind already existed; this closes the loop with a scheduled push,
    mirroring check_warranty_expiry / check_consumables_due. The sentinel is
    re-armed in the attachments PUT whenever expires_at changes, so a renewed
    document can notify again.
    """
    with guarded_app_context(app):
        from app.models import Attachment, Vehicle
        from app import db

        today = utc_today()
        cutoff = today + timedelta(days=DOCUMENT_EXPIRY_HORIZON_DAYS)

        candidates = (
            Attachment.query
            .filter(
                Attachment.expires_at.isnot(None),
                Attachment.expires_at <= cutoff,
                db.or_(Attachment.expiry_notified.is_(None),
                       Attachment.expiry_notified == False),  # noqa: E712
            )
            .all()
        )

        notified = 0
        for att in candidates:
            days_left = (att.expires_at - today).days
            vehicle = db.session.get(Vehicle, att.vehicle_id) if att.vehicle_id else None
            # A document on an archived vehicle is not actionable.
            if vehicle is not None and vehicle.archived:
                continue
            try:
                # A savepoint: a refused insert undoes this alert only, not the records before it.
                with db.session.begin_nested():
                    from app.routes.push import send_push_to_user
                    body = document_expiry_text(att, vehicle, days_left)
                    send_push_to_user(
                        att.user_id,
                        "\U0001f4c4 Document expiring soon",
                        body,
                        data={
                            'type': 'document_expiry',
                            'attachment_id': att.id,
                            # The deadline this reminder is about; delivery checks it is still the one (FIX-226).
                            'expires_at': att.expires_at.isoformat(),
                            'vehicle_id': att.vehicle_id,
                            # The vehicle's documents with this file open; /documents was no route (FIX-066).
                            'url': (f'/vehicles/{att.vehicle_id}/search?open={att.id}'
                                    if att.vehicle_id else '/settings'),
                        },
                        tag=f'doc-expiry-{att.id}',
                    )
            except Exception as push_exc:
                app.logger.warning(
                    f'Document-expiry push failed for attachment {att.id}: {push_exc}'
                )
                continue  # not queued: the flag stays unset and the next pass tries again (FIX-251)

            att.expiry_notified = True
            notified += 1

        if notified:
            db.session.commit()
            app.logger.info(f'Sent {notified} document-expiry push notifications')


def process_auto_renew_insurance(app):
    """Roll an expired auto_renew insurance policy forward into its next term (F6).

    For each active policy that has passed its end_date with auto_renew=True, clone
    it into a new period (dates rolled forward by the same term length), mark the
    old one 'expired', link the successor via renewed_from_id, and push a
    "renewed — confirm premium" notification. Idempotent: skips if a successor
    already exists (renewed_from_id) so re-runs never duplicate.
    """
    with guarded_app_context(app):
        from datetime import timedelta as _td
        from app.models import Vehicle, InsurancePolicy
        from app import db

        today = utc_today()

        expired = InsurancePolicy.query.filter(
            active_vehicle_condition(InsurancePolicy),
            InsurancePolicy.auto_renew == True,   # noqa: E712
            InsurancePolicy.status == 'active',
            InsurancePolicy.end_date < today,
        ).all()
        if not expired:
            return

        # Preload policy ids that already have a successor (dedup, 1 query).
        already = {
            p.renewed_from_id
            for p in InsurancePolicy.query.filter(
                InsurancePolicy.renewed_from_id.isnot(None)
            ).all()
        }

        renewed = 0
        for old in expired:
            from app.services.scheduled_effects import generation_recorded, enqueue_effect
            if generation_recorded(old.user_id, f'insurance:{old.id}'):
                continue
            if old.id in already:
                # A successor exists but the old policy is still 'active' — settle
                # its status so it isn't reconsidered every run.
                old.status = 'expired'
                continue

            term_days = (old.end_date - old.start_date).days
            if term_days < 1:
                # end_date <= start_date (bad import data). Rolling this forward
                # produces a successor that expires the day it starts, which is
                # picked up by the next run — one junk policy and one "renewed"
                # push per day, forever. Settle it instead; a real one-day
                # policy has term_days == 1 and still renews.
                app.logger.warning(
                    f'Insurance policy {old.id} has a non-positive term '
                    f'({term_days} days); not auto-renewing.'
                )
                old.status = 'expired'
                continue

            new_start = old.end_date + _td(days=1)
            new_end = new_start + _td(days=term_days)

            successor = InsurancePolicy(
                user_id=old.user_id,
                vehicle_id=old.vehicle_id,
                policy_number=old.policy_number,
                provider=old.provider,
                policy_type=old.policy_type,
                coverage_amount=old.coverage_amount,
                deductible=old.deductible,
                coverage_details=old.coverage_details,
                premium=old.premium,
                payment_frequency=old.payment_frequency,
                currency=old.currency,
                start_date=new_start,
                end_date=new_end,
                agent_name=old.agent_name,
                agent_phone=old.agent_phone,
                agent_email=old.agent_email,
                claims_phone=old.claims_phone,
                document_attachment_id=old.document_attachment_id,
                status='active',
                auto_renew=True,          # keep renewing in future terms
                renewed_from_id=old.id,
                notes=old.notes,
            )
            db.session.add(successor)
            db.session.flush()            # get successor.id for the push link
            enqueue_effect('generation', old.user_id, f'insurance:{successor.id}', {})
            old.status = 'expired'
            already.add(old.id)
            renewed += 1

            try:
                from app.routes.push import send_push_to_user
                vehicle = db.session.get(Vehicle, old.vehicle_id)
                vehicle_name = (vehicle.name if vehicle and vehicle.name else 'your vehicle')
                send_push_to_user(
                    old.user_id,
                    f"\U0001f504 Insurance renewed: {old.provider}",
                    f"{vehicle_name}'s policy was auto-renewed. Please confirm the premium and details.",
                    data={
                        'type': 'insurance_renewed',
                        'policy_id': successor.id,
                        'vehicle_id': old.vehicle_id,
                        'url': f'/vehicles/{old.vehicle_id}/expenses',
                    },
                    tag=f'insurance-renew-{successor.id}',
                )
            except Exception as push_exc:
                app.logger.warning(
                    f'Insurance-renewal push failed for policy {old.id}: {push_exc}'
                )

        db.session.commit()
        if renewed:
            app.logger.info(f'Auto-renewed {renewed} insurance policies')


def process_due_services(app):
    """Auto-create a maintenance Reminder when a service's next_due_date arrives
    or the odometer passes next_due_mileage (F5).

    Idempotent: dedups on Reminder.source_service_id, so each service yields at
    most one auto-reminder. Non-destructive: the service's next_due_* fields are
    left intact (the reminder links back via source_service_id). Notification is
    handled by the existing check_due_reminders pipeline, since the created
    reminder is due today/past — no separate push here (avoids double-notify).
    """
    with guarded_app_context(app):
        from sqlalchemy import func
        from app.models import Vehicle, ServiceEntry, Reminder
        from app import db
        from app.services.maintenance_reminders import begin_schedule_write, reconcile_vehicle

        today = utc_today()
        begin_schedule_write()
        has_pointer = db.or_(ServiceEntry.next_due_date.isnot(None), ServiceEntry.next_due_mileage.isnot(None))
        # Share the vehicle lock with interactive saves, in stable order.
        # Recheck the actual links after waiting for concurrent transactions.
        pending = db.select(Reminder.vehicle_id).where(
            db.or_(Reminder.maintenance_component.isnot(None), Reminder.source_service_id.isnot(None)),
            Reminder.completed.is_(False), Reminder.dismissed.is_(False))
        targets = db.session.query(
            Vehicle.id, Vehicle.user_id, Vehicle.archived, Vehicle.current_mileage, Vehicle.distance_unit,
        ).filter(
            Vehicle.archived.is_(False),
            db.or_(Vehicle.id.in_(pending),
                   Vehicle.id.in_(db.select(ServiceEntry.vehicle_id).where(has_pointer))),
        ).order_by(Vehicle.id).with_for_update(key_share=True).all()
        vehicles = {v.id: v for v in targets}
        if not vehicles:
            db.session.commit()
            return
        # Future appointments may now be past services. Only vehicles with
        # selections need history matching, including links added after save.
        for vid, in db.session.query(Reminder.vehicle_id).filter(
                Reminder.maintenance_component.isnot(None)).distinct():
            if vid in vehicles:
                reconcile_vehicle(vehicles[vid], today)
        db.session.flush()

        services = (
            ServiceEntry.query.join(Vehicle)
            .filter(
                Vehicle.archived == False,  # noqa: E712
                ServiceEntry.user_id == Vehicle.user_id, has_pointer,
            )
            .all()
        )

        # Latest service date per (vehicle, service_type): a next-due pointer is
        # SUPERSEDED once a newer service of the same type was logged (the job
        # was done and the newer entry carries the current pointer). Without
        # this, every historical entry's stale pointer materializes an overdue
        # reminder ("MOT" x7 on the dashboard).
        latest_by_type = {
            (vid, stype): mx
            for vid, stype, mx in db.session.query(
                ServiceEntry.vehicle_id, ServiceEntry.service_type,
                func.max(ServiceEntry.date),
            ).group_by(ServiceEntry.vehicle_id, ServiceEntry.service_type).all()
        }

        def _superseded(svc):
            mx = latest_by_type.get((svc.vehicle_id, svc.service_type))
            return bool(mx and svc.date and mx > svc.date)

        # Cleanup: dismiss previously auto-created reminders whose source
        # service has since been superseded (stops stale nagging on existing
        # installs; dismissed reminders are excluded from feed + notifications).
        stale_reminders = Reminder.query.filter(
            active_vehicle_condition(Reminder),
            Reminder.maintenance_component.is_(None),
            Reminder.source_service_id.isnot(None),
            Reminder.completed == False,   # noqa: E712
            Reminder.dismissed == False,   # noqa: E712
        ).all()
        cleaned = 0
        if stale_reminders:
            src_map = {
                s.id: s
                for s in ServiceEntry.query.filter(
                    ServiceEntry.id.in_([r.source_service_id for r in stale_reminders])
                ).all()
            }
            for r in stale_reminders:
                src = src_map.get(r.source_service_id)
                if (src and src.vehicle_id in vehicles and src.user_id == r.user_id
                        and r.vehicle_id in (None, src.vehicle_id) and _superseded(src)):
                    r.dismissed = True
                    cleaned += 1
        # Closed and manually edited selections also consume the pointer.
        already = set(db.session.query(Reminder.user_id, Reminder.vehicle_id, Reminder.source_service_id)
                      .filter(Reminder.source_service_id.isnot(None)))

        created = 0
        for svc in services:
            if (svc.user_id, svc.vehicle_id, svc.id) in already or _superseded(svc):
                continue
            vehicle = vehicles.get(svc.vehicle_id)
            if not vehicle:
                continue

            date_due = svc.next_due_date is not None and svc.next_due_date <= today
            mileage_due = (
                svc.next_due_mileage is not None
                and vehicle.current_mileage is not None
                and vehicle.current_mileage >= svc.next_due_mileage
            )
            if not (date_due or mileage_due):
                continue

            # Label from the service's own data (minimal fallback if it has none).
            if (svc.title or '').strip():
                label = svc.title.strip()
            elif (svc.service_type or '').strip():
                label = svc.service_type.replace('_', ' ').strip().capitalize()
            else:
                label = 'Service'
            # Due today/past so the standard reminder pipeline notifies it.
            due_date = svc.next_due_date if (date_due and svc.next_due_date) else today

            reminder = Reminder(
                user_id=svc.user_id,
                vehicle_id=svc.vehicle_id,
                title=label[:255],
                reminder_type='maintenance',
                priority='medium',
                due_date=due_date,
                due_mileage=svc.next_due_mileage,
                source_service_id=svc.id,
            )
            db.session.add(reminder)
            created += 1

        db.session.commit()
        if cleaned:
            app.logger.info(f'Dismissed {cleaned} superseded auto-created service reminders')
        if created:
            app.logger.info(f'Auto-created {created} maintenance reminders from due services')


# Everything a person chooses on a reminder. Two rows are the same reminder only if all of it agrees.
SAME_REMINDER_FIELDS = (
    'user_id', 'vehicle_id', 'due_date', 'due_mileage', 'description', 'reminder_type', 'priority',
    'recurring', 'frequency', 'frequency_value', 'recurrence_end', 'repeat_mileage',
    'notify_days_before', 'notify_email', 'notify_push', 'calendar_sync', 'snoozed_until',
)


def dedupe_duplicate_reminders(app):
    """Self-heal: collapse EXACT duplicate active reminders.

    The pre-fix LubeLog importer created reminders without any deduplication
    (unlike the ZIP restore), so re-running an import multiplied every reminder
    — e.g. three identical "MOT" rows per due date. Keeps the OLDEST of the rows
    that agree on the title and on every field in SAME_REMINDER_FIELDS, and
    dismisses the extras (non-destructive). A reminder that differs in a note,
    a schedule or a notification choice, or that is linked to a service, an
    earlier occurrence, a calendar event or a document, is somebody's own
    reminder and is left alone. Idempotent; runs as a startup self-heal.
    """
    with guarded_app_context(app):
        from app.models import Reminder
        from app import db

        rows = Reminder.query.filter(
            active_vehicle_condition(Reminder),
            Reminder.maintenance_component.is_(None),
            Reminder.source_service_id.is_(None),
            Reminder.completed_from_id.is_(None),
            Reminder.external_calendar_id.is_(None),
            ~Reminder.documents.any(),
            Reminder.completed == False,   # noqa: E712
            Reminder.dismissed == False,   # noqa: E712
        ).order_by(Reminder.id.asc()).all()

        seen = set()
        dismissed = 0
        for r in rows:
            key = ((r.title or '').strip().casefold(), *(getattr(r, field) for field in SAME_REMINDER_FIELDS))
            if key in seen:
                r.dismissed = True
                dismissed += 1
            else:
                seen.add(key)

        if dismissed:
            db.session.commit()
            app.logger.info(f'Dismissed {dismissed} exact-duplicate reminders (self-heal)')


def cleanup_old_data(app):
    """Clean up old data (logs, expired sessions, etc.)."""
    with guarded_app_context(app):
        from app.models import NotificationLog, UserSession
        from app import db

        # Delete old notification logs (older than 90 days)
        cutoff = datetime.now(timezone.utc) - timedelta(days=90)

        deleted_logs = NotificationLog.query.filter(
            NotificationLog.created_at < cutoff
        ).delete()

        # Backup history follows each person's own retention settings
        # (services.backup_retention), never this fixed age.

        # S01: purge expired or revoked session rows (the durable Redis-fallback
        # table). absolute_expires_at / revoked_at are stored as naive UTC, so we
        # compare against a naive-UTC now.
        now_naive = utc_naive_now()
        deleted_sessions = UserSession.query.filter(
            db.or_(
                UserSession.absolute_expires_at < now_naive,
                UserSession.revoked.is_(True),
            )
        ).delete(synchronize_session=False)

        db.session.commit()
        app.logger.info(
            f'Cleanup: deleted {deleted_logs} logs, '
            f'{deleted_sessions} expired/revoked sessions'
        )


def process_scheduled_backups(app):
    """Process scheduled backups with weekly, monthly, and quarterly frequencies."""
    with guarded_app_context(app):
        from app.models import BackupSchedule, Backup, User
        from app.routes.backup import create_backup_zip, save_backup_to_disk
        from app.services.backup_schema import entry_count
        from app.services import backup_encryption as backup_crypto
        from app import db
        import os
        
        now = datetime.now(timezone.utc)
        current_hour = now.hour
        
        # Get schedules that should run this hour — lock each row so only ONE
        # worker processes it (prevents duplicate backups with multi-worker gunicorn).
        # with_for_update(skip_locked=True) skips rows already being processed by
        # another worker, ensuring exactly-once execution per schedule.
        schedules = BackupSchedule.query.filter(
            BackupSchedule.enabled == True,
            BackupSchedule.hour == current_hour
        ).with_for_update(skip_locked=True).all()
        
        for schedule in schedules:
            # The same rule that predicts next_run_at: a day past the end of a
            # shorter month runs on that month's last day.
            should_run = schedule.is_due_on(now.date())

            # Check if already ran today
            if should_run and schedule.last_run_at:
                if schedule.last_run_at.date() == now.date():
                    should_run = False
            
            if should_run:
                # L8: reset per iteration BEFORE the try so a failure before these
                # are assigned can't NameError (first iteration) or silently mutate
                # the PREVIOUS iteration's objects (later iterations) inside except.
                backup = None
                user = None
                zip_buffer = None
                try:
                    user = db.session.get(User, schedule.user_id)
                    if not user:
                        continue
                    
                    # Create backup record
                    backup = Backup(
                        user_id=schedule.user_id,
                        backup_type='scheduled',
                        format='zip',
                        status='in_progress',
                        started_at=now,
                    )
                    db.session.add(backup)
                    db.session.flush()
                    
                    include_attachments = getattr(schedule, 'include_attachments', True)
                    
                    passphrase = backup_crypto.schedule_passphrase(schedule)
                    # Use shared backup function (includes dedup, vehicle photos, todos)
                    zip_buffer, export_data = create_backup_zip(user, include_attachments)
                    zip_buffer = backup_crypto.protect_stream(zip_buffer, passphrase)
                    backup.encrypted = passphrase is not None
                    
                    # Save to disk
                    filename, filepath, file_size = save_backup_to_disk(user, zip_buffer, include_attachments)
                    
                    # Update backup record
                    backup.filename = filename
                    backup.filepath = filepath
                    backup.file_size = file_size
                    backup.vehicles_count = len(export_data['vehicles'])
                    backup.entries_count = entry_count(export_data)
                    backup.reminders_count = len(export_data['reminders'])
                    backup.attachments_count = len(export_data.get('attachments', []))
                    backup.status = 'completed'
                    backup.completed_at = datetime.now(timezone.utc)
                    
                    # Record external delivery with the archive and schedule. A
                    # retry uses the same persisted file instead of producing a
                    # second archive or losing the upload after a process crash.
                    # A schedule with no enabled destination only saves locally:
                    # it asks for no transfer, so nothing can fail or retry.
                    from app.services.restore_transaction import digest
                    from app.services.scheduled_effects import ARCHIVE_DIGEST_FIELD, enqueue_effect
                    from app.routes.backup import enabled_external_destinations, send_to_all_external_destinations
                    sends_externally = bool(enabled_external_destinations(schedule))
                    # The digest ties the delivery to these bytes, whatever is stored under the name later.
                    queued = sends_externally and enqueue_effect('backup', user.id, schedule.id,
                        {'backup_id': backup.id, 'schedule_id': schedule.id, ARCHIVE_DIGEST_FIELD: digest(filepath)})
                    if sends_externally and not queued:
                        try:
                            zip_buffer.seek(0)
                            _, external_errors = send_to_all_external_destinations(zip_buffer.read(), schedule, filename=filename)
                            if external_errors:
                                joined_errors = '; '.join(external_errors)
                                backup.error_message = f"External upload failed: {joined_errors}"
                        except Exception as ext_error:
                            backup.error_message = f"External upload failed: {str(ext_error)}"

                    # Update schedule
                    schedule.last_run_at = now
                    schedule.last_status = 'completed'
                    schedule.last_error = None
                    schedule.calculate_next_run()
                    
                    # Cleanup old backups
                    from app.services.backup_retention import apply_retention
                    apply_retention(user.id, schedule.max_backups, schedule.retention_days, os.path.dirname(filepath))
                    
                    # Send notification if enabled
                    if schedule.notify_on_success:
                        send_backup_notification(user, backup, 'success', app)
                    
                    app.logger.info(f'Scheduled backup completed for user {user.id}: {filename}')
                    
                except Exception as e:
                    # `backup is not None` (not truthiness) to match the `user`
                    # guard below and make the per-iteration reset intent explicit.
                    if backup is not None:
                        backup.status = 'failed'
                        backup.error_message = str(e)
                        backup.completed_at = datetime.now(timezone.utc)
                    
                    schedule.last_status = 'failed'
                    schedule.last_error = str(e)

                    # L8: guard against a failure that occurred before `user` was
                    # assigned (would otherwise pass None / a stale user).
                    if schedule.notify_on_failure and user is not None:
                        send_backup_notification(user, None, 'failure', app, str(e))
                    
                    # WARNING, not ERROR: an ERROR marks the whole job failed, and after five attempts no
                    # account is backed up any more. This account's failure is in its history and its notice.
                    app.logger.warning(f'Scheduled backup failed for user {schedule.user_id}: {e}')
                finally:
                    if zip_buffer is not None:
                        zip_buffer.close()
        
        db.session.commit()


def send_backup_notification(user, backup, status, app, error_message=None):
    """Send backup completion notification."""
    try:
        from app.routes.push import send_push_to_user
        
        if status == 'success':
            title = 'Backup Completed'
            body = 'Your scheduled backup has completed successfully.'
            if backup:
                body += f' Size: {format_size(backup.file_size)}'
        else:
            title = 'Backup Failed'
            body = 'Your scheduled backup failed.'
            if error_message:
                body += f' Error: {error_message[:100]}'
        
        send_push_to_user(
            user.id,
            title,
            body,
            data={
                'type': 'backup',
                'status': status,
                'url': '/settings'
            },
            tag='backup-notification'
        )
    except Exception as e:
        # WARNING for the same reason: a notice that cannot be sent must not stop the backups of every account.
        app.logger.warning(f'Failed to send backup notification: {e}')


def format_size(size):
    """Format file size."""
    if not size:
        return '0 B'
    for unit in ['B', 'KB', 'MB', 'GB']:
        if size < 1024:
            return f"{size:.1f} {unit}"
        size /= 1024
    return f"{size:.1f} TB"


# ============================================================
# EMAIL NOTIFICATION JOBS
# ============================================================

DIGEST_SEVERITY_ORDER = ('urgent', 'warning', 'info')
# Items due within two weeks set the heading; later ones do so only when nothing is that close.
DIGEST_PRESSING = ('urgent', 'warning')


WEEKLY_ALERTS_PER_TYPE = 3
WEEKLY_ALERTS_SHOWN = 5


def _daily_digest(alerts_by_category):
    """(alerts with the most pressing first, heading category) for one account's daily e-mail.

    The categories arrive in heading precedence: the first one holding a
    pressing item names the e-mail, or the first non-empty one when none is pressing.
    """
    from app.services.email_service import without_repeated_reminders
    alerts_by_category = without_repeated_reminders(alerts_by_category)
    alerts = sorted((alert for _, found in alerts_by_category for alert in found),
                    key=lambda alert: DIGEST_SEVERITY_ORDER.index(alert['severity']))
    if not alerts:
        return [], None
    pressing = [category for category, found in alerts_by_category
                if any(alert['severity'] in DIGEST_PRESSING for alert in found)]
    present = [category for category, found in alerts_by_category if found]
    return alerts, (pressing or present)[0]


def send_daily_email_alerts(app):
    """Send daily email alerts for insurance, tax, service due dates."""
    with guarded_app_context(app):
        if not app.config.get('MAIL_ENABLED'):
            app.logger.info('Email not enabled, skipping daily alerts')
            return
        
        from app.models import User
        from app.services.email_service import (
            EmailService, get_insurance_alerts, get_tax_alerts,
            get_service_alerts, get_reminder_alerts
        )

        # Get all users with email notifications enabled
        users = User.query.filter(
            User.is_active == True,
            User.notifications_enabled == True,
            User.alerts_paused == False
        ).all()

        sent_count = 0

        for user in users:
            try:
                # Skip users who opted out of the daily digest
                if not getattr(user, 'daily_alerts_enabled', True):
                    continue

                days_before = user.alert_days_before or 14

                # Collect alerts per category based on user preferences
                insurance_alerts = get_insurance_alerts(user.id, days_before) if user.email_insurance_alerts else []
                tax_alerts = get_tax_alerts(user.id, days_before) if user.email_tax_alerts else []
                service_alerts = get_service_alerts(user.id, days_before) if user.email_service_alerts else []
                reminder_alerts = get_reminder_alerts(user.id, days_before) if user.email_reminder_alerts else []

                # The chosen window and categories decide what is included.
                # Severity only orders the items and picks the heading.
                alerts, alert_type = _daily_digest((
                    ('insurance', insurance_alerts), ('tax', tax_alerts),
                    ('service', service_alerts), ('reminder', reminder_alerts)))

                if alerts and EmailService.send_alert_notification(user, alerts, alert_type):
                    sent_count += 1

            except Exception as e:
                app.logger.error(f'Failed to send daily alerts to user {user.id}: {e}')

        from app import db
        db.session.commit()
        app.logger.info(f'Daily alerts: accepted for {sent_count} users')


def send_weekly_reports(app):
    """Send weekly summary reports to users who opted in."""
    with guarded_app_context(app):
        if not app.config.get('MAIL_ENABLED'):
            return
        
        from app.models import User
        from app import db
        from app.services.email_service import (
            EmailService, get_user_weekly_summary, get_all_alerts_for_user, without_repeated_reminders
        )
        
        users = User.query.filter(
            User.is_active == True,
            User.weekly_report_enabled == True
        ).all()
        
        sent_count = 0
        
        for user in users:
            try:
                summary = get_user_weekly_summary(user.id)
                all_alerts = get_all_alerts_for_user(user.id, 14)
                
                # Combine all upcoming alerts, each reminder once, before the per-type cut.
                upcoming = []
                for alert_type, alerts in without_repeated_reminders(all_alerts.items(), WEEKLY_ALERTS_PER_TYPE):
                    upcoming.extend(alerts)
                
                if EmailService.send_weekly_report(user, summary, upcoming[:WEEKLY_ALERTS_SHOWN]):
                    user.last_weekly_report = datetime.now(timezone.utc)
                    sent_count += 1
                    
            except Exception as e:
                app.logger.error(f'Failed to send weekly report to user {user.id}: {e}')
        
        db.session.commit()
        app.logger.info(f'Weekly reports: sent to {sent_count} users')


def send_monthly_reports(app):
    """Send monthly summary reports to users who opted in."""
    with guarded_app_context(app):
        if not app.config.get('MAIL_ENABLED'):
            return
        
        from app.models import User
        from app import db
        from app.services.email_service import EmailService, get_user_monthly_summary
        
        users = User.query.filter(
            User.is_active == True,
            User.monthly_report_enabled == True
        ).all()
        
        sent_count = 0
        
        # Get last month
        today = utc_today()
        if today.month == 1:
            month = 12
            year = today.year - 1
        else:
            month = today.month - 1
            year = today.year
        
        for user in users:
            try:
                summary, vehicles = get_user_monthly_summary(user.id, month, year)
                
                # Generate insights
                insights = []
                if summary and summary.get('cost_complete', True):
                    total = float(summary.get('grand_total', '0').replace(',', ''))
                    fuel = float(summary.get('fuel_total', '0').replace(',', ''))
                    
                    if total > 0:
                        fuel_pct = (fuel / total) * 100
                        insights.append(f"Fuel accounted for {fuel_pct:.0f}% of your expenses this month.")
                    
                    if len(vehicles) > 1:
                        most_expensive = max(vehicles, key=lambda v: float(v['total'].replace(',', '')))
                        insights.append(f"{most_expensive['name']} was your most expensive vehicle this month.")
                
                if EmailService.send_monthly_report(user, month, year, summary, vehicles, insights):
                    user.last_monthly_report = datetime.now(timezone.utc)
                    sent_count += 1
                    
            except Exception as e:
                app.logger.error(f'Failed to send monthly report to user {user.id}: {e}')
        
        db.session.commit()
        app.logger.info(f'Monthly reports: sent to {sent_count} users')


def refresh_fuel_prices(app):
    """Refresh fuel prices for all supported countries from live APIs.
    
    Called weekly by scheduler (Monday 10 AM) and can be triggered manually.
    """
    with guarded_app_context(app):
        from app.services.fuel_price_service import refresh_all_prices
        try:
            updated, failed = refresh_all_prices(app)
            app.logger.info(f'Fuel price refresh: {updated} countries updated, {failed} failed')
        except Exception as e:
            app.logger.error(f'Fuel price refresh job failed: {e}')


def process_recurring_tax_entries(app):
    """Auto-create new tax entries for recurring taxes whose next_due_date has passed.

    Runs daily at 6 AM. For each recurring TaxEntry where next_due_date <= today,
    creates a new entry for that payment date and advances next_due_date.
    Handles backfill (e.g. missed months) by iterating until next_due_date > today.
    """
    with guarded_app_context(app):
        from app import db
        from app.models import TaxEntry

        today = utc_today()
        created_count = 0

        # Self-heal: one recurring template per (vehicle, tax_type) series.
        _consolidate_recurring_templates(app, TaxEntry, 'tax_type')

        # Heal entries that are recurring but have next_due_date=NULL (set after creation)
        null_due = TaxEntry.query.filter(
            active_vehicle_condition(TaxEntry),
            TaxEntry.recurring == True,
            TaxEntry.next_due_date.is_(None),
        ).all()
        for entry in null_due:
            step = _recurrence_step(entry.recurrence_type)
            base = entry.date or today
            # Set to the FIRST occurrence after the entry date — process_recurring_tax_entries
            # will then backfill all missed periods and advance next_due_date to the future.
            entry.next_due_date = base + step
        if null_due:
            db.session.commit()

        _reschedule_taxes_waiting_past_their_validity(app, today)

        # Find all recurring entries that are overdue for their next occurrence
        due_entries = TaxEntry.query.filter(
            active_vehicle_condition(TaxEntry),
            TaxEntry.recurring == True,
            TaxEntry.next_due_date.isnot(None),
            TaxEntry.next_due_date <= today,
        ).all()

        for entry in due_entries:
            try:
                step = _recurrence_step(entry.recurrence_type)
                series_start = _tax_series_start(entry.date, entry.due_date, step)
                anchor, count = _series_position(series_start, entry.next_due_date, step)
                next_date = anchor + step * count
                generated_for_entry = 0
                unexamined = (None, None)

                # Iterate: create an entry for each missed period up to today
                while next_date <= today:
                    if generated_for_entry < _MAX_RECURRING_BACKFILL:
                        # Avoid duplicate: check if an entry already exists on this date
                        exists = TaxEntry.query.filter(
                            TaxEntry.vehicle_id == entry.vehicle_id,
                            TaxEntry.tax_type == entry.tax_type,
                            TaxEntry.date == next_date,
                            TaxEntry.id != entry.id,
                        ).first()

                        if not exists:
                            new_entry = TaxEntry(
                                user_id=entry.user_id,
                                vehicle_id=entry.vehicle_id,
                                date=next_date,
                                amount=entry.amount,
                                # Without this the occurrence fell back to the
                                # Entry.currency default ('EUR'), booking every
                                # non-EUR recurring tax in the wrong currency.
                                currency=entry.currency,
                                title=entry.title,
                                description=entry.description,
                                tax_type=entry.tax_type,
                                tax_year=next_date.year,
                                tax_period=entry.tax_period,
                                status='paid',
                                due_date=next_date,
                                paid_date=next_date,
                                reference_number=entry.reference_number,
                                notes=entry.notes,
                                # A generated occurrence is a plain booked payment —
                                # NOT another template. Only the original template
                                # carries recurring/next_due_date; stamping them here
                                # multiplied templates every period (one extra
                                # "Coming up" row and forecast projection per month).
                                recurring=False,
                                recurrence_type=None,
                                next_due_date=None,
                                reminder_days=entry.reminder_days,
                                insurance_policy_id=entry.insurance_policy_id,
                            )
                            db.session.add(new_entry)
                            created_count += 1
                            generated_for_entry += 1

                    else:
                        unexamined = (unexamined[0] or next_date, next_date)
                    # Always advance, even past the cap, so the series reaches the future.
                    count += 1
                    next_date = anchor + step * count

                # The walk goes oldest first, so what the cap leaves is the newest dates, and only those
                # that were never checked: no warning when nothing was left (FIX-262).
                if unexamined[0]:
                    app.logger.warning(
                        f'Recurring tax entry {entry.id} reached the backfill cap '
                        f'({_MAX_RECURRING_BACKFILL}): payments due from {unexamined[0]} to {unexamined[1]} '
                        f'were not checked or booked; add any that were paid by hand.'
                    )

                # Update the original entry's next_due_date to the next future date
                entry.next_due_date = next_date

            except Exception as e:
                app.logger.error(f'Failed to process recurring tax entry {entry.id}: {e}')

        # Unconditional: the loop also advances entry.next_due_date, and that
        # write must survive a run where every occurrence was deduped away —
        # otherwise the template stays past-due and nags forever.
        db.session.commit()

        app.logger.info(f'Recurring tax processing: created {created_count} new entries')


def _consolidate_recurring_templates(app, Model, type_attr):
    """Self-heal: collapse duplicated recurring "templates" to ONE per series.

    Historically the recurring generators stamped every GENERATED occurrence
    with ``recurring=True`` + ``next_due_date``, so each period added another
    template for the same (vehicle, type) series. Every template then surfaced
    in the "Coming up" feed and was double-counted by the F11 forecast. The
    generators now create plain booked rows, and this pass repairs existing
    data: per (vehicle_id, <type_attr>) group, keep the template advanced
    furthest (ties -> the original, lowest id) and demote the rest to
    non-recurring rows. Idempotent; runs daily + at startup.
    """
    from app import db

    rows = Model.query.filter(active_vehicle_condition(Model), Model.recurring == True).all()  # noqa: E712
    groups = {}
    for r in rows:
        groups.setdefault((r.vehicle_id, getattr(r, type_attr)), []).append(r)

    demoted = 0
    for group in groups.values():
        if len(group) < 2:
            continue
        # Max next_due_date first; among equals the lowest id (original) first.
        group.sort(key=lambda r: (r.next_due_date or date.min, -r.id), reverse=True)
        for extra in group[1:]:
            extra.recurring = False
            extra.next_due_date = None
            demoted += 1

    if demoted:
        db.session.commit()
        app.logger.info(
            f'Consolidated recurring {Model.__tablename__} templates: '
            f'demoted {demoted} duplicate template row(s)'
        )


def _end_recurring_taxes(vehicle_id, tax_type, replaced_by=None):
    """End every recurring tax of one type on a vehicle except `replaced_by`; returns the ones ended.

    One recurring tax per vehicle and type is the rule, and the tax just made recurring is
    the one that stays. Left to _consolidate_recurring_templates a day later, the series with
    the later next payment stayed, the older record on a tie, so a new plan could lose to
    the plan it replaced. The caller commits.
    """
    from app import db
    from app.models import TaxEntry

    # The caller's own unsaved changes are validated when it commits, not by this read.
    with db.session.no_autoflush:
        running = TaxEntry.query.filter(
            TaxEntry.vehicle_id == vehicle_id,
            TaxEntry.tax_type == tax_type,
            TaxEntry.recurring == True,  # noqa: E712
        ).all()

    ended = [series for series in running if series is not replaced_by]
    for series in ended:
        series.recurring = False
        series.next_due_date = None
    return ended


def _recurrence_step(recurrence_type):
    """Map a recurrence_type string to a dateutil relativedelta step.

    Shared by the recurring tax and parking generators. Defaults to monthly for
    unknown values so a misconfigured row still advances and never loops forever.
    """
    from dateutil.relativedelta import relativedelta
    return {
        'daily': relativedelta(days=1),
        'weekly': relativedelta(weeks=1),
        'monthly': relativedelta(months=1),
        'quarterly': relativedelta(months=3),
        'semi_annual': relativedelta(months=6),
        'annual': relativedelta(years=1),
    }.get(recurrence_type, relativedelta(months=1))


_SHORTEST_MONTH_DAYS = 28


def _series_position(start, next_due, step):
    """``(anchor, count)``: the series' due date is ``anchor + count * step``.

    Audit L-1: a series' dates are counted from the date it started on, never
    stepped from the previous one, so a charge on the 31st falls on the last
    day of shorter months and comes back to the 31st. A due date that drifted
    by stepping earlier (to the 28th-30th of the right month) goes back to the
    series' day; one off the series otherwise (set explicitly) is counted from
    itself.
    """
    months = step.years * 12 + step.months
    if months:
        count = ((next_due.year - start.year) * 12 + next_due.month - start.month) // months
    else:
        count = (next_due - start).days // step.days
    occurrence = start + step * count
    drifted = (months and (occurrence.year, occurrence.month) == (next_due.year, next_due.month)
               and _SHORTEST_MONTH_DAYS <= next_due.day < occurrence.day)
    if occurrence == next_due or drifted:
        return start, count
    return next_due, 0


def _first_occurrence_after(start, step, day):
    """First ``start + count * step`` (count >= 1) after ``day``, counted like _series_position."""
    count = 1
    while start + step * count <= day:
        count += 1
    return start + step * count


def _paid_by_instalments(payment_date, valid_until, step):
    """True when the validity runs more than one period past the payment: the payment was one of several."""
    return valid_until is not None and valid_until > payment_date + step


def _tax_series_start(payment_date, valid_until, step):
    """The date a recurring tax's payments are counted from.

    "Valid until" gives the series its day, and the next payment follows one period after it.
    Not for a tax paid by instalments: its next payment follows the payment. Counted from the
    validity, a monthly charge valid for a year was next due a year out and booked nothing.
    """
    if valid_until is None or _paid_by_instalments(payment_date, valid_until, step):
        return payment_date
    return valid_until


def _next_tax_payment(payment_date, valid_until, step, paid, today=None):
    """First payment of a recurring tax still to come, counted from _tax_series_start; never a missed one.

    A paid tax is due again the day its validity ends, while that day is ahead. It used to be
    one period later, which skipped the renewal: a yearly tax was next due in two years. On
    an unpaid tax "valid until" is the day that payment itself is due, so the next one stays
    a period after it. `today` defaults to the UTC day.
    """
    day = today or utc_today()
    series_start = _tax_series_start(payment_date, valid_until, step)
    due_when_validity_ends = paid and series_start > max(payment_date, day)
    if due_when_validity_ends:
        return series_start
    return _first_occurrence_after(series_start, step, day)


def _first_payment_after_recording(entry, step):
    """The first payment due after the one a tax records, or None when that cannot be told.

    Only for a tax whose validity has not ended. Paid by instalments, it is the instalment
    after the payment. Recorded as already paid, it is the day the validity ends. Marked paid
    later, or unpaid, its "valid until" may be the recorded payment's own due date.
    """
    if _paid_by_instalments(entry.date, entry.due_date, step):
        return entry.date + step
    recorded_as_paid = entry.status == entry.STATUS_PAID and entry.paid_date == entry.date
    validity_ends_after_payment = entry.due_date > entry.date
    return entry.due_date if recorded_as_paid and validity_ends_after_payment else None


def _reschedule_taxes_waiting_past_their_validity(app, today):
    """Self-heal: taxes the old rule left waiting until one period after their validity ended.

    Before _tax_series_start and _next_tax_payment every series got its first date one period
    after "valid until". While its validity has not ended, such a series has booked nothing:
    it gets the date it should have had, and the run that follows books the instalments
    missed since. A series holding any other date keeps it.
    """
    from app import db
    from app.models import TaxEntry

    waiting = TaxEntry.query.filter(
        active_vehicle_condition(TaxEntry),
        TaxEntry.recurring == True,  # noqa: E712
        TaxEntry.due_date > today,
        TaxEntry.next_due_date > TaxEntry.due_date,
    ).all()

    rescheduled = 0
    for entry in waiting:
        step = _recurrence_step(entry.recurrence_type)
        counted_from_validity = entry.next_due_date == entry.due_date + step
        first_payment_due = _first_payment_after_recording(entry, step)
        if counted_from_validity and first_payment_due is not None:
            entry.next_due_date = first_payment_due
            rescheduled += 1

    if rescheduled:
        db.session.commit()
        app.logger.info(f'Rescheduled {rescheduled} recurring tax series left waiting past their validity')


def _next_future_occurrence(base_date, recurrence_type):
    """First occurrence strictly after today, counted from ``base_date``.

    Used by the parking edit route (tax: _next_tax_payment): switching a series ON, or changing
    its frequency, must schedule the NEXT payment and never fabricate the missed
    ones. The generators' backfill exists for templates that were already
    running — not for a checkbox ticked today.
    """
    return _first_occurrence_after(base_date, _recurrence_step(recurrence_type), utc_today())


# Safety cap: maximum entries auto-created per recurring series per run. Protects
# against a `daily` permit with a long gap generating hundreds of rows (and the
# memory/DB load that implies). When the cap is hit we stop CREATING but still
# advance next_due_date past today so the series settles and never re-triggers.
_MAX_RECURRING_BACKFILL = 120


def process_recurring_parking_entries(app):
    """Auto-create new parking entries for recurring parking (permits/subscriptions)
    whose next_due_date has passed.

    Mirrors process_recurring_tax_entries: runs daily at 6 AM, backfills missed
    periods (capped), dedups by (vehicle_id, parking_type, date), and self-heals
    rows that are recurring but have a NULL next_due_date. Supports
    daily/weekly/monthly/quarterly/semi_annual/annual.
    """
    with guarded_app_context(app):
        from app import db
        from app.models import ParkingEntry

        today = utc_today()
        created_count = 0

        # Self-heal: one recurring template per (vehicle, parking_type) series.
        _consolidate_recurring_templates(app, ParkingEntry, 'parking_type')

        # Heal recurring rows whose next_due_date was never set (e.g. created
        # without a permit_expires date). Seed it to the first occurrence after
        # the entry date; the main loop then backfills and advances to the future.
        null_due = ParkingEntry.query.filter(
            active_vehicle_condition(ParkingEntry),
            ParkingEntry.recurring == True,  # noqa: E712 (SQLAlchemy boolean filter)
            ParkingEntry.next_due_date.is_(None),
        ).all()
        for entry in null_due:
            step = _recurrence_step(entry.recurrence_type)
            base = entry.date or today
            entry.next_due_date = base + step
        if null_due:
            db.session.commit()

        due_entries = ParkingEntry.query.filter(
            active_vehicle_condition(ParkingEntry),
            ParkingEntry.recurring == True,  # noqa: E712
            ParkingEntry.next_due_date.isnot(None),
            ParkingEntry.next_due_date <= today,
        ).all()

        for entry in due_entries:
            try:
                step = _recurrence_step(entry.recurrence_type)
                anchor, count = _series_position(entry.permit_expires or entry.date, entry.next_due_date, step)
                next_date = anchor + step * count
                generated_for_entry = 0
                unexamined = (None, None)

                while next_date <= today:
                    next_occurrence = anchor + step * (count + 1)
                    if generated_for_entry < _MAX_RECURRING_BACKFILL:
                        # Dedup: one entry per (vehicle, parking_type, date).
                        exists = ParkingEntry.query.filter(
                            ParkingEntry.vehicle_id == entry.vehicle_id,
                            ParkingEntry.parking_type == entry.parking_type,
                            ParkingEntry.date == next_date,
                            ParkingEntry.id != entry.id,
                        ).first()
                        if not exists:
                            new_entry = ParkingEntry(
                                user_id=entry.user_id,
                                vehicle_id=entry.vehicle_id,
                                date=next_date,
                                amount=entry.amount,
                                currency=entry.currency,
                                title=entry.title,
                                description=entry.description,
                                notes=entry.notes,
                                parking_type=entry.parking_type,
                                location=entry.location,
                                location_address=entry.location_address,
                                duration_minutes=entry.duration_minutes,
                                permit_number=entry.permit_number,
                                # New occurrence is valid until the following renewal.
                                permit_expires=next_occurrence if entry.permit_expires else None,
                                # Plain booked occurrence — never another template
                                # (see _consolidate_recurring_templates).
                                recurring=False,
                                recurrence_type=None,
                                next_due_date=None,
                                reminder_days=entry.reminder_days,
                            )
                            db.session.add(new_entry)
                            created_count += 1
                            generated_for_entry += 1
                    else:
                        unexamined = (unexamined[0] or next_date, next_date)
                    # Always advance, even past the cap, so the series reaches the future.
                    count += 1
                    next_date = next_occurrence

                # The walk goes oldest first, so what the cap leaves is the newest dates, and only those
                # that were never checked: no warning when nothing was left (FIX-262).
                if unexamined[0]:
                    app.logger.warning(
                        f'Recurring parking entry {entry.id} reached the backfill cap '
                        f'({_MAX_RECURRING_BACKFILL}): payments due from {unexamined[0]} to {unexamined[1]} '
                        f'were not checked or booked; add any that were paid by hand.'
                    )

                # Advance the template to its next future occurrence.
                entry.next_due_date = next_date

            except Exception as e:
                app.logger.error(f'Failed to process recurring parking entry {entry.id}: {e}')

        # Unconditional — see process_recurring_tax_entries: entry.next_due_date
        # is advanced even when nothing new was created.
        db.session.commit()

        app.logger.info(f'Recurring parking processing: created {created_count} new entries')
