"""
GearCargo - Widget API Routes (Gethomepage integration)
"""

from app.services.vehicle_archive import active_vehicle_condition
import hashlib
import secrets
from functools import wraps

from flask import Blueprint, request, jsonify
from sqlalchemy import func

from app import db
from app.models import User, Vehicle, Reminder, Entry
from app.models.service import ServiceEntry
from app.models.repair import RepairEntry
from app.routes.auth import step_up_refusal, token_required
from app.utils.timeutils import utc_today

widget_bp = Blueprint('widget', __name__)

API_KEY_HEADER = 'X-API-Key'
API_KEY_ENDPOINTS = frozenset({'widget.homepage_widget', 'widget.homepage_vehicles'})
PRIVATE_AND_NEVER_STORED = 'private, no-store'


@widget_bp.after_request
def keep_api_key_answers_out_of_caches(response):
    """Audit N-10: caches do not treat the key header as a credential, so one that kept an answer served it to any caller."""
    if request.endpoint not in API_KEY_ENDPOINTS:
        return response
    response.headers['Cache-Control'] = PRIVATE_AND_NEVER_STORED
    response.vary.add(API_KEY_HEADER)
    return response


def _hash_api_key(raw_key: str) -> str:
    """Return the SHA-256 hex digest of a raw API key (S07)."""
    return hashlib.sha256(raw_key.encode('utf-8')).hexdigest()


def api_key_required(f):
    """Decorator to require a valid API key via the X-API-Key header.

    L4: the key is accepted ONLY in the header, never in the query string —
    query-string credentials leak into proxy/access logs and browser history.
    """
    @wraps(f)
    def decorated(*args, **kwargs):
        api_key = request.headers.get(API_KEY_HEADER)

        if not api_key:
            return jsonify({'error': 'API key is required'}), 401

        # S07: look up by SHA-256 hash, never by plaintext
        hashed = _hash_api_key(api_key)
        user = User.query.filter(
            User.api_key_hash == hashed,
            User.is_active == True
        ).first()
        if not user:
            return jsonify({'error': 'Invalid API key'}), 401

        return f(user, *args, **kwargs)

    decorated._csrf_auth = 'api-key'
    return decorated


@widget_bp.route('/v1/homepage', methods=['GET'])
@api_key_required
def homepage_widget(current_user):
    """
    Gethomepage widget endpoint.
    Returns vehicle stats in a format compatible with Gethomepage's customapi widget.

    Usage in Gethomepage services.yaml:
      - GearCargo:
          icon: https://your-gearcargo-url/icons/logo.png
          href: https://your-gearcargo-url
          widget:
            type: customapi
            url: https://your-gearcargo-url/api/widget/v1/homepage
            headers:
              X-API-Key: your-api-key
            mappings:
              - field: vehicles
                label: Vehicles
              - field: service_records
                label: Service Records
              - field: reminders
                label: Reminders
              - field: next_reminder
                label: Next Reminder
              - field: due_soon
                label: Due soon
              - field: next_due
                label: Next Due
              - field: fines_owed
                label: Fines Owed
              - field: fuel_price
                label: Fuel Price

    F38 fields: `due_soon` counts the actionable due groups (reminders, service
    next-due, tax/insurance/document expiry, permits, consumable wear, fines) that
    are overdue or due within the account's alert window (Settings, 14 days unless
    changed), snoozed ones left out, alike ones grouped, at most 60; `reminders`
    is the separate inventory of open reminders. `next_due` describes the most
    urgent group; `due_available` is false when those could not be read, so a
    0 and "None" then mean "unknown" (FIX-284);
    `fines_owed` sums outstanding parking fines; `fuel_price` is this week's
    national DIESEL price for the user's preferred country (one line is all
    Gethomepage shows — diesel chosen as the documented default). Each field
    degrades independently ('None'/'N/A') — the widget never 500s a homepage.
    """
    vehicles = Vehicle.query.filter_by(
        user_id=current_user.id,
        archived=False
    ).all()

    vehicle_count = len(vehicles)
    vehicle_ids = [v.id for v in vehicles]

    # Count service + repair records
    service_count = ServiceEntry.query.filter(
        ServiceEntry.vehicle_id.in_(vehicle_ids)
    ).count() if vehicle_ids else 0

    repair_count = RepairEntry.query.filter(
        RepairEntry.vehicle_id.in_(vehicle_ids)
    ).count() if vehicle_ids else 0

    # Active reminders
    reminder_count = Reminder.query.filter(
        active_vehicle_condition(Reminder),
        Reminder.user_id == current_user.id,
        Reminder.completed == False,
        Reminder.dismissed == False
    ).count()

    # Next upcoming reminder
    next_reminder = Reminder.query.filter(
        active_vehicle_condition(Reminder),
        Reminder.user_id == current_user.id,
        Reminder.completed == False,
        Reminder.dismissed == False,
        Reminder.due_date >= utc_today()
    ).order_by(Reminder.due_date.asc()).first()

    next_reminder_text = 'None'
    if next_reminder:
        next_reminder_text = next_reminder.title
        if next_reminder.due_date:
            next_reminder_text += f' ({next_reminder.due_date.isoformat()})'

    # Vehicle names for subtitle
    vehicle_names = [v.name or f"{v.make} {v.model}" for v in vehicles[:3]]
    subtitle = ', '.join(vehicle_names)
    if vehicle_count > 3:
        subtitle += f' +{vehicle_count - 3} more'

    # --- F38: actionable signals. Each block is independently guarded so a
    #     failure degrades to 'None'/'N/A' — the widget must never 500 a
    #     homelab homepage.

    # Unified due items within the account's alert window (F4 feed).
    due_soon = 0
    next_due = 'None'
    due_available = False
    try:
        from app.services.due import build_due_items
        # F53 — follow the user's alert_days_before horizon (default 14).
        items = build_due_items(current_user.id, days=current_user.alert_days_before or 14)
        due_soon = len(items)
        if items:
            top = items[0]
            label = (top.get('title') or '')[:40]
            if top.get('vehicle_name'):
                label += f" — {top['vehicle_name']}"
            if top.get('days_left') is not None:
                label += f" ({top['days_left']}d)"
            next_due = label
        due_available = True
    except Exception:
        pass

    # Outstanding parking fines (same filter as GET /parking/fines, F14).
    fines_owed = 'N/A'
    try:
        from app.models import ParkingEntry
        fine_rows = ParkingEntry.query.join(Vehicle).filter(
            Vehicle.user_id == current_user.id,
            Vehicle.archived.is_(False),
            ParkingEntry.parking_type == 'fine',
            db.or_(
                ParkingEntry.fine_status.in_(('pending', 'contested')),
                ParkingEntry.fine_status.is_(None),
            ),
        ).all()
        # Each fine keeps the currency it was recorded in. They are converted to the profile currency
        # with one rate snapshot; raw numbers were added and given the profile's code (FIX-063). A fine
        # that cannot be converted leaves the total unknown rather than wrong.
        from flask import current_app
        from app.services.currency import get_rates_cached, sum_to_display
        display_currency = (getattr(current_user, 'currency', None) or 'GBP').upper()
        total_owed, converted, _ = sum_to_display(((row.currency, row.amount) for row in fine_rows), display_currency,
                                                  get_rates_cached(current_app._get_current_object()))
        if converted:
            fines_owed = f"{total_owed:.2f} {display_currency}"
    except Exception:
        pass

    # This week's national diesel price for the user's preferred country
    # (Redis-cached weekly data; baseline fallback keeps this populated).
    fuel_price = 'N/A'
    try:
        from flask import current_app
        from app.services.fuel_price_service import get_prices
        country = (current_user.country_preference or 'UK').upper()
        prices = get_prices(country, current_app._get_current_object())
        if prices and prices.get('diesel') is not None:
            fuel_price = f"diesel {prices['diesel']} {prices.get('currency', '')}/L{_price_age(prices)}"
    except Exception:
        pass

    return jsonify({
        'vehicles': vehicle_count,
        'service_records': service_count + repair_count,
        'reminders': reminder_count,
        'next_reminder': next_reminder_text,
        'subtitle': subtitle,
        # F38 — actionable fleet state.
        'due_soon': due_soon,
        'next_due': next_due,
        'due_available': due_available,
        'fines_owed': fines_owed,
        'fuel_price': fuel_price,
    })


def _price_age(prices):
    """What the widget adds to a quote that is not this week's published price (FIX-278)."""
    if prices.get('baseline') or 'diesel' in (prices.get('estimated') or []):
        return ' (estimate)'
    if prices.get('stale'):
        return f" (as of {prices.get('last_update')})"
    return ''


# Entry.type discriminators (models/entry.py polymorphic_identity), used to read
# the grouped counts below.
SERVICE_ENTRY_TYPE = 'service'
REPAIR_ENTRY_TYPE = 'repair'
FUEL_ENTRY_TYPE = 'fuel'


def _entry_counts_by_vehicle(vehicle_ids):
    """{vehicle_id: {entry type: count}} for a whole fleet in ONE query.

    R4-17: this replaced three `.count()` calls per vehicle. `Entry` is the
    polymorphic base, so grouping by its type discriminator covers service,
    repair and fuel together.
    """
    if not vehicle_ids:
        return {}

    rows = db.session.query(
        Entry.vehicle_id, Entry.type, func.count(Entry.id)
    ).filter(
        Entry.vehicle_id.in_(vehicle_ids)
    ).group_by(Entry.vehicle_id, Entry.type).all()

    counts = {}
    for vehicle_id, entry_type, count in rows:
        counts.setdefault(vehicle_id, {})[entry_type] = count
    return counts


def _next_reminder_by_vehicle(user_id, vehicle_ids):
    """{vehicle_id: earliest upcoming Reminder} for a whole fleet in ONE query.

    Ordered by due date so the first row seen for a vehicle is its next one.
    """
    if not vehicle_ids:
        return {}

    reminders = Reminder.query.filter(
        Reminder.user_id == user_id,
        Reminder.vehicle_id.in_(vehicle_ids),
        Reminder.completed == False,
        Reminder.dismissed == False,
        Reminder.due_date >= utc_today()
    ).order_by(Reminder.vehicle_id.asc(), Reminder.due_date.asc()).all()

    next_by_vehicle = {}
    for reminder in reminders:
        next_by_vehicle.setdefault(reminder.vehicle_id, reminder)
    return next_by_vehicle


@widget_bp.route('/v1/vehicles', methods=['GET'])
@api_key_required
def homepage_vehicles(current_user):
    """Detailed per-vehicle stats for more advanced widget setups."""
    vehicles = Vehicle.query.filter_by(
        user_id=current_user.id,
        archived=False
    ).all()

    vehicle_ids = [v.id for v in vehicles]
    entry_counts = _entry_counts_by_vehicle(vehicle_ids)
    next_reminders = _next_reminder_by_vehicle(current_user.id, vehicle_ids)

    result = []
    for v in vehicles:
        counts = entry_counts.get(v.id, {})
        service_count = counts.get(SERVICE_ENTRY_TYPE, 0)
        repair_count = counts.get(REPAIR_ENTRY_TYPE, 0)
        fuel_count = counts.get(FUEL_ENTRY_TYPE, 0)
        next_rem = next_reminders.get(v.id)

        result.append({
            'name': v.name or f"{v.make} {v.model}",
            'make': v.make,
            'model': v.model,
            'year': v.year,
            'license_plate': v.license_plate,
            'mileage': v.current_mileage,
            'distance_unit': v.distance_unit or 'km',
            'service_records': service_count + repair_count,
            'fuel_entries': fuel_count,
            'next_reminder': next_rem.title if next_rem else None,
            'next_reminder_date': next_rem.due_date.isoformat() if next_rem and next_rem.due_date else None,
        })

    return jsonify(result)


@widget_bp.route('/api-key', methods=['POST'])
@token_required
def generate_api_key(current_user):
    """Generate or regenerate an API key. Returns the raw key ONCE — never stored in DB (S07).

    Finding acf_67fc45e5: the key outlives every session, so issuing one needs the password and, with
    two-factor sign-in on, a second factor. A session alone no longer turns into lasting access, and a new
    password ends the key (User.set_password).
    """
    refusal = step_up_refusal(current_user, request.get_json(silent=True) or {})
    if refusal:
        return refusal
    raw_key = secrets.token_hex(32)  # 64-char hex
    current_user.api_key_hash = _hash_api_key(raw_key)
    current_user.api_key_prefix = raw_key[:8]
    current_user.api_key = None  # ensure plaintext is never/no-longer stored
    db.session.commit()

    # Raw key is returned exactly once; caller must copy it immediately
    return jsonify({
        'raw_key': raw_key,
        'prefix': current_user.api_key_prefix,
        'message': 'API key generated'
    })


@widget_bp.route('/api-key', methods=['GET'])
@token_required
def get_api_key(current_user):
    """Return whether a key exists and its display prefix — raw key is never returned after generation (S07)."""
    has_key = current_user.api_key_hash is not None
    return jsonify({
        'has_key': has_key,
        'prefix': current_user.api_key_prefix if has_key else None
    })


@widget_bp.route('/api-key', methods=['DELETE'])
@token_required
def revoke_api_key(current_user):
    """Revoke the current API key."""
    current_user.revoke_api_key()
    db.session.commit()

    return jsonify({'message': 'API key revoked'})
