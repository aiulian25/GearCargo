"""System / build-metadata endpoint.

Exposes the image's build manifest (baked at Docker build time into
``/app/build-info.json``) so the running PWA can detect a newer published build
and tell a feature update (``git_sha`` changed) apart from a weekly OS-security
rebuild (same ``git_sha``, newer ``build_date``).

When ``UPDATE_CHECK_ENABLED`` is set, the response also carries ``latest_release``
— the newest version published on GitHub — so version-pinned deployments (which
never see the git_sha/build_date change) can still surface that a newer release
exists. This is opt-in to preserve the default no-phone-home posture.

Authenticated on purpose: build/package details are only returned to signed-in
users, so anonymous scanners can't fingerprint the exact OS package versions.
"""
from datetime import date, datetime, timezone
import os
import re
import json
import time

import requests
from flask import Blueprint, jsonify, current_app, request

from app.routes.auth import token_required

system_bp = Blueprint('system', __name__)

# Parsed once per process — the manifest is static for the life of the container.
_BUILD_INFO_CACHE = None

# GitHub latest-release cache. Server-side so GitHub is queried at most a few
# times a day regardless of how many clients poll /api/app-version.
_GITHUB_API = 'https://api.github.com'
_RELEASE_REPO_RE = re.compile(r'^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$')
_RELEASE_TTL = 6 * 3600          # cache a successful lookup for 6h
_RELEASE_TTL_MISS = 900          # cache a failure for 15 min (avoid hammering)
# In-process copy per repository: (expires at, release or None). Used when Redis is missing or failing, so
# a failed lookup is not repeated on every poll then (FIX-117).
_release_fallback = {}


def _load_build_info():
    global _BUILD_INFO_CACHE
    if _BUILD_INFO_CACHE is not None:
        return _BUILD_INFO_CACHE

    path = os.environ.get('BUILD_INFO_PATH', '/app/build-info.json')
    # Dev / missing file → neutral defaults so the frontend reads "up to date".
    data = {'version': '0.0.0', 'git_sha': 'dev', 'build_date': '', 'patched_packages': []}
    try:
        with open(path, 'r', encoding='utf-8') as fh:
            loaded = json.load(fh)
        if isinstance(loaded, dict):
            data = {
                'version': str(loaded.get('version') or '0.0.0'),
                'git_sha': str(loaded.get('git_sha') or 'dev'),
                'build_date': str(loaded.get('build_date') or ''),
                'patched_packages': [str(p) for p in (loaded.get('patched_packages') or [])][:120],
            }
    except (FileNotFoundError, ValueError, OSError):
        pass

    _BUILD_INFO_CACHE = data
    return data


def _get_redis():
    """Shared app Redis client, or None (imported lazily like other routes)."""
    try:
        from app import redis_client
        return redis_client
    except Exception:
        return None


def _fetch_latest_release():
    """Return ``{'version', 'url', 'published_at'}`` for the configured repo's
    latest GitHub release, or ``None``.

    Server-side and heavily cached (Redis preferred, else a per-process fallback).
    Never raises — any failure degrades to ``None`` so the update UI simply omits
    the "newer release" hint. The only host contacted is api.github.com and the
    repo comes from config (validated), never from user input, so there is no
    SSRF surface.
    """
    repo = current_app.config.get('UPDATE_CHECK_REPO', '') or ''
    if not _RELEASE_REPO_RE.match(repo):
        return None

    key = f'latest_release:{repo}'
    now = time.time()
    rc = _get_redis()

    # --- cache read: the shared copy, else this process's unexpired one (a failure included) ---
    shared_read = False
    if rc is not None:
        try:
            raw = rc.get(key)
            shared_read = True
            if raw is not None:
                return json.loads(raw) or None
        except Exception:
            pass
    local = _release_fallback.get(repo)
    if not shared_read and local is not None and now < local[0]:
        return local[1]

    # --- miss → query GitHub ---
    data = None
    try:
        resp = requests.get(
            f'{_GITHUB_API}/repos/{repo}/releases/latest',
            headers={'Accept': 'application/vnd.github+json',
                     'User-Agent': 'GearCargo-update-check'},
            timeout=5,
        )
        if resp.status_code == 200:
            j = resp.json()
            tag = (j.get('tag_name') or '').lstrip('vV')
            if tag:
                data = {
                    'version': tag,
                    'url': j.get('html_url') or '',
                    'published_at': j.get('published_at') or '',
                }
    except Exception as e:
        current_app.logger.debug(f'latest-release check failed: {e}')

    # --- cache write (short TTL on failure so we retry sooner) ---
    ttl = _RELEASE_TTL if data else _RELEASE_TTL_MISS
    _release_fallback[repo] = (now + ttl, data)
    if rc is not None:
        try:
            rc.setex(key, ttl, json.dumps(data))
        except Exception:
            pass
    return data


@system_bp.route('/app-version', methods=['GET'])
@token_required
def app_version(current_user):
    """Return the running image's build manifest (version, git_sha, build_date,
    patched_packages) so the client can detect updates. Includes ``latest_release``
    when the optional GitHub update check is enabled."""
    data = dict(_load_build_info())
    # F51 — a dev image has no real build manifest (git_sha 'dev' / version
    # '0.0.0'), so comparing it against the GitHub latest release produces a
    # bogus "Update available — you're on v0.0.0" prompt on every rebuild.
    # Flag it and skip the release lookup entirely for dev builds.
    is_dev = data.get('git_sha') == 'dev' or data.get('version') == '0.0.0'
    data['is_dev'] = is_dev
    if not is_dev and current_app.config.get('UPDATE_CHECK_ENABLED', False):
        rel = _fetch_latest_release()
        if rel:
            data['latest_release'] = rel
    return jsonify(data)


@system_bp.route('/due', methods=['GET'])
@token_required
def get_due_surface(current_user):
    """Unified "Due & Expiring" list (F4).

    Merges overdue+upcoming reminders, service next-due, tax/insurance/document
    expiry, parking-permit expiry, and consumable replacement into one ranked
    feed, each item deep-linking to its record. Scoped to the current user.

    Query: ``?days=`` sets the forward horizon (clamped to 1..365). When
    omitted, the horizon follows the user's ``alert_days_before`` preference
    (F53). Overdue items are always included.
    """
    days = request.args.get('days', type=int)
    if days is not None:
        days = max(1, min(days, 365))

    from app.services.due import build_due_items
    # days=None → build_due_items resolves the per-user alert_days_before horizon.
    items = build_due_items(current_user.id, days=days)
    return jsonify({'items': items, 'count': len(items)})


# Kinds a user may dismiss from the "Coming up" feed. Must stay in sync with
# the kinds emitted by app.services.due.build_due_items.
_DISMISSIBLE_KINDS = frozenset((
    'reminder', 'service', 'tax', 'insurance', 'document',
    'parking', 'fine', 'consumable', 'todo', 'tire_rotation', 'tire_tread',
))

# Kinds that carry their OWN ``dismissed`` boolean column, so a feed dismissal
# flips that flag directly (keeping other views consistent) instead of writing
# an occurrence-scoped DueDismissal row.
_NATIVE_DISMISS_KINDS = frozenset(('reminder',))


def _iso_day(due):
    return _as_day(due).isoformat() if due else None


def _resolve_due_ref(user, kind, ref_id):
    """Resolve a due-feed item back to its OWNED source record.

    Returns ``(obj, effective_due_date)`` — ``(None, None)`` when the record
    does not exist or does not belong to ``user`` (callers answer 404 either
    way, so ownership is never disclosed). The effective due date mirrors
    build_due_items' per-kind date so a dismissal pins exactly the occurrence
    the user saw; it is always computed server-side, never taken from the
    client.
    """
    from app.models import (
        Reminder, ServiceEntry, TaxEntry, InsurancePolicy,
        Attachment, ParkingEntry, ConsumableEntry,
    )
    from app.models.todo import Todo

    if kind == 'reminder':
        obj = Reminder.query.filter_by(id=ref_id, user_id=user.id).first()
        return obj, (obj.due_date if obj else None)
    if kind == 'todo':
        # F44 — occurrence-scoped dismissal pinned to the todo's due_date
        # (todos have no native dismissed flag).
        obj = Todo.query.filter_by(id=ref_id, user_id=user.id).first()
        return obj, (obj.due_date if obj else None)
    if kind == 'service':
        obj = ServiceEntry.query.filter_by(id=ref_id, user_id=user.id).first()
        return obj, (obj.next_due_date if obj else None)
    if kind == 'tax':
        obj = TaxEntry.query.filter_by(id=ref_id, user_id=user.id).first()
        return obj, ((obj.next_due_date or obj.due_date) if obj else None)
    if kind == 'insurance':
        obj = InsurancePolicy.query.filter_by(id=ref_id, user_id=user.id).first()
        return obj, (obj.end_date if obj else None)
    if kind == 'document':
        obj = Attachment.query.filter_by(id=ref_id, user_id=user.id).first()
        return obj, (obj.expires_at if obj else None)
    if kind in ('parking', 'fine'):
        obj = ParkingEntry.query.filter_by(id=ref_id, user_id=user.id).first()
        # Fines carry no due date (dismissal hides the fine until un-dismissed
        # or its status changes on the record itself).
        return obj, (obj.permit_expires if (obj and kind == 'parking') else None)
    if kind in ('tire_rotation', 'tire_tread'):
        from app.models import TireSet
        from app.services.tire_lifecycle import alert_date
        obj = TireSet.query.filter_by(id=ref_id, user_id=user.id).first()
        return obj, (alert_date(obj, kind.removeprefix(TIRE_KIND_PREFIX)) if obj else None)
    if kind == 'consumable':
        obj = ConsumableEntry.query.filter_by(id=ref_id, user_id=user.id).first()
        return obj, None
    return None, None


OCCURRENCE_NOT_STATED = object()
TIRE_KIND_PREFIX = 'tire_'
DUE_ITEM_CHANGED_CODE = 'DUE_ITEM_CHANGED'


def _stated_occurrence(data):
    """The due date the request says it is about: a date, None for an item without one, or not stated at all.

    Older clients send only the kind and the record. Raises ValueError for a date that is not one.
    """
    if 'due_date' not in data:
        return OCCURRENCE_NOT_STATED
    stated = data['due_date']
    return None if stated is None else date.fromisoformat(str(stated))


def _as_day(due):
    return due.date() if isinstance(due, datetime) else due


def _parse_dismiss_body():
    """Validate the dismiss/undismiss request body → (kind, ref_id, occurrence) or (None, None, None)."""
    data = request.get_json(silent=True) or {}
    kind = (data.get('kind') or '').strip().lower()
    if kind not in _DISMISSIBLE_KINDS:
        return None, None, None
    try:
        return kind, int(data.get('ref_id')), _stated_occurrence(data)
    except (TypeError, ValueError):
        return None, None, None


@system_bp.route('/due/dismiss', methods=['POST'])
@token_required
def dismiss_due_item(current_user):
    """Dismiss ONE occurrence of a "Coming up" item (F40).

    Reminders use their native ``dismissed`` flag (which also silences their
    push/email pipeline); every other kind gets a DueDismissal row pinned to
    the item's current effective due date, so a future occurrence resurfaces.
    Idempotent.
    """
    from app import db
    from app.models import DueDismissal

    kind, ref_id, occurrence = _parse_dismiss_body()
    if kind is None:
        return jsonify({'error': 'A valid kind and ref_id are required'}), 400

    obj, due = _resolve_due_ref(current_user, kind, ref_id)
    if obj is None:
        return jsonify({'error': 'Item not found'}), 404

    # FIX-175: the item may have moved to another date since it was shown. Dismissing "whatever it
    # is now" hid an occurrence nobody had seen.
    if occurrence is not OCCURRENCE_NOT_STATED and occurrence != _as_day(due):
        return jsonify({'error': 'This item has changed since it was shown. Look at it again before dismissing it.',
                        'code': DUE_ITEM_CHANGED_CODE, 'due_date': _iso_day(due)}), 409

    if kind in _NATIVE_DISMISS_KINDS:
        obj.dismissed = True
        if hasattr(obj, 'dismissed_at'):
            obj.dismissed_at = datetime.now(timezone.utc)
    else:
        # One writer per account at a time: two identical requests arriving together both found no
        # row and stored two. ponytail: a row lock on the account; a unique index would need the
        # stored duplicates reconciled first and a rule for items without a date.
        from app.models import User
        db.session.query(User.id).filter_by(id=current_user.id).with_for_update().first()
        exists = DueDismissal.query.filter_by(
            user_id=current_user.id, kind=kind, ref_id=ref_id, due_date=due,
        ).first()
        if not exists:
            db.session.add(DueDismissal(
                user_id=current_user.id, kind=kind, ref_id=ref_id, due_date=due,
            ))
    db.session.commit()
    return jsonify({'message': 'Dismissed', 'kind': kind, 'ref_id': ref_id, 'due_date': _iso_day(due)})


@system_bp.route('/due/undismiss', methods=['POST'])
@token_required
def undismiss_due_item(current_user):
    """Undo a dismissal (the frontend's Undo action). Idempotent."""
    from app import db
    from app.models import DueDismissal

    kind, ref_id, occurrence = _parse_dismiss_body()
    if kind is None:
        return jsonify({'error': 'A valid kind and ref_id are required'}), 400

    obj, _ = _resolve_due_ref(current_user, kind, ref_id)
    if obj is None:
        return jsonify({'error': 'Item not found'}), 404

    if kind in _NATIVE_DISMISS_KINDS:
        if obj.maintenance_component and obj.dismissed and not obj.completed:
            from app.models import Reminder
            from app.services.maintenance_reminders import lock_vehicle
            vehicle = lock_vehicle(current_user.id, obj.vehicle_id)
            if not vehicle or vehicle.archived:
                return jsonify(error='Restore this vehicle before reopening maintenance.', code='VEHICLE_ARCHIVED'), 409
            if Reminder.query.filter(
                    Reminder.user_id == current_user.id, Reminder.vehicle_id == vehicle.id,
                    Reminder.maintenance_component == obj.maintenance_component, Reminder.id != obj.id,
                    Reminder.completed.is_(False), Reminder.dismissed.is_(False)).first():
                return jsonify(error='Another occurrence is already open.', code='MAINTENANCE_MATCH'), 409
        obj.dismissed = False
        if hasattr(obj, 'dismissed_at'):
            obj.dismissed_at = None
    else:
        dismissals = DueDismissal.query.filter_by(user_id=current_user.id, kind=kind, ref_id=ref_id)
        # Undo restores the occurrence it names. A client that names none restores them all, as before.
        if occurrence is not OCCURRENCE_NOT_STATED:
            dismissals = dismissals.filter(DueDismissal.due_date == occurrence if occurrence is not None
                                           else DueDismissal.due_date.is_(None))
        dismissals.delete(synchronize_session=False)
    db.session.commit()
    return jsonify({'message': 'Restored', 'kind': kind, 'ref_id': ref_id})


@system_bp.route('/forecast', methods=['GET'])
@token_required
def get_fleet_forecast(current_user):
    """Fleet-wide 12-month cost forecast (F11) — sums all non-archived vehicles.

    Query: ``?months=12`` (clamped 1..24). Owner-scoped; amounts in the user's
    display currency.
    """
    from app.models import Vehicle
    from app.routes.vehicles import _build_forecast
    months = request.args.get('months', 12, type=int)
    vehicles = Vehicle.query.filter_by(user_id=current_user.id, archived=False).all()
    return jsonify(_build_forecast(current_user, vehicles, months))
