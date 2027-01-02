"""
GearCargo - Admin Routes
"""

import contextlib
import hashlib
import os
from datetime import datetime, timedelta, timezone
from flask import Blueprint, request, jsonify, current_app
from sqlalchemy import func, desc, null
from sqlalchemy.exc import IntegrityError

from app import db
from app.utils.entryparse import (
    InvalidFieldError,
    invalid_field_response,
    parse_optional_int,
)
from app.models import User, Vehicle, Entry, ActivityLog, BlockedIP, BlockedDevice
from app.routes.auth import admin_required, invalidate_user_sessions, MIN_PASSWORD_LENGTH, _identity_field_error
from app.routes.backup import format_file_size
from app.services import account_storage, attachment_files
from app.services.administrators import lock_administrators

admin_bp = Blueprint('admin', __name__)
ADMIN_CREATE_TEXT_FIELDS = ('email', 'password', 'username', 'display_name')


def _storage_usage(user):
    """The account's attachments plus stored backups, and its limit (None when it is not limited)."""
    used = account_storage.used_bytes(user.id)
    limit = account_storage.limit_for(user)
    return {
        'storage_used': used,
        'storage_used_human': format_file_size(used),
        'storage_limit_human': format_file_size(limit) if limit else None,
    }


@admin_bp.route('/scheduler', methods=['GET'])
@admin_required
def get_scheduler_status(current_user):
    """Owner-independent schedule health; never expose delivery payloads."""
    from app.services.scheduler_ownership import scheduler_status
    from app.services.scheduled_effects import delivery_status
    return jsonify(jobs=scheduler_status(), deliveries=delivery_status())


@admin_bp.route('/stats', methods=['GET'])
@admin_required
def get_system_stats(current_user):
    """Get system-wide statistics."""
    total_users = User.query.count()
    active_users = User.query.filter_by(is_active=True).count()
    total_vehicles = Vehicle.query.count()
    total_entries = Entry.query.count()
    
    # Recent activity
    today = datetime.now(timezone.utc).date()
    week_ago = today - timedelta(days=7)
    
    new_users_week = User.query.filter(
        User.created_at >= week_ago
    ).count()
    
    new_entries_week = Entry.query.filter(
        Entry.created_at >= week_ago
    ).count()
    
    return jsonify({
        'users': {
            'total': total_users,
            'active': active_users,
            'new_this_week': new_users_week,
        },
        'vehicles': {
            'total': total_vehicles,
        },
        'entries': {
            'total': total_entries,
            'new_this_week': new_entries_week,
        },
    })


@admin_bp.route('/users', methods=['GET'])
@admin_required
def get_users(current_user):
    """Get all users."""
    page = request.args.get('page', 1, type=int)
    per_page = min(request.args.get('per_page', 20, type=int), 100)  # Cap at 100
    search = request.args.get('search', '')
    
    query = User.query
    
    if search:
        # Escape LIKE special characters to prevent pattern manipulation
        safe_search = search.replace('%', r'\%').replace('_', r'\_')
        query = query.filter(
            (User.email.ilike(f'%{safe_search}%')) |
            (User.username.ilike(f'%{safe_search}%')) |
            (User.first_name.ilike(f'%{safe_search}%')) |
            (User.last_name.ilike(f'%{safe_search}%'))
        )
    
    users = query.order_by(User.created_at.desc()).paginate(
        page=page, per_page=per_page, error_out=False
    )

    # R4-17: one grouped query for the whole page, instead of the
    # `self.vehicles.count()` User.to_dict() runs per user.
    listed_user_ids = [u.id for u in users.items]
    vehicle_counts = dict(
        db.session.query(Vehicle.user_id, func.count(Vehicle.id))
        .filter(Vehicle.user_id.in_(listed_user_ids))
        .group_by(Vehicle.user_id).all()
    ) if listed_user_ids else {}

    return jsonify({
        'users': [{**u.to_dict(vehicle_count=vehicle_counts.get(u.id, 0)), **_storage_usage(u)}
                  for u in users.items],
        'total': users.total,
        'pages': users.pages,
        'current_page': page,
    })


@admin_bp.route('/users', methods=['POST'])
@admin_required
def create_user(current_user):
    """Create a new user (admin only)."""
    data = request.get_json()
    if not isinstance(data, dict) or any(
            data.get(field) is not None and not isinstance(data[field], str) for field in ADMIN_CREATE_TEXT_FIELDS):
        return jsonify({'error': 'Email, password, user name and display name must be text',
                        'message_key': 'validation.invalidText'}), 400
    
    # Validate required fields
    if not data.get('email') or not data.get('password'):
        return jsonify({'error': 'Email and password are required'}), 400

    # S03: enforce the minimum-length policy even for admin-set temporary
    # passwords (the user is forced to change it on first login, where the full
    # strength policy applies). No HIBP call here so the admin UI stays snappy.
    if len(data['password']) < MIN_PASSWORD_LENGTH:
        return jsonify({'error': f'Password must be at least {MIN_PASSWORD_LENGTH} characters'}), 400

    # Audit L-6: the checks register makes, so that any text is no longer taken as an e-mail address.
    email = data['email'].strip().lower()
    email_error = _identity_field_error(email=email)
    if email_error:
        return email_error

    # Check if email already exists
    if User.query.filter_by(email=email).first():
        return jsonify({'error': 'Email already registered'}), 400
    
    # Parse display_name into first_name and last_name
    display_name = data.get('display_name', '').strip()
    first_name = None
    last_name = None
    if display_name:
        parts = display_name.split(' ', 1)
        first_name = parts[0]
        last_name = parts[1] if len(parts) > 1 else None
    username = data.get('username') or email.split('@')[0]
    field_error = _identity_field_error(username=username, first_name=first_name, last_name=last_name)
    if field_error:
        return field_error
    
    # Parse vehicle_limit. R4-32: junk from the admin form used to reach int()
    # and escape as a 500.
    try:
        vehicle_limit = parse_optional_int(data.get('vehicle_limit'),
                                           'Vehicle limit must be a number')
    except InvalidFieldError as invalid:
        payload, status = invalid_field_response(invalid)
        return jsonify(payload), status
    # Zero or blank means unlimited and is stored as NULL, as an update does; only a limit left out
    # takes the default of ten. A plain None let that default turn "unlimited" into ten (FIX-132).
    chosen_limit = {}
    if 'vehicle_limit' in data:
        chosen_limit['vehicle_limit'] = max(1, vehicle_limit) if vehicle_limit else null()

    # Create new user
    user = User(
        email=email,
        username=username,
        first_name=first_name,
        last_name=last_name,
        is_admin=bool(data.get('is_admin', False)),
        is_active=bool(data.get('is_active', True)),
        **chosen_limit,
    )
    user.set_password(data['password'])
    user.must_change_password = True  # S25: admin-set passwords are temporary; force change on first login
    
    db.session.add(user)
    try:
        db.session.commit()
    except IntegrityError:
        # User names are unique too, and only the e-mail address is checked above.
        db.session.rollback()
        return jsonify({'error': 'Username or email already registered',
                        'message_key': 'auth.usernameOrEmailTaken'}), 409
    
    # Log user creation
    ActivityLog.log(
        event_type='user_created',
        event_category='admin',
        user_id=current_user.id,
        description=f'User {user.email} created by {current_user.email}' + (' as admin' if user.is_admin else ''),
        success=True,
        extra_data={'created_user_id': user.id, 'new_is_admin': user.is_admin}
    )
    
    # Send verification email (if email is enabled)
    if current_app.config.get('MAIL_ENABLED'):
        try:
            from app.services.email_service import email_verification_service
            token = user.generate_verification_token()
            email_verification_service.send_verification_email(user, token)
        except Exception as e:
            current_app.logger.warning(f"Failed to send verification email: {e}")
    
    return jsonify({
        'message': 'User created successfully',
        'user': user.to_dict()
    }), 201


@admin_bp.route('/users/<int:user_id>', methods=['GET'])
@admin_required
def get_user(current_user, user_id):
    """Get specific user details."""
    user = User.query.get_or_404(user_id)
    
    # Get user stats
    vehicles = Vehicle.query.filter_by(user_id=user_id).count()
    entries = Entry.query.join(Vehicle).filter(Vehicle.user_id == user_id).count()
    
    user_dict = user.to_dict()
    user_dict['stats'] = {
        'vehicles': vehicles,
        'entries': entries,
    }
    
    return jsonify(user_dict)


@admin_bp.route('/users/<int:user_id>', methods=['PUT'])
@admin_required
def update_user(current_user, user_id):
    """Update user (admin actions)."""
    user = User.query.get_or_404(user_id)
    
    # Prevent admin from modifying themselves
    if user.id == current_user.id:
        return jsonify({'error': 'Cannot modify your own account here'}), 400
    
    data = request.get_json()
    
    # Audit L-14: a change that could leave no active administrator is decided and committed under the
    # administrator lock, so two administrators removing each other at once cannot both pass the count.
    if 'is_admin' in data or 'is_active' in data:
        lock_administrators()
        db.session.refresh(user)
    admin_status_changed = False
    active_status_changed = False

    # Handle is_admin field with security checks
    if 'is_admin' in data:
        new_is_admin = bool(data['is_admin'])
        
        # SECURITY: Prevent removing the last admin
        if user.is_admin and not new_is_admin:
            admin_count = User.query.filter_by(is_admin=True, is_active=True).count()
            if admin_count <= 1:
                return jsonify({'error': 'Cannot remove admin status from the last admin'}), 400
        
        admin_status_changed = user.is_admin != new_is_admin
        user.is_admin = new_is_admin
    
    # Handle is_active field with security checks
    if 'is_active' in data:
        new_is_active = bool(data['is_active'])
        
        # SECURITY: Prevent deactivating the last active admin
        if user.is_admin and user.is_active and not new_is_active:
            admin_count = User.query.filter_by(is_admin=True, is_active=True).count()
            if admin_count <= 1:
                return jsonify({'error': 'Cannot deactivate the last active admin'}), 400

        active_status_changed = user.is_active != new_is_active
        user.is_active = new_is_active
    
    # Handle vehicle_limit field. R4-32: coerced before use — the raw value
    # reached int() and a bad one escaped as a 500.
    if 'vehicle_limit' in data:
        try:
            limit = parse_optional_int(data['vehicle_limit'],
                                       'Vehicle limit must be a number')
        except InvalidFieldError as invalid:
            payload, status = invalid_field_response(invalid)
            return jsonify(payload), status
        # None/0 means unlimited; anything else is clamped to at least 1.
        user.vehicle_limit = None if not limit else max(1, limit)

    if active_status_changed:
        # Finding acf_230a1e16: the account's lasting links end with its sessions, so none comes back with it.
        user.end_lasting_access()
    if admin_status_changed or active_status_changed:
        # Finding acf_74af4ed5: the sessions held at the old access level end with it, so restoring the account or
        # the role later brings no stolen or forgotten session back. The revocation commits the change with it.
        invalidate_user_sessions(user.id)
    else:
        db.session.commit()

    # Logged once committed: ActivityLog.log commits too, which would release the lock before the change.
    if admin_status_changed:
        ActivityLog.log(
            event_type='admin_status_change',
            event_category='admin',
            user_id=current_user.id,
            description=f'Admin status for {user.email} changed to {user.is_admin} by {current_user.email}',
            success=True,
            extra_data={'target_user_id': user.id, 'new_is_admin': user.is_admin}
        )

    return jsonify({
        'message': 'User updated',
        'user': user.to_dict()
    })


@admin_bp.route('/users/<int:user_id>', methods=['DELETE'])
@admin_required
def delete_user(current_user, user_id):
    """Delete a user."""
    user = User.query.get_or_404(user_id)
    
    if user.id == current_user.id:
        return jsonify({'error': 'Cannot delete your own account'}), 400
    
    # SECURITY: Prevent deleting the last admin. Audit L-14: decided under the administrator lock,
    # which the deletion's commit releases.
    lock_administrators()
    db.session.refresh(user)
    if user.is_admin:
        admin_count = User.query.filter_by(is_admin=True, is_active=True).count()
        if admin_count <= 1:
            return jsonify({'error': 'Cannot delete the last admin user'}), 400
    
    from app.services.deletion import DeletionConflict, delete_owned_data, finish_cleanup
    try:
        operation_id = delete_owned_data(user_id, actor_id=current_user.id)
    except DeletionConflict as exc:
        db.session.rollback()
        return jsonify({'error': str(exc)}), 409
    except Exception:
        db.session.rollback()
        current_app.logger.exception('Account deletion could not be confirmed')
        return jsonify({'error': 'Could not confirm account deletion. Refresh before retrying; files are retained unless deletion committed.'}), 500

    return jsonify({'message': 'User deleted', 'cleanup': finish_cleanup(operation_id)})


CALENDAR_DATE_LENGTH = len('2026-01-01')


def _is_calendar_date(value):
    return len(value) == CALENDAR_DATE_LENGTH


def _log_instant(value):
    """An ISO date or timestamp as the naive UTC instant the log stores; a date is its UTC midnight."""
    instant = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if instant.tzinfo:
        instant = instant.astimezone(timezone.utc).replace(tzinfo=None)
    return instant


@admin_bp.route('/logs', methods=['GET'])
@admin_required
def get_logs(current_user):
    """Get system activity logs with filtering."""
    # Pagination
    page = request.args.get('page', 1, type=int)
    per_page = min(request.args.get('per_page', 50, type=int), 100)  # Cap at 100

    # Filters
    event_type = request.args.get('event_type')
    event_category = request.args.get('category')
    user_id = request.args.get('user_id', type=int)
    success = request.args.get('success')
    start_date = request.args.get('start_date')
    end_date = request.args.get('end_date')
    end_before = request.args.get('end_before')
    search = request.args.get('search', '')
    country = request.args.get('country')
    
    # Build query
    query = ActivityLog.query
    
    # Apply filters
    if event_type:
        query = query.filter(ActivityLog.event_type == event_type)
    
    if event_category:
        query = query.filter(ActivityLog.event_category == event_category)
    
    if user_id:
        query = query.filter(ActivityLog.user_id == user_id)
    
    if success is not None:
        success_bool = success.lower() in ('true', '1', 'yes')
        query = query.filter(ActivityLog.success == success_bool)
    
    # A date alone is a whole UTC day, the zone the log is stored in, so an end date includes all of
    # that day; it was read as its first instant (FIX-095). Timestamps keep their meaning, and
    # `end_before` is an exclusive instant, used by the panel to ask for days in its own zone.
    with contextlib.suppress(ValueError):
        if start_date:
            query = query.filter(ActivityLog.created_at >= _log_instant(start_date))
        if end_date and _is_calendar_date(end_date):
            query = query.filter(ActivityLog.created_at < _log_instant(end_date) + timedelta(days=1))
        elif end_date:
            query = query.filter(ActivityLog.created_at <= _log_instant(end_date))
        if end_before:
            query = query.filter(ActivityLog.created_at < _log_instant(end_before))
    
    if country:
        query = query.filter(ActivityLog.country_code == country.upper())
    
    if search:
        safe_search = search.replace('%', r'\%').replace('_', r'\_')
        query = query.filter(
            (ActivityLog.ip_address.ilike(f'%{safe_search}%')) |
            (ActivityLog.description.ilike(f'%{safe_search}%')) |
            (ActivityLog.city.ilike(f'%{safe_search}%')) |
            (ActivityLog.country.ilike(f'%{safe_search}%'))
        )
    
    # Order by most recent first
    query = query.order_by(desc(ActivityLog.created_at))
    
    # Paginate
    logs = query.paginate(page=page, per_page=per_page, error_out=False)
    
    # Get unique event types for filter dropdown
    event_types = db.session.query(ActivityLog.event_type).distinct().all()
    event_types = [et[0] for et in event_types if et[0]]
    
    # Get unique categories for filter dropdown
    categories = db.session.query(ActivityLog.event_category).distinct().all()
    categories = [c[0] for c in categories if c[0]]
    
    # Get unique countries for filter dropdown
    countries = db.session.query(
        ActivityLog.country_code, 
        ActivityLog.country
    ).distinct().filter(ActivityLog.country_code.isnot(None)).all()
    countries = [{'code': c[0], 'name': c[1]} for c in countries if c[0]]
    
    # Get statistics
    total_logs = ActivityLog.query.count()
    today = datetime.now(timezone.utc).date()
    today_logs = ActivityLog.query.filter(
        func.date(ActivityLog.created_at) == today
    ).count()
    failed_logins_today = ActivityLog.query.filter(
        ActivityLog.event_type == 'login_failed',
        func.date(ActivityLog.created_at) == today
    ).count()
    
    return jsonify({
        'logs': [log.to_dict() for log in logs.items],
        'total': logs.total,
        'pages': logs.pages,
        'current_page': page,
        'per_page': per_page,
        'filters': {
            'event_types': event_types,
            'categories': categories,
            'countries': countries,
        },
        'stats': {
            'total_logs': total_logs,
            'today_logs': today_logs,
            'failed_logins_today': failed_logins_today,
        }
    })


ACTIVITY_LOG_RETENTION_DAYS = 90
CLEANUP_PREVIEW_MESSAGE = 'Preview of items to clean'
CLEANUP_DONE_MESSAGE = 'Cleanup completed successfully'
CLEANUP_INCOMPLETE_MESSAGE = 'Cleanup finished, but some files could not be removed. Run it again.'
CLEANUP_CHANGED_MESSAGE = 'The files to clean changed since the preview. Review the new preview.'
CLEANUP_CHANGED_CODE = 'CLEANUP_PREVIEW_CHANGED'


def _selection(sizes):
    """Names the exact files a preview showed, so a run removes those or nothing (FIX-097)."""
    listed = '\n'.join(f'{path}\t{size}' for path, size in sorted(sizes.items()))
    return hashlib.sha256(listed.encode()).hexdigest()


def _sizes(paths):
    """The size of each file that is there to be measured."""
    sizes = {}
    for path in paths:
        with contextlib.suppress(OSError):
            sizes[path] = os.path.getsize(path)
    return sizes


def _remove_files(sizes):
    """Remove the files; returns (removed, bytes freed, failed).

    A file that is already gone is neither. A file that could not be removed stays on disk
    without a record, so the next cleanup finds it again.
    """
    removed = freed = failed = 0
    for path, size in sizes.items():
        try:
            os.remove(path)
        except FileNotFoundError:
            continue
        except OSError:
            failed += 1
            continue
        removed += 1
        freed += size
    return removed, freed, failed


def _cleanup_item(kind, label, count, size, failed=0):
    return {'type': kind, 'label': label, 'count': count, 'size': size, 'failed': failed}


@admin_bp.route('/maintenance/cleanup', methods=['POST'])
@admin_required
def run_cleanup(current_user):
    """Preview maintenance cleanup, or run it and report what was actually removed."""
    body = request.get_json(silent=True) or {}
    preview_only = body.get('preview', False)

    # Personal backups are not maintenance work: each account's own retention removes them
    # (backup_retention.apply_retention), keeping the newest copy and copies still being delivered.
    old_logs = ActivityLog.query.filter(
        ActivityLog.created_at < datetime.now(timezone.utc) - timedelta(days=ACTIVITY_LOG_RETENTION_DAYS))
    # A3: the CONFIGURED attachments folder, never one derived from the process cwd.
    attachments_dir = current_app.config.get('UPLOAD_FOLDER', '/app/volumes/attachments')
    orphan_sizes = _sizes(attachment_files.orphaned_files(attachments_dir))
    selection = _selection(orphan_sizes)
    # Files to remove are the reviewed ones: a run without that preview, or after the orphans
    # changed (even to others of the same count and size), removes nothing and shows the new list.
    reviewed = preview_only or body.get('selection') == selection

    if preview_only or not reviewed:
        logs_item = _cleanup_item('old_activity_logs', 'Old activity logs (>90 days)', old_logs.count(), 0)
        orphans_item = _cleanup_item('orphaned_attachments', 'Orphaned attachment files',
                                     len(orphan_sizes), sum(orphan_sizes.values()))
    else:
        deleted_logs = old_logs.delete()
        # Before any file goes: a commit that fails must not leave removed files behind it.
        db.session.commit()
        removed, freed, failed = _remove_files(orphan_sizes)
        logs_item = _cleanup_item('old_activity_logs', 'Old activity logs (>90 days)', deleted_logs, 0)
        orphans_item = _cleanup_item('orphaned_attachments', 'Orphaned attachment files', removed, freed, failed)

    items = [logs_item, orphans_item]
    failed_count = sum(item['failed'] for item in items)
    results = {
        'preview': preview_only,
        'items': items,
        'total_count': sum(item['count'] for item in items),
        'total_size': sum(item['size'] for item in items),
        'failed_count': failed_count,
        'message': CLEANUP_PREVIEW_MESSAGE,
        'selection': selection,
    }
    if preview_only:
        return jsonify(results)
    if not reviewed:
        results['preview'] = True
        return jsonify(error=CLEANUP_CHANGED_MESSAGE, code=CLEANUP_CHANGED_CODE, preview=results), 409

    results['message'] = CLEANUP_INCOMPLETE_MESSAGE if failed_count else CLEANUP_DONE_MESSAGE
    ActivityLog.log(
        event_type='maintenance_cleanup',
        event_category='admin',
        user_id=current_user.id,
        description=(f"Ran maintenance cleanup: {results['total_count']} items removed, "
                     f"{failed_count} could not be removed"),
        success=not failed_count,
        extra_data={
            'deleted_logs': logs_item['count'],
            'deleted_orphans': orphans_item['count'],
            'failed_orphans': failed_count,
            'freed_space': results['total_size'],
        }
    )
    return jsonify(results)


# ============================================================
# BLOCKED IPS AND DEVICES MANAGEMENT
# ============================================================

@admin_bp.route('/blocked/ips', methods=['GET'])
@admin_required
def get_blocked_ips(current_user):
    """Get all blocked IPs with optional filters."""
    # Query parameters
    active_only = request.args.get('active_only', 'true').lower() == 'true'
    block_type = request.args.get('type')  # 'auto' or 'manual'
    page = request.args.get('page', 1, type=int)
    per_page = min(request.args.get('per_page', 50, type=int), 100)  # S17: cap at 100
    
    # Build query
    query = BlockedIP.query
    
    if active_only:
        query = query.filter_by(is_active=True)
    
    if block_type:
        query = query.filter_by(block_type=block_type)
    
    # Order by most recent first
    query = query.order_by(desc(BlockedIP.created_at))
    
    # Paginate
    pagination = query.paginate(page=page, per_page=per_page, error_out=False)
    
    return jsonify({
        'blocked_ips': [ip.to_dict() for ip in pagination.items],
        'total': pagination.total,
        'pages': pagination.pages,
        'current_page': page,
        'per_page': per_page,
        'stats': {
            'total_blocked': BlockedIP.query.filter_by(is_active=True).count(),
            'auto_blocked': BlockedIP.query.filter_by(is_active=True, block_type='auto').count(),
            'manual_blocked': BlockedIP.query.filter_by(is_active=True, block_type='manual').count(),
        }
    })


@admin_bp.route('/blocked/devices', methods=['GET'])
@admin_required
def get_blocked_devices(current_user):
    """Get all blocked devices with optional filters."""
    # Query parameters
    active_only = request.args.get('active_only', 'true').lower() == 'true'
    block_type = request.args.get('type')
    page = request.args.get('page', 1, type=int)
    per_page = min(request.args.get('per_page', 50, type=int), 100)  # S17: cap at 100
    
    # Build query
    query = BlockedDevice.query
    
    if active_only:
        query = query.filter_by(is_active=True)
    
    if block_type:
        query = query.filter_by(block_type=block_type)
    
    # Order by most recent first
    query = query.order_by(desc(BlockedDevice.created_at))
    
    # Paginate
    pagination = query.paginate(page=page, per_page=per_page, error_out=False)
    
    return jsonify({
        'blocked_devices': [d.to_dict() for d in pagination.items],
        'total': pagination.total,
        'pages': pagination.pages,
        'current_page': page,
        'per_page': per_page,
        'stats': {
            'total_blocked': BlockedDevice.query.filter_by(is_active=True).count(),
            'auto_blocked': BlockedDevice.query.filter_by(is_active=True, block_type='auto').count(),
            'manual_blocked': BlockedDevice.query.filter_by(is_active=True, block_type='manual').count(),
        }
    })


@admin_bp.route('/blocked/ip/<int:block_id>/unblock', methods=['POST'])
@admin_required
def unblock_ip(current_user, block_id):
    """Unblock an IP address."""
    data = request.get_json() or {}
    reason = data.get('reason', 'Unblocked by admin')
    
    blocked = BlockedIP.query.get_or_404(block_id)
    
    if not blocked.is_active:
        return jsonify({'error': 'IP is not currently blocked'}), 400
    
    blocked.is_active = False
    blocked.unblocked_at = datetime.now(timezone.utc)
    blocked.unblocked_by_id = current_user.id
    blocked.unblock_reason = reason
    blocked.failed_attempts = 0  # Reset counter
    
    db.session.commit()
    
    # Log the action
    ActivityLog.log(
        event_type='ip_unblocked',
        event_category='admin',
        user_id=current_user.id,
        description=f'Admin unblocked IP: {blocked.ip_address}',
        success=True,
        extra_data={
            'ip_address': blocked.ip_address,
            'reason': reason,
            'previous_block_type': blocked.block_type
        }
    )
    
    return jsonify({
        'message': f'IP {blocked.ip_address} has been unblocked',
        'blocked_ip': blocked.to_dict()
    })


@admin_bp.route('/blocked/device/<int:block_id>/unblock', methods=['POST'])
@admin_required
def unblock_device(current_user, block_id):
    """Unblock a device."""
    data = request.get_json() or {}
    reason = data.get('reason', 'Unblocked by admin')
    
    blocked = BlockedDevice.query.get_or_404(block_id)
    
    if not blocked.is_active:
        return jsonify({'error': 'Device is not currently blocked'}), 400
    
    blocked.is_active = False
    blocked.unblocked_at = datetime.now(timezone.utc)
    blocked.unblocked_by_id = current_user.id
    blocked.unblock_reason = reason
    blocked.failed_attempts = 0  # Reset counter
    
    db.session.commit()
    
    # Log the action
    ActivityLog.log(
        event_type='device_unblocked',
        event_category='admin',
        user_id=current_user.id,
        description=f'Admin unblocked device: {blocked.device_fingerprint[:8]}...',
        success=True,
        extra_data={
            'device_fingerprint': blocked.device_fingerprint,
            'browser': blocked.browser,
            'os': blocked.os,
            'reason': reason,
            'previous_block_type': blocked.block_type
        }
    )
    
    return jsonify({
        'message': 'Device has been unblocked',
        'blocked_device': blocked.to_dict()
    })


@admin_bp.route('/blocked/ip', methods=['POST'])
@admin_required
def block_ip_manually(current_user):
    """Manually block an IP address."""
    data = request.get_json()
    
    ip_address = data.get('ip_address')
    reason = data.get('reason', 'Manually blocked by admin')
    # R4-32: coerced before it reaches timedelta(hours=...), which raised
    # TypeError on the string an admin form submits.
    try:
        expires_hours = parse_optional_int(data.get('expires_hours'),
                                           'Expiry hours must be a number')
    except InvalidFieldError as invalid:
        payload, status = invalid_field_response(invalid)
        return jsonify(payload), status
    
    if not ip_address:
        return jsonify({'error': 'IP address is required'}), 400
    
    # Check if already exists
    existing = BlockedIP.query.filter_by(ip_address=ip_address).first()
    
    if existing:
        if existing.is_active:
            return jsonify({'error': 'IP is already blocked'}), 400
        
        # Re-block the existing record
        existing.is_active = True
        existing.block_type = 'manual'
        existing.reason = reason
        existing.blocked_by_id = current_user.id
        existing.unblocked_at = None
        existing.unblocked_by_id = None
        existing.unblock_reason = None
        
        if expires_hours:
            existing.expires_at = datetime.now(timezone.utc) + timedelta(hours=expires_hours)
        else:
            existing.expires_at = None
        
        blocked = existing
    else:
        # Create new block
        blocked = BlockedIP(
            ip_address=ip_address,
            reason=reason,
            block_type='manual',
            blocked_by_id=current_user.id,
            is_active=True,
            expires_at=datetime.now(timezone.utc) + timedelta(hours=expires_hours) if expires_hours else None
        )
        db.session.add(blocked)
    
    db.session.commit()
    
    # Log the action
    ActivityLog.log(
        event_type='ip_blocked_manual',
        event_category='admin',
        user_id=current_user.id,
        description=f'Admin manually blocked IP: {ip_address}',
        success=True,
        extra_data={
            'ip_address': ip_address,
            'reason': reason,
            'expires_hours': expires_hours
        }
    )
    
    return jsonify({
        'message': f'IP {ip_address} has been blocked',
        'blocked_ip': blocked.to_dict()
    }), 201


@admin_bp.route('/blocked/device', methods=['POST'])
@admin_required
def block_device_manually(current_user):
    """Manually block a device by its fingerprint or user agent."""
    data = request.get_json()
    
    user_agent = data.get('user_agent')
    device_fingerprint = data.get('device_fingerprint')
    reason = data.get('reason', 'Manually blocked by admin')
    # R4-32: coerced before it reaches timedelta(hours=...), which raised
    # TypeError on the string an admin form submits.
    try:
        expires_hours = parse_optional_int(data.get('expires_hours'),
                                           'Expiry hours must be a number')
    except InvalidFieldError as invalid:
        payload, status = invalid_field_response(invalid)
        return jsonify(payload), status
    
    if not user_agent and not device_fingerprint:
        return jsonify({'error': 'User agent or device fingerprint is required'}), 400
    
    # Generate fingerprint if not provided
    if not device_fingerprint and user_agent:
        device_fingerprint = BlockedDevice.generate_fingerprint(user_agent)
    
    # Check if already exists
    existing = BlockedDevice.query.filter_by(device_fingerprint=device_fingerprint).first()
    
    if existing:
        if existing.is_active:
            return jsonify({'error': 'Device is already blocked'}), 400
        
        # Re-block
        existing.is_active = True
        existing.block_type = 'manual'
        existing.reason = reason
        existing.blocked_by_id = current_user.id
        existing.unblocked_at = None
        existing.unblocked_by_id = None
        existing.unblock_reason = None
        
        if expires_hours:
            existing.expires_at = datetime.now(timezone.utc) + timedelta(hours=expires_hours)
        else:
            existing.expires_at = None
        
        blocked = existing
    else:
        # Create new block
        blocked = BlockedDevice(
            device_fingerprint=device_fingerprint,
            user_agent=user_agent,
            reason=reason,
            block_type='manual',
            blocked_by_id=current_user.id,
            is_active=True,
            expires_at=datetime.now(timezone.utc) + timedelta(hours=expires_hours) if expires_hours else None
        )
        db.session.add(blocked)
    
    db.session.commit()
    
    # Log the action
    ActivityLog.log(
        event_type='device_blocked_manual',
        event_category='admin',
        user_id=current_user.id,
        description=f'Admin manually blocked device: {device_fingerprint[:8]}...',
        success=True,
        extra_data={
            'device_fingerprint': device_fingerprint,
            'user_agent': user_agent,
            'reason': reason,
            'expires_hours': expires_hours
        }
    )
    
    return jsonify({
        'message': 'Device has been blocked',
        'blocked_device': blocked.to_dict()
    }), 201


@admin_bp.route('/blocked/failed-logins', methods=['GET'])
@admin_required
def get_failed_logins(current_user):
    """Get failed login attempts with full details."""
    # Query parameters
    page = request.args.get('page', 1, type=int)
    per_page = min(request.args.get('per_page', 50, type=int), 100)  # S17: cap at 100
    days = request.args.get('days', 7, type=int)  # Last N days
    email_filter = request.args.get('email')
    ip_filter = request.args.get('ip')
    
    # Build query
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    query = ActivityLog.query.filter(
        ActivityLog.event_type.in_(['login_failed', 'login_blocked_lockout', 'login_blocked_ip', 'login_blocked_device', '2fa_failed']),
        ActivityLog.created_at >= cutoff,
        ActivityLog.success == False
    )
    
    if email_filter:
        query = query.filter(ActivityLog.extra_data['email'].astext.ilike(f'%{email_filter}%'))
    
    if ip_filter:
        query = query.filter(ActivityLog.ip_address.ilike(f'%{ip_filter}%'))
    
    # Order by most recent first
    query = query.order_by(desc(ActivityLog.created_at))
    
    # Paginate
    pagination = query.paginate(page=page, per_page=per_page, error_out=False)
    
    # Count by type for summary
    type_counts = db.session.query(
        ActivityLog.event_type,
        func.count(ActivityLog.id)
    ).filter(
        ActivityLog.event_type.in_(['login_failed', 'login_blocked_lockout', 'login_blocked_ip', 'login_blocked_device', '2fa_failed']),
        ActivityLog.created_at >= cutoff,
        ActivityLog.success == False
    ).group_by(ActivityLog.event_type).all()
    
    type_summary = {t: c for t, c in type_counts}
    
    # Get unique IPs that have failed
    unique_ips = db.session.query(
        ActivityLog.ip_address,
        func.count(ActivityLog.id).label('count')
    ).filter(
        ActivityLog.event_type == 'login_failed',
        ActivityLog.created_at >= cutoff,
        ActivityLog.ip_address.isnot(None)
    ).group_by(ActivityLog.ip_address).order_by(desc('count')).limit(10).all()
    
    return jsonify({
        'failed_logins': [log.to_dict() for log in pagination.items],
        'total': pagination.total,
        'pages': pagination.pages,
        'current_page': page,
        'per_page': per_page,
        'summary': {
            'total_failed': pagination.total,
            'by_type': type_summary,
            'top_ips': [{'ip': ip, 'count': count} for ip, count in unique_ips if ip],
            'days_included': days
        }
    })


@admin_bp.route('/blocked/summary', methods=['GET'])
@admin_required
def get_blocked_summary(current_user):
    """Get summary of all blocked entities and recent failed logins."""
    # Blocked IPs
    blocked_ips_active = BlockedIP.query.filter_by(is_active=True).count()
    blocked_ips_auto = BlockedIP.query.filter_by(is_active=True, block_type='auto').count()
    blocked_ips_manual = BlockedIP.query.filter_by(is_active=True, block_type='manual').count()
    
    # Blocked devices
    blocked_devices_active = BlockedDevice.query.filter_by(is_active=True).count()
    blocked_devices_auto = BlockedDevice.query.filter_by(is_active=True, block_type='auto').count()
    blocked_devices_manual = BlockedDevice.query.filter_by(is_active=True, block_type='manual').count()
    
    # Recent failed logins (last 24 hours)
    cutoff_24h = datetime.now(timezone.utc) - timedelta(hours=24)
    failed_24h = ActivityLog.query.filter(
        ActivityLog.event_type == 'login_failed',
        ActivityLog.created_at >= cutoff_24h
    ).count()
    
    # Recent failed logins (last 7 days)
    cutoff_7d = datetime.now(timezone.utc) - timedelta(days=7)
    failed_7d = ActivityLog.query.filter(
        ActivityLog.event_type == 'login_failed',
        ActivityLog.created_at >= cutoff_7d
    ).count()
    
    # Most recent blocks
    recent_ip_blocks = BlockedIP.query.filter_by(is_active=True).order_by(
        desc(BlockedIP.created_at)
    ).limit(5).all()
    
    recent_device_blocks = BlockedDevice.query.filter_by(is_active=True).order_by(
        desc(BlockedDevice.created_at)
    ).limit(5).all()
    
    return jsonify({
        'blocked_ips': {
            'total': blocked_ips_active,
            'auto': blocked_ips_auto,
            'manual': blocked_ips_manual,
            'recent': [ip.to_dict() for ip in recent_ip_blocks]
        },
        'blocked_devices': {
            'total': blocked_devices_active,
            'auto': blocked_devices_auto,
            'manual': blocked_devices_manual,
            'recent': [d.to_dict() for d in recent_device_blocks]
        },
        'failed_logins': {
            'last_24h': failed_24h,
            'last_7d': failed_7d
        }
    })


@admin_bp.route('/maintenance/ocr-backfill', methods=['POST'])
@admin_required
def ocr_backfill(current_user):
    """Admit one bounded page, including PDFs; force also retries terminal work."""
    from app.services.ocr_queue import backfill
    force = request.args.get('force', 'false').lower() == 'true'
    after_id = request.args.get('after_id', 0, type=int)
    if after_id is None or after_id < 0:
        return jsonify({'error': 'Invalid page cursor'}), 400
    result = backfill(force=force, after_id=after_id)
    return jsonify(**result, force=force, message=f"Queued {result['queued']} scans. At most two run across the deployment.")


@admin_bp.route('/ocr', methods=['GET'])
@admin_required
def ocr_queue_status(current_user):
    from app.services.ocr_queue import queue_status
    return jsonify(queue_status())
