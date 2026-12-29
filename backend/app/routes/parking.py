"""
GearCargo - Parking Entry Routes
"""

from app.services.vehicle_archive import active_vehicle_condition
from app.services.mutations import mutation_endpoint, commit_mutation

from datetime import datetime, time as time_class, timezone
from flask import Blueprint, request, jsonify, current_app
from sqlalchemy import func
from sqlalchemy.orm import selectinload

from app import db
from app.models import Vehicle, ParkingEntry
from app.models.parking import PERMIT_PARKING_TYPES
from app.routes.auth import token_required
from app.routes.reviewed_receipt import expense_source
from app.services.calendar_service import sync_entry_to_calendar_safe
from app.utils.entryparse import (
    InvalidFieldError, check_plausible_date, invalid_field_response, parse_amount,
    parse_currency_code, parse_iso_date,
)
from app.utils.timeutils import utc_today

parking_bp = Blueprint('parking', __name__)


def _parse_time_field(time_str, base_date):
    """Parse a parking start/end value into a datetime (F41).

    Accepts an ISO datetime string OR a simple 'HH:MM' combined with the
    entry's date — mirroring the parsing in create_parking_entry. Returns None
    on malformed input rather than raising, so a bad value can't 500 an edit.
    """
    try:
        s = str(time_str)
        if 'T' in s or len(s) > 5:      # ISO datetime
            return datetime.fromisoformat(s.replace('Z', '+00:00'))
        hour, minute = map(int, s.split(':'))
        return datetime.combine(base_date, time_class(hour, minute))
    except (ValueError, TypeError):
        return None


@parking_bp.route('', methods=['GET'])
@token_required
def get_parking_entries(current_user):
    """Get parking entries."""
    vehicle_id = request.args.get('vehicle_id', type=int)
    page = request.args.get('page', 1, type=int)
    per_page = max(1, min(request.args.get('per_page', 20, type=int), 100))
    
    query = ParkingEntry.query.join(Vehicle).filter(
        Vehicle.user_id == current_user.id
    )
    
    if vehicle_id:
        query = query.filter(ParkingEntry.vehicle_id == vehicle_id)
    
    # R4-15: batch the attachments the rows serialize — one query for the
    # page instead of one per entry.
    entries = query.options(selectinload(ParkingEntry.attachments)) \
        .order_by(ParkingEntry.date.desc()).paginate(
        page=page, per_page=per_page, error_out=False
    )
    
    return jsonify({
        'entries': [e.to_dict() for e in entries.items],
        'total': entries.total,
        'pages': entries.pages,
        'current_page': page,
    })


@parking_bp.route('', methods=['POST'])
@token_required
@mutation_endpoint(ParkingEntry)
def create_parking_entry(current_user):
    """Create a new parking entry."""
    data = request.get_json()
    
    vehicle, receipt, error = expense_source(current_user.id, data)
    if error:
        return error
    reviewed = receipt is not None
    if reviewed and not data.get('parking_type'):
        return jsonify({'error': 'Select a parking type.'}), 400

    # A form may retain fields from a previous selection. A reviewed one-off
    # must never seed a permit reminder or a recurring payment.
    allow_permit = not reviewed or data['parking_type'] in ('monthly', 'permit')
    is_recurring = data.get('recurring', False)
    if reviewed:
        is_recurring = allow_permit and is_recurring is True
    recurrence_type = data.get('recurrence_type') if not reviewed or is_recurring else None
    
    # Every parse below raises InvalidFieldError on malformed input, caught once
    # at the end of the block — a bad date used to escape as a 500.
    try:
        # Parse date - support both 'date' and 'entry_date' field names
        entry_date = datetime.now(timezone.utc).date()
        if data.get('date'):
            entry_date = parse_iso_date(data['date'])
        elif data.get('entry_date'):
            entry_date = parse_iso_date(data['entry_date'])

        # Parse start/end times — accepts ISO datetimes or plain HH:MM.
        start_datetime = _parse_time_field(data['start_time'], entry_date) \
            if data.get('start_time') else None
        end_datetime = _parse_time_field(data['end_time'], entry_date) \
            if data.get('end_time') else None

        # Parse permit expiry
        permit_expires = None
        if allow_permit and data.get('permit_valid_until'):
            permit_expires = parse_iso_date(data['permit_valid_until'])
        elif allow_permit and data.get('permit_expires'):
            permit_expires = parse_iso_date(data['permit_expires'])

        if reviewed:
            amount = parse_amount(data.get('amount', data.get('total_cost', data.get('cost'))))
            currency = parse_currency_code(data['currency'])
            if amount <= 0:
                return jsonify({'error': 'Check the reviewed parking total.'}), 400
            if permit_expires:
                # The legacy permit_valid_until alias also needs bounds before date arithmetic.
                check_plausible_date(permit_expires)
                if permit_expires < entry_date:
                    return jsonify({'error': 'Permit expiry precedes the parking payment.'}), 400
            if is_recurring and (not permit_expires or
                                 recurrence_type not in ('weekly', 'monthly', 'quarterly', 'annual')):
                return jsonify({'error': 'Select a renewal frequency and permit expiry.'}), 400
        else:
            amount = parse_amount(
                data.get('total_cost') or data.get('cost') or data.get('amount') or 0)
            currency = data.get('currency') or current_user.chosen_currency

        # Parse next due date for recurring
        next_due_date = None
        if not reviewed and data.get('next_due_date'):
            next_due_date = parse_iso_date(data['next_due_date'])
    except InvalidFieldError as invalid:
        payload, status = invalid_field_response(invalid)
        return jsonify(payload), status

    # Only ordinary entries accept a client next_due_date. Otherwise derive it using
    # the shared helper the generator uses — the old inline chain fell through
    # to "annual" for the 'quarterly' option the form offers, scheduling a
    # quarterly permit's first renewal nine months late.
    if not next_due_date and is_recurring and permit_expires:
        from app.services import _recurrence_step
        next_due_date = permit_expires + _recurrence_step(recurrence_type)
    
    entry = ParkingEntry(
        user_id=current_user.id,
        vehicle_id=vehicle.id,
        date=entry_date,
        amount=amount,
        currency=currency,
        title=data.get('location_name') or data.get('location'),
        description=data.get('notes'),
        parking_type=data.get('parking_type', 'hourly'),
        location=data.get('location_name') or data.get('location'),
        location_address=data.get('location_address'),
        start_datetime=start_datetime,
        end_datetime=end_datetime,
        duration_minutes=data.get('duration_minutes'),
        recurring=is_recurring,
        recurrence_type=recurrence_type,
        next_due_date=next_due_date,
        reminder_days=data.get('reminder_days', 7),
        permit_number=data.get('permit_number') if allow_permit else None,
        permit_expires=permit_expires,
        notes=data.get('notes'),
        # Fines (F14) — default a fine to 'pending' so it surfaces as unpaid
        # until the user marks it paid/contested.
        fine_reason=data.get('fine_reason'),
        fine_status=(data.get('fine_status')
                     or ('pending' if data.get('parking_type') == 'fine' else None)),
    )
    
    if reviewed:
        entry.attachments.append(receipt)
    db.session.add(entry)
    commit_mutation()

    sync_entry_to_calendar_safe(current_user, 'parking', entry, 'create')

    return jsonify({
        'message': 'Parking entry created',
        'entry': entry.to_dict()
    }), 201


@parking_bp.route('/<int:entry_id>', methods=['GET'])
@token_required
def get_parking_entry(current_user, entry_id):
    """Get a specific parking entry."""
    entry = ParkingEntry.query.join(Vehicle).filter(
        ParkingEntry.id == entry_id,
        Vehicle.user_id == current_user.id
    ).first()
    
    if not entry:
        return jsonify({'error': 'Entry not found'}), 404
    
    return jsonify(entry.to_dict())


@parking_bp.route('/<int:entry_id>', methods=['PUT'])
@token_required
@mutation_endpoint(ParkingEntry, 'entry_id')
def update_parking_entry(current_user, entry_id):
    """Update a parking entry."""
    entry = ParkingEntry.query.join(Vehicle).filter(
        ParkingEntry.id == entry_id,
        Vehicle.user_id == current_user.id
    ).first()
    
    if not entry:
        return jsonify({'error': 'Entry not found'}), 404
    
    data = request.get_json()

    # F41 — request keys mapped to the REAL ParkingEntry columns (same alias-map
    # idiom F18 applied to services/repairs). The previous allowed-list wrote
    # phantom names (cost, location_name, latitude, longitude, is_permit,
    # permit_valid_until, payment_method) that setattr silently discarded —
    # editing a parking entry's date/amount/location/permit-expiry persisted
    # nothing. Aliases first, canonical names last.
    field_aliases = {
        'entry_date': 'date', 'date': 'date',
        'cost': 'amount', 'amount': 'amount',
        'currency': 'currency',
        'location_name': 'location', 'location': 'location',
        'location_address': 'location_address',
        'parking_type': 'parking_type',
        'duration_minutes': 'duration_minutes',
        'permit_number': 'permit_number',
        'permit_valid_until': 'permit_expires', 'permit_expires': 'permit_expires',
        'reminder_days': 'reminder_days',
        'recurring': 'recurring', 'recurrence_type': 'recurrence_type',
        'next_due_date': 'next_due_date',
        'notes': 'notes',
        'fine_reason': 'fine_reason', 'fine_status': 'fine_status',  # F14
    }
    date_columns = {'date', 'permit_expires', 'next_due_date'}

    # Captured BEFORE the loop overwrites them — the recurrence block below acts
    # on what actually CHANGED, not on what the form happened to post (it posts
    # every field on every save).
    previous_recurring = bool(entry.recurring)
    previous_recurrence_type = entry.recurrence_type
    previous_permit_expires = entry.permit_expires

    try:
        for key, column in field_aliases.items():
            if key not in data:
                continue
            value = data[key]
            if column in date_columns:
                if value:
                    setattr(entry, column, parse_iso_date(value))
                elif column != 'date':
                    setattr(entry, column, None)
            elif column == 'amount':
                if value is not None:
                    entry.amount = parse_amount(value)
            elif column == 'duration_minutes':
                try:
                    entry.duration_minutes = int(value) if value not in (None, '') else None
                except (TypeError, ValueError):
                    entry.duration_minutes = None
            elif column == 'recurring':
                entry.recurring = bool(value)
            else:
                setattr(entry, column, value)
    except InvalidFieldError as invalid:
        # Nothing is committed on this path, so the entry is left untouched.
        payload, status = invalid_field_response(invalid)
        return jsonify(payload), status

    # Recurrence transitions — mirrors update_tax_entry. next_due_date is what
    # drives the generator, so it has to follow `recurring`, the frequency, and
    # the permit's expiry date (a renewed permit reschedules from its new end).
    recurring_now = bool(entry.recurring)
    turned_off = 'recurring' in data and not recurring_now
    turned_on = recurring_now and not previous_recurring
    frequency_changed = recurring_now and entry.recurrence_type != previous_recurrence_type
    expiry_changed = recurring_now and entry.permit_expires != previous_permit_expires

    if turned_off:
        entry.next_due_date = None      # same settlement as cancel_parking_entry
    elif (turned_on or frequency_changed or expiry_changed) and 'next_due_date' not in data:
        # An explicit next_due_date in the payload always wins (handled above).
        from app.services import _next_future_occurrence
        entry.next_due_date = _next_future_occurrence(
            entry.permit_expires or entry.date, entry.recurrence_type)

    # start_time / end_time — the form sends HH:MM (or an ISO datetime); parse
    # into the real start_datetime / end_datetime columns exactly as create does.
    for key, column in (('start_time', 'start_datetime'), ('end_time', 'end_datetime')):
        if key in data:
            raw = data[key]
            if raw:
                setattr(entry, column, _parse_time_field(raw, entry.date))
            else:
                setattr(entry, column, None)

    commit_mutation()

    sync_entry_to_calendar_safe(current_user, 'parking', entry, 'update')

    return jsonify({
        'message': 'Parking entry updated',
        'entry': entry.to_dict()
    })


@parking_bp.route('/<int:entry_id>/cancel', methods=['POST'])
@token_required
@mutation_endpoint(ParkingEntry, 'entry_id')
def cancel_parking_entry(current_user, entry_id):
    """Cancel a recurring parking entry (permit/subscription), stopping future
    auto-generated payments (F34 — mirrors POST /taxes/<id>/cancel)."""
    entry = ParkingEntry.query.join(Vehicle).filter(
        ParkingEntry.id == entry_id,
        Vehicle.user_id == current_user.id
    ).first()

    if not entry:
        return jsonify({'error': 'Entry not found'}), 404

    if not entry.recurring:
        return jsonify({'error': 'Entry is not recurring'}), 400

    entry.recurring = False
    entry.next_due_date = None
    commit_mutation()

    sync_entry_to_calendar_safe(current_user, 'parking', entry, 'update')

    return jsonify({
        'message': 'Recurring parking cancelled',
        'entry': entry.to_dict()
    })


@parking_bp.route('/<int:entry_id>', methods=['DELETE'])
@token_required
@mutation_endpoint(ParkingEntry, 'entry_id')
def delete_parking_entry(current_user, entry_id):
    """Delete a parking entry."""
    entry = ParkingEntry.query.join(Vehicle).filter(
        ParkingEntry.id == entry_id,
        Vehicle.user_id == current_user.id
    ).first()
    
    if not entry:
        return jsonify({'error': 'Entry not found'}), 404
    
    # Before the row goes: the event UID is derived from entry.id.
    sync_entry_to_calendar_safe(current_user, 'parking', entry, 'delete')

    from app.routes.attachments import documents_deletion_requested, remove_attachments
    if documents_deletion_requested():
        remove_attachments(entry.attachments)
    db.session.delete(entry)
    commit_mutation()

    return jsonify({'message': 'Parking entry deleted'})


@parking_bp.route('/fines', methods=['GET'])
@token_required
def get_parking_fines(current_user):
    """List parking fines and the total amount owed (F14).

    Default (no ``status``) returns *outstanding* fines — ``pending`` or
    ``contested`` — plus any ``fine`` whose status was never set (treated as
    pending, so a forgotten fine is never silently lost). ``?status=`` narrows
    to an exact status: ``pending`` | ``contested`` | ``paid``.

    Scoped to the current user's vehicles. ``total_owed`` is the naive sum of the
    outstanding fines' amounts (see note: mixed currencies aren't converted here).
    """
    status = (request.args.get('status') or '').strip().lower()

    query = ParkingEntry.query.join(Vehicle).filter(
        Vehicle.user_id == current_user.id,
        ParkingEntry.parking_type == 'fine',
    )
    if status == 'paid':
        query = query.filter(ParkingEntry.fine_status == 'paid')
    elif status == 'contested':
        query = query.filter(ParkingEntry.fine_status == 'contested')
    elif status == 'pending':
        query = query.filter(db.or_(ParkingEntry.fine_status == 'pending',
                                    ParkingEntry.fine_status.is_(None)))
    else:  # default → outstanding (unpaid)
        query = query.filter(db.or_(
            ParkingEntry.fine_status.in_(('pending', 'contested')),
            ParkingEntry.fine_status.is_(None),
        ))

    fines = query.order_by(ParkingEntry.date.desc()).all()

    # Vehicle names in one query (no N+1).
    vids = {f.vehicle_id for f in fines}
    vmap = {}
    if vids:
        vmap = {
            v.id: v.name for v in Vehicle.query.filter(
                Vehicle.id.in_(vids), Vehicle.user_id == current_user.id
            ).all()
        }

    items = []
    total_owed = 0.0
    for f in fines:
        d = f.to_dict()
        d['vehicle_name'] = vmap.get(f.vehicle_id)
        effective = f.fine_status or 'pending'   # normalise unset → pending
        d['fine_status'] = effective
        items.append(d)
        if effective != 'paid':
            total_owed += float(f.amount or 0)

    return jsonify({
        'fines': items,
        'count': len(items),
        'total_owed': round(total_owed, 2),
    })


@parking_bp.route('/permits', methods=['GET'])
@token_required
def get_active_permits(current_user):
    """Get active parking permits."""
    from datetime import date
    
    # A permit is either typed as one ('permit'/'subscription' from imports,
    # 'monthly' from the app's own form) or carries a permit expiry date.
    entries = ParkingEntry.query.join(Vehicle).filter(
        active_vehicle_condition(ParkingEntry),
        Vehicle.user_id == current_user.id,
        db.or_(
            ParkingEntry.parking_type.in_(PERMIT_PARKING_TYPES),
            ParkingEntry.permit_expires.isnot(None),
        ),
        db.or_(
            ParkingEntry.permit_expires.is_(None),
            ParkingEntry.permit_expires >= utc_today(),
        ),
    ).options(selectinload(ParkingEntry.attachments)) \
        .order_by(ParkingEntry.permit_expires.asc().nullslast()).all()
    
    return jsonify({
        'permits': [e.to_dict() for e in entries]
    })


@parking_bp.route('/stats', methods=['GET'])
@token_required
def get_parking_stats(current_user):
    """Get parking statistics."""
    vehicle_id = request.args.get('vehicle_id', type=int)
    
    # M9: DB aggregation instead of loading every parking row into memory.
    filters = [Vehicle.user_id == current_user.id]
    if vehicle_id:
        filters.append(ParkingEntry.vehicle_id == vehicle_id)

    entry_count, total_cost, total_duration = (
        db.session.query(
            func.count(ParkingEntry.id),
            func.coalesce(func.sum(ParkingEntry.amount), 0),
            func.coalesce(func.sum(ParkingEntry.duration_minutes), 0),
        )
        .join(Vehicle).filter(*filters)
        .one()
    )

    # By type — grouped; NULL/'' → 'other'.
    by_type = {}
    for ptype_raw, cnt, cost, dur in (
        db.session.query(
            ParkingEntry.parking_type,
            func.count(ParkingEntry.id),
            func.coalesce(func.sum(ParkingEntry.amount), 0),
            func.coalesce(func.sum(ParkingEntry.duration_minutes), 0),
        )
        .join(Vehicle).filter(*filters)
        .group_by(ParkingEntry.parking_type)
        .all()
    ):
        ptype = ptype_raw or 'other'
        if ptype not in by_type:
            by_type[ptype] = {'count': 0, 'cost': 0, 'duration': 0}
        by_type[ptype]['count'] += cnt
        by_type[ptype]['cost'] += float(cost or 0)
        by_type[ptype]['duration'] += int(dur or 0)

    # Top locations — group by location, fold NULL/'' → 'Unknown' (merging any
    # separate rows), then take the 5 highest by count. Tie-break by earliest id
    # (min(id) asc) to reproduce the old stable-sort-by-first-occurrence order.
    loc_rows = (
        db.session.query(
            ParkingEntry.location,
            func.count(ParkingEntry.id),
            func.coalesce(func.sum(ParkingEntry.amount), 0),
            func.min(ParkingEntry.id),
        )
        .join(Vehicle).filter(*filters)
        .group_by(ParkingEntry.location)
        .all()
    )
    locations = {}
    for loc_raw, cnt, cost, min_id in loc_rows:
        loc = loc_raw or 'Unknown'
        if loc not in locations:
            locations[loc] = {'count': 0, 'cost': 0, '_min_id': min_id}
        locations[loc]['count'] += cnt
        locations[loc]['cost'] += float(cost or 0)
        locations[loc]['_min_id'] = min(locations[loc]['_min_id'], min_id)
    top = sorted(locations.items(), key=lambda kv: (-kv[1]['count'], kv[1]['_min_id']))[:5]
    top_locations = {loc: {'count': v['count'], 'cost': v['cost']} for loc, v in top}

    return jsonify({
        'total_cost': float(total_cost or 0),
        'total_duration_minutes': int(total_duration or 0),
        'entry_count': entry_count,
        'by_type': by_type,
        'top_locations': top_locations,
    })
