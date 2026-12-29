"""
GearCargo - Tax Entry Routes
"""

from app.services.vehicle_archive import active_vehicle_condition
from app.services.mutations import mutation_endpoint, commit_mutation

from datetime import datetime, date, timezone
from flask import Blueprint, request, jsonify, current_app
from sqlalchemy import func, extract
from sqlalchemy.orm import selectinload

from app import db
from app.models import Vehicle, TaxEntry, InsurancePolicy
from app.routes.auth import token_required
from app.routes.reviewed_receipt import expense_source
from app.services.calendar_service import sync_entry_to_calendar_safe
from app.utils.entryparse import (
    InvalidFieldError, check_plausible_date, invalid_field_response, parse_amount,
    parse_currency_code, parse_iso_date,
)
from app.utils.timeutils import utc_today

taxes_bp = Blueprint('taxes', __name__)


@taxes_bp.route('', methods=['GET'])
@token_required
def get_tax_entries(current_user):
    """Get tax entries."""
    vehicle_id = request.args.get('vehicle_id', type=int)
    page = request.args.get('page', 1, type=int)
    per_page = max(1, min(request.args.get('per_page', 20, type=int), 100))
    
    query = TaxEntry.query.join(Vehicle).filter(
        Vehicle.user_id == current_user.id
    )
    
    if vehicle_id:
        query = query.filter(TaxEntry.vehicle_id == vehicle_id)
    
    # R4-15: batch the attachments the rows serialize — one query for the
    # page instead of one per entry.
    entries = query.options(selectinload(TaxEntry.attachments)) \
        .order_by(TaxEntry.date.desc()).paginate(
        page=page, per_page=per_page, error_out=False
    )
    
    return jsonify({
        'entries': [e.to_dict() for e in entries.items],
        'total': entries.total,
        'pages': entries.pages,
        'current_page': page,
    })


@taxes_bp.route('', methods=['POST'])
@token_required
@mutation_endpoint(TaxEntry)
def create_tax_entry(current_user):
    """Create a new tax entry."""
    data = request.get_json()
    vehicle, receipt, error = expense_source(current_user.id, data)
    if error:
        return error
    
    if not data.get('tax_type'):
        return jsonify({'error': 'Tax type is required'}), 400

    recorded_as_paid = data.get('status', TaxEntry.STATUS_PAID) == TaxEntry.STATUS_PAID
    recurring = data.get('recurring', False)
    recurrence_type = data.get('recurrence_type')
    
    # Parse date - support both 'date' and 'entry_date' field names.
    # Every parse below raises InvalidFieldError on malformed input, caught once
    # at the end of the block — a bad date used to escape as a 500.
    try:
        entry_date = datetime.now(timezone.utc).date()
        if data.get('date'):
            entry_date = parse_iso_date(data['date'])
        elif data.get('entry_date'):
            entry_date = parse_iso_date(data['entry_date'])

        # Parse due date
        due_date = None
        if data.get('valid_until'):
            due_date = parse_iso_date(data['valid_until'])
        elif data.get('due_date'):
            due_date = parse_iso_date(data['due_date'])

        if receipt is not None:
            amount = parse_amount(data.get('amount', data.get('total_cost', data.get('cost'))))
            currency = parse_currency_code(data['currency'])
            if not recorded_as_paid or amount <= 0:
                return jsonify({'error': 'A tax receipt requires a positive payment.'}), 400
            if due_date:
                check_plausible_date(due_date)
                if due_date < entry_date:
                    return jsonify({'error': 'Tax validity ends before the payment date.'}), 400

            # A saved payment must not replace a running plan merely because
            # the form still holds a frequency from an earlier selection.
            recurring = recurring is True
            if not recurring:
                recurrence_type = None
            elif not due_date or recurrence_type not in ('monthly', 'quarterly', 'semi_annual', 'annual'):
                return jsonify({'error': 'Select a tax renewal frequency and validity date.'}), 400
        else:
            amount = parse_amount(
                data.get('total_cost') or data.get('cost') or data.get('amount') or 0)
            currency = data.get('currency') or current_user.chosen_currency
    except InvalidFieldError as invalid:
        payload, status = invalid_field_response(invalid)
        return jsonify(payload), status

    # Parse next due date for recurring
    next_due_date = None
    if receipt is None and data.get('next_due_date'):
        try:
            next_due_date = parse_iso_date(data['next_due_date'])
        except InvalidFieldError as invalid:
            payload, status = invalid_field_response(invalid)
            return jsonify(payload), status
    elif recurring:
        from dateutil.relativedelta import relativedelta
        from app.services import _next_tax_payment
        if 'recurrence_type' not in data or recurrence_type == 'monthly':
            step = relativedelta(months=1)
        elif recurrence_type == 'quarterly':
            step = relativedelta(months=3)
        elif recurrence_type == 'semi_annual':
            step = relativedelta(months=6)
        else:  # annual
            step = relativedelta(years=1)
        next_due_date = _next_tax_payment(entry_date, due_date, step, recorded_as_paid, utc_today())
    
    # Validate insurance_policy_id if provided
    insurance_policy_id = None
    if data.get('insurance_policy_id'):
        policy = InsurancePolicy.query.filter_by(
            id=data['insurance_policy_id'],
            user_id=current_user.id,
            vehicle_id=vehicle.id
        ).first()
        if policy:
            insurance_policy_id = policy.id
    
    entry = TaxEntry(
        user_id=current_user.id,
        vehicle_id=vehicle.id,
        date=entry_date,
        amount=amount,
        currency=currency,
        title=data.get('tax_type'),
        description=data.get('description'),
        tax_type=data['tax_type'],
        tax_year=data.get('tax_year') or entry_date.year,
        tax_period=data.get('tax_period'),
        status=data.get('status', TaxEntry.STATUS_PAID),
        due_date=due_date,
        paid_date=entry_date if recorded_as_paid else None,
        reference_number=data.get('reference_number'),
        notes=data.get('notes'),
        recurring=recurring,
        recurrence_type=recurrence_type,
        next_due_date=next_due_date,
        reminder_days=data.get('reminder_days', 30),
        insurance_policy_id=insurance_policy_id,
    )
    
    replaced_series = []
    if entry.recurring:
        from app.services import _end_recurring_taxes
        replaced_series = _end_recurring_taxes(vehicle.id, entry.tax_type)

    if receipt is not None:
        entry.attachments.append(receipt)
    db.session.add(entry)
    commit_mutation()

    sync_entry_to_calendar_safe(current_user, 'tax', entry, 'create')
    for ended_series in replaced_series:
        sync_entry_to_calendar_safe(current_user, 'tax', ended_series, 'update')

    return jsonify({
        'message': 'Tax entry created',
        'entry': entry.to_dict()
    }), 201


@taxes_bp.route('/<int:entry_id>', methods=['GET'])
@token_required
def get_tax_entry(current_user, entry_id):
    """Get a specific tax entry."""
    entry = TaxEntry.query.join(Vehicle).filter(
        TaxEntry.id == entry_id,
        Vehicle.user_id == current_user.id
    ).first()
    
    if not entry:
        return jsonify({'error': 'Entry not found'}), 404
    
    return jsonify(entry.to_dict())


@taxes_bp.route('/<int:entry_id>', methods=['PUT'])
@token_required
@mutation_endpoint(TaxEntry, 'entry_id')
def update_tax_entry(current_user, entry_id):
    """Update a tax entry."""
    entry = TaxEntry.query.join(Vehicle).filter(
        TaxEntry.id == entry_id,
        Vehicle.user_id == current_user.id
    ).first()
    
    if not entry:
        return jsonify({'error': 'Entry not found'}), 404
    
    data = request.get_json()

    # F41 — request keys mapped to the REAL TaxEntry columns (same alias-map
    # idiom F18 applied to services/repairs). The previous allowed-list wrote
    # phantom names (valid_from, cost, entry_date, payment_method, filed_online)
    # that setattr silently discarded on commit — editing a tax's date/amount/
    # valid-until persisted nothing. Aliases first, canonical names last so the
    # canonical value wins when both are sent.
    field_aliases = {
        'entry_date': 'date', 'date': 'date',
        'cost': 'amount', 'amount': 'amount',
        'currency': 'currency',
        'tax_type': 'tax_type', 'tax_year': 'tax_year', 'tax_period': 'tax_period',
        'description': 'description',
        'valid_until': 'due_date', 'due_date': 'due_date',
        'paid_date': 'paid_date', 'filing_date': 'filing_date',
        'next_due_date': 'next_due_date',
        'reference_number': 'reference_number',
        'status': 'status',
        'recurring': 'recurring', 'recurrence_type': 'recurrence_type',
        'reminder_days': 'reminder_days',
        'notes': 'notes',
    }
    # entries.date is NOT NULL — never clear it; the other dates are nullable.
    date_columns = {'date', 'due_date', 'paid_date', 'filing_date', 'next_due_date'}

    # Captured BEFORE the loop below overwrites them: the recurrence block after
    # it needs to know what actually CHANGED. The edit form posts every field on
    # every save, so keying off mere presence in the payload would reschedule the
    # series whenever an unrelated field (notes, reference) was edited.
    previous_recurring = bool(entry.recurring)
    previous_recurrence_type = entry.recurrence_type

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
            elif column == 'recurring':
                entry.recurring = bool(value)
            else:
                setattr(entry, column, value)
    except InvalidFieldError as invalid:
        # Nothing is committed on this path, so the entry is left untouched.
        payload, status = invalid_field_response(invalid)
        return jsonify(payload), status

    # `title` is derived from tax_type at create (see create_tax_entry), so an
    # edited type must carry it along — the due feed renders `title or tax_type`
    # and would otherwise keep showing the old name. A caller that supplies its
    # own title is left alone.
    if 'tax_type' in data and 'title' not in data:
        entry.title = data['tax_type']

    # Recurrence transitions. The loop above writes `recurring`/`recurrence_type`
    # as plain columns, but next_due_date is what actually drives the generator
    # AND the due feed, so it has to follow — otherwise switching recurring off
    # leaves a permanent "Coming up" ghost (the feed keys on next_due_date, not
    # on `recurring`), and switching it on leaves the series unscheduled for the
    # daily job to seed and backfill.
    recurring_now = bool(entry.recurring)
    turned_off = 'recurring' in data and not recurring_now
    turned_on = recurring_now and not previous_recurring
    frequency_changed = recurring_now and entry.recurrence_type != previous_recurrence_type

    if turned_off:
        entry.next_due_date = None      # same settlement as cancel_tax_entry
    elif (turned_on or frequency_changed) and 'next_due_date' not in data:
        # An explicit next_due_date in the payload always wins (above).
        from app.services import _next_tax_payment, _recurrence_step
        entry.next_due_date = _next_tax_payment(
            entry.date, entry.due_date, _recurrence_step(entry.recurrence_type),
            entry.status == TaxEntry.STATUS_PAID)

    replaced_series = []
    if turned_on:
        from app.services import _end_recurring_taxes
        replaced_series = _end_recurring_taxes(entry.vehicle_id, entry.tax_type, replaced_by=entry)

    # insurance_policy_id — ownership-validated (kept from the original handler).
    if 'insurance_policy_id' in data:
        if data['insurance_policy_id']:
            policy = InsurancePolicy.query.filter_by(
                id=data['insurance_policy_id'],
                user_id=current_user.id,
                vehicle_id=entry.vehicle_id,
            ).first()
            if policy:
                entry.insurance_policy_id = policy.id
        else:
            entry.insurance_policy_id = None

    commit_mutation()

    sync_entry_to_calendar_safe(current_user, 'tax', entry, 'update')
    for ended_series in replaced_series:
        sync_entry_to_calendar_safe(current_user, 'tax', ended_series, 'update')

    return jsonify({
        'message': 'Tax entry updated',
        'entry': entry.to_dict()
    })


@taxes_bp.route('/<int:entry_id>/cancel', methods=['POST'])
@token_required
@mutation_endpoint(TaxEntry, 'entry_id')
def cancel_tax_entry(current_user, entry_id):
    """Cancel a recurring tax entry, stopping future auto-generated payments."""
    entry = TaxEntry.query.join(Vehicle).filter(
        TaxEntry.id == entry_id,
        Vehicle.user_id == current_user.id
    ).first()

    if not entry:
        return jsonify({'error': 'Entry not found'}), 404

    if not entry.recurring:
        return jsonify({'error': 'Entry is not recurring'}), 400

    entry.recurring = False
    entry.next_due_date = None
    commit_mutation()

    sync_entry_to_calendar_safe(current_user, 'tax', entry, 'update')

    return jsonify({
        'message': 'Recurring tax cancelled',
        'entry': entry.to_dict()
    })


@taxes_bp.route('/<int:entry_id>', methods=['DELETE'])
@token_required
@mutation_endpoint(TaxEntry, 'entry_id')
def delete_tax_entry(current_user, entry_id):
    """Delete a tax entry."""
    entry = TaxEntry.query.join(Vehicle).filter(
        TaxEntry.id == entry_id,
        Vehicle.user_id == current_user.id
    ).first()
    
    if not entry:
        return jsonify({'error': 'Entry not found'}), 404
    
    # Before the row goes: the event UID is derived from entry.id.
    sync_entry_to_calendar_safe(current_user, 'tax', entry, 'delete')

    from app.routes.attachments import documents_deletion_requested, remove_attachments
    if documents_deletion_requested():
        remove_attachments(entry.attachments)
    db.session.delete(entry)
    commit_mutation()

    return jsonify({'message': 'Tax entry deleted'})


@taxes_bp.route('/expiring', methods=['GET'])
@token_required
def get_expiring_taxes(current_user):
    """Get taxes expiring soon."""
    days = request.args.get('days', 30, type=int)
    
    from datetime import timedelta
    cutoff = utc_today() + timedelta(days=days)
    
    entries = TaxEntry.query.join(Vehicle).filter(
        active_vehicle_condition(TaxEntry),
        Vehicle.user_id == current_user.id,
        TaxEntry.due_date.isnot(None),
        TaxEntry.due_date <= cutoff,
        TaxEntry.due_date >= utc_today()
    ).options(selectinload(TaxEntry.attachments)) \
        .order_by(TaxEntry.due_date.asc()).all()
    
    return jsonify({
        'entries': [e.to_dict() for e in entries]
    })


@taxes_bp.route('/stats', methods=['GET'])
@token_required
def get_tax_stats(current_user):
    """Get tax statistics."""
    vehicle_id = request.args.get('vehicle_id', type=int)
    
    # M9: DB aggregation instead of loading every tax row into memory.
    filters = [Vehicle.user_id == current_user.id]
    if vehicle_id:
        filters.append(TaxEntry.vehicle_id == vehicle_id)

    entry_count, total_cost = (
        db.session.query(
            func.count(TaxEntry.id),
            func.coalesce(func.sum(TaxEntry.amount), 0),
        )
        .join(Vehicle).filter(*filters)
        .one()
    )

    # By type — grouped; NULL/'' → 'other' (COALESCE only catches NULL).
    by_type = {}
    for ttype_raw, cnt, cost in (
        db.session.query(
            TaxEntry.tax_type,
            func.count(TaxEntry.id),
            func.coalesce(func.sum(TaxEntry.amount), 0),
        )
        .join(Vehicle).filter(*filters)
        .group_by(TaxEntry.tax_type)
        .all()
    ):
        ttype = ttype_raw or 'other'
        if ttype not in by_type:
            by_type[ttype] = {'count': 0, 'cost': 0}
        by_type[ttype]['count'] += cnt
        by_type[ttype]['cost'] += float(cost or 0)

    # Yearly breakdown — group by the calendar year of `date` in SQL.
    # extract() is portable (SQLite → CAST(STRFTIME…), Postgres → EXTRACT); the
    # year comes back int/Decimal, so int() it to match the old `date.year` key.
    yearly = {}
    for year, cost in (
        db.session.query(
            extract('year', TaxEntry.date),
            func.coalesce(func.sum(TaxEntry.amount), 0),
        )
        .join(Vehicle).filter(*filters)
        .group_by(extract('year', TaxEntry.date))
        .all()
    ):
        yearly[int(year)] = float(cost or 0)

    return jsonify({
        'total_cost': float(total_cost or 0),
        'entry_count': entry_count,
        'by_type': by_type,
        'yearly_breakdown': yearly,
    })
