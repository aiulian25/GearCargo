"""
GearCargo - Repair Entry Routes
"""

from app.services.mutations import mutation_endpoint, commit_mutation

from datetime import datetime, timezone
from flask import Blueprint, request, jsonify, current_app
from sqlalchemy import func, case
from sqlalchemy.orm import contains_eager, selectinload
from app.services.fleet_rows import with_parent_vehicle

from app import db
from app.models import Vehicle, RepairEntry
from app.routes.auth import token_required
from app.routes.reviewed_receipt import expense_source
from app.utils.entryparse import (
    InvalidFieldError,
    invalid_field_response,
    parse_amount,
    parse_currency_code,
    parse_iso_date,
    parse_optional_amount,
    parse_optional_int,
)

repairs_bp = Blueprint('repairs', __name__)

# Known repair-type values. Module-level so BOTH create and update validate
# against the same set (L10) — keeping by_type stats and the health endpoint's
# REPAIR_TYPE_TO_COMPONENTS matching consistent between POST and PUT.
VALID_REPAIR_TYPES = {
    'engine', 'transmission', 'brakes', 'suspension', 'electrical',
    'exhaust', 'cooling', 'fuel_system', 'steering', 'body',
    'interior', 'ac_heating', 'tires_wheels', 'clutch', 'drivetrain',
    'windshield', 'lights', 'oil_change', 'filters', 'battery',
    'turbo', 'timing_belt', 'differential', 'other'
}


# Typed columns, by the request key that addresses them. Kept apart from the
# free-text aliases in update_repair_entry because every one of them needs
# coercing before it reaches the column (R4-10 / R4-11). Aliases first,
# canonical name last, so the canonical value wins when both are sent.
_DATE_FIELDS = {
    'entry_date': 'date', 'date': 'date',
}
_INTEGER_FIELDS = {
    'mileage': 'odometer', 'odometer': 'odometer',
    'warranty_months': 'warranty_months',
    'warranty_km': 'warranty_km',
}
_AMOUNT_FIELDS = {
    'labor_hours': 'labor_hours',
    'labor_cost': 'labor_cost',
    'parts_cost': 'parts_cost',
}

# entries.date is NOT NULL — a falsy value leaves it alone instead of clearing it.
_NON_CLEARABLE_DATE = 'date'


@repairs_bp.route('', methods=['GET'])
@token_required
def get_repair_entries(current_user):
    """Get repair entries."""
    vehicle_id = request.args.get('vehicle_id', type=int)
    page = request.args.get('page', 1, type=int)
    per_page = max(1, min(request.args.get('per_page', 20, type=int), 100))
    
    query = RepairEntry.query.join(Vehicle).filter(
        Vehicle.user_id == current_user.id
    )
    
    if vehicle_id:
        query = query.filter(RepairEntry.vehicle_id == vehicle_id)
    
    # R4-15: batch the attachments the rows serialize — one query for the
    # page instead of one per entry.
    entries = query.options(selectinload(RepairEntry.attachments), contains_eager(RepairEntry.vehicle)) \
        .order_by(RepairEntry.date.desc(), RepairEntry.id.desc()).paginate(
        page=page, per_page=per_page, error_out=False
    )
    
    return jsonify({
        'entries': [with_parent_vehicle(e, e.to_dict()) for e in entries.items],
        'total': entries.total,
        'pages': entries.pages,
        'current_page': page,
    })


@repairs_bp.route('', methods=['POST'])
@token_required
@mutation_endpoint(RepairEntry)
def create_repair_entry(current_user):
    """Create a new repair entry."""
    data = request.get_json()
    vehicle, receipt, error = expense_source(current_user.id, data)
    if error:
        return error
    
    if not data.get('repair_type') and not data.get('repair_types'):
        return jsonify({'error': 'Repair type is required'}), 400
    
    # Support multi-select repair_types (array) and legacy repair_type (string)
    repair_types_list = data.get('repair_types') or []
    if not isinstance(repair_types_list, list):
        repair_types_list = [repair_types_list]
    if not repair_types_list and data.get('repair_type'):
        repair_types_list = [data['repair_type']]
    
    # Validate repair types — only allow known values (module-level set).
    repair_types_list = [rt for rt in repair_types_list if isinstance(rt, str) and rt in VALID_REPAIR_TYPES]
    if not repair_types_list:
        return jsonify({'error': 'At least one valid repair type is required'}), 400
    
    primary_type = repair_types_list[0]
    
    # Every parse below raises InvalidFieldError, caught once — malformed input
    # used to escape as a 500 (R4-10) or reach a Numeric/Integer column raw
    # (R4-11). Field names support both the form's and the model's spelling.
    try:
        entry_date = datetime.now(timezone.utc).date()
        if data.get('date'):
            entry_date = parse_iso_date(data['date'])
        elif data.get('entry_date'):
            entry_date = parse_iso_date(data['entry_date'])

        odometer = parse_optional_int(data.get('mileage', data.get('odometer')),
                                      'Odometer must be a number')
        warranty_months = parse_optional_int(data.get('warranty_months'),
                                             'Warranty months must be a number')
        warranty_km = parse_optional_int(data.get('warranty_km'),
                                         'Warranty distance must be a number')
        labor_hours = parse_optional_amount(data.get('labor_hours'),
                                            'Labour hours must be a number')
        labor_cost = parse_optional_amount(data.get('labor_cost'))
        parts_cost = parse_optional_amount(data.get('parts_cost'))
        currency = parse_currency_code(data.get('currency') or current_user.chosen_currency)

        if receipt is not None:
            # Parts and labour may exclude tax or discounts. Keep the reviewed final total.
            amount = parse_amount(data.get('total_cost', data.get('cost', data.get('amount'))))
            if amount <= 0:
                return jsonify({'error': 'Check the reviewed invoice total.'}), 400
        else:
            raw_amount = data.get('total_cost') or data.get('cost') or data.get('amount', 0)
            amount = parse_amount(raw_amount) if raw_amount else 0.0
    except InvalidFieldError as invalid:
        payload, status = invalid_field_response(invalid)
        return jsonify(payload), status
    
    entry = RepairEntry(
        user_id=current_user.id,
        vehicle_id=vehicle.id,
        date=entry_date,
        odometer=odometer,
        amount=amount,
        currency=currency,
        title=', '.join(repair_types_list),
        description=data.get('description'),
        repair_type=primary_type,
        repair_types=repair_types_list,
        diagnosis=data.get('diagnosis'),
        symptoms=data.get('symptoms'),
        root_cause=data.get('root_cause'),
        provider=data.get('shop_name') or data.get('provider_name') or data.get('provider'),
        garage_name=data.get('shop_name') or data.get('garage_name') or data.get('provider_name'),
        garage_address=data.get('provider_location') or data.get('garage_address'),
        labor_hours=labor_hours,
        labor_cost=labor_cost,
        parts_cost=parts_cost,
        parts_replaced=data.get('parts_replaced'),
        severity=data.get('severity', 'medium'),
        under_warranty=data.get('warranty_covered') or data.get('under_warranty', False),
        warranty_months=warranty_months,
        warranty_km=warranty_km,
        notes=data.get('notes'),
    )
    
    if entry.odometer and entry.odometer > (vehicle.current_mileage or 0):
        vehicle.current_mileage = entry.odometer
    
    if receipt is not None:
        entry.attachments.append(receipt)
    db.session.add(entry)
    commit_mutation()

    # Auto-sync to calendar if enabled
    if current_user.calendar_enabled:
        try:
            from app.services.calendar_service import sync_entry_to_calendar
            sync_entry_to_calendar(current_user, 'repair', entry, 'create')
        except Exception as e:
            current_app.logger.warning(f"Calendar sync failed for repair: {e}")

    return jsonify({
        'message': 'Repair entry created',
        'entry': entry.to_dict()
    }), 201


@repairs_bp.route('/<int:entry_id>', methods=['GET'])
@token_required
def get_repair_entry(current_user, entry_id):
    """Get a specific repair entry."""
    entry = RepairEntry.query.join(Vehicle).filter(
        RepairEntry.id == entry_id,
        Vehicle.user_id == current_user.id
    ).first()
    
    if not entry:
        return jsonify({'error': 'Entry not found'}), 404
    
    return jsonify(entry.to_dict())


@repairs_bp.route('/<int:entry_id>', methods=['PUT'])
@token_required
@mutation_endpoint(RepairEntry, 'entry_id')
def update_repair_entry(current_user, entry_id):
    """Update a repair entry."""
    entry = RepairEntry.query.join(Vehicle).filter(
        RepairEntry.id == entry_id,
        Vehicle.user_id == current_user.id
    ).first()
    
    if not entry:
        return jsonify({'error': 'Entry not found'}), 404
    
    data = request.get_json()
    
    # Handle multi-select repair_types. L10: validate on update exactly as create
    # does — filter to known values and reject if the client sent a selection but
    # none are valid, so PUT can't store arbitrary strings that corrupt by_type
    # stats and REPAIR_TYPE_TO_COMPONENTS matching. Omitting types (or sending an
    # empty list) leaves the existing types untouched, as before.
    incoming_types = None
    if 'repair_types' in data:
        incoming_types = data['repair_types']
        if not isinstance(incoming_types, list):
            incoming_types = [incoming_types]
    elif 'repair_type' in data and data['repair_type']:
        incoming_types = [data['repair_type']]

    if incoming_types:
        valid_types = [rt for rt in incoming_types if rt in VALID_REPAIR_TYPES]
        if not valid_types:
            return jsonify({'error': 'At least one valid repair type is required'}), 400
        entry.repair_types = valid_types
        entry.repair_type = valid_types[0]
        entry.title = ', '.join(valid_types)

    # F18 — request keys mapped to the REAL model columns. Aliases first,
    # canonical names last so the canonical value wins when both are sent.
    # (is_recurring / insurance_* / provider_phone have no RepairEntry columns;
    # dates, integers and amounts live in the typed maps at the top of this
    # module — none of them may be assigned raw.)
    field_aliases = {
        'description': 'description',
        'diagnosis': 'diagnosis', 'symptoms': 'symptoms', 'root_cause': 'root_cause',
        'provider_name': 'provider', 'shop_name': 'provider', 'provider': 'provider',
        'provider_location': 'garage_address', 'garage_address': 'garage_address',
        'parts_replaced': 'parts_replaced',
        'severity': 'severity',
        'notes': 'notes',
    }

    # Parsed up front so a rejected field cannot leave the earlier ones already
    # applied — the loop below used to mutate the entry as it went (R4-11).
    try:
        parsed_columns = {}
        for key, column in _DATE_FIELDS.items():
            if key not in data:
                continue
            if data[key]:
                parsed_columns[column] = parse_iso_date(data[key])
            elif column != _NON_CLEARABLE_DATE:
                parsed_columns[column] = None
        for key, column in _INTEGER_FIELDS.items():
            if key in data:
                parsed_columns[column] = parse_optional_int(data[key])
        for key, column in _AMOUNT_FIELDS.items():
            if key in data:
                parsed_columns[column] = parse_optional_amount(data[key])
        if 'currency' in data:
            parsed_columns['currency'] = parse_currency_code(data['currency'])
        if 'cost' in data or 'total_cost' in data:
            raw_amount = data.get('total_cost') or data.get('cost')
            parsed_columns['amount'] = parse_amount(raw_amount) if raw_amount else 0.0
    except InvalidFieldError as invalid:
        payload, status = invalid_field_response(invalid)
        return jsonify(payload), status

    for key, column in field_aliases.items():
        if key in data:
            setattr(entry, column, data[key])

    for column, value in parsed_columns.items():
        setattr(entry, column, value)

    # The shop field names both the provider and the garage (mirrors create).
    if data.get('shop_name') or data.get('provider_name'):
        entry.garage_name = data.get('shop_name') or data.get('provider_name')

    # No explicit total sent, but the parts or labour changed — the two add up
    # to the amount. Reads the values applied just above.
    amount_was_sent = 'amount' in parsed_columns
    labor_or_parts_changed = 'labor_cost' in data or 'parts_cost' in data
    if not amount_was_sent and labor_or_parts_changed:
        entry.amount = float(entry.labor_cost or 0) + float(entry.parts_cost or 0)

    # Mirror create's mileage bump — vehicle mileage only ever increases.
    if entry.odometer:
        vehicle = db.session.get(Vehicle, entry.vehicle_id)
        if vehicle and entry.odometer > (vehicle.current_mileage or 0):
            vehicle.current_mileage = entry.odometer

    # F2 — warranty fields, mapped to the real columns.
    if 'warranty_covered' in data or 'under_warranty' in data:
        entry.under_warranty = bool(data.get('warranty_covered') or data.get('under_warranty'))

    commit_mutation()

    return jsonify({
        'message': 'Repair entry updated',
        'entry': entry.to_dict()
    })


@repairs_bp.route('/<int:entry_id>', methods=['DELETE'])
@token_required
@mutation_endpoint(RepairEntry, 'entry_id')
def delete_repair_entry(current_user, entry_id):
    """Delete a repair entry."""
    entry = RepairEntry.query.join(Vehicle).filter(
        RepairEntry.id == entry_id,
        Vehicle.user_id == current_user.id
    ).first()
    
    if not entry:
        return jsonify({'error': 'Entry not found'}), 404
    
    from app.routes.attachments import documents_deletion_requested, remove_attachments
    if documents_deletion_requested():
        remove_attachments(entry.attachments)
    db.session.delete(entry)
    commit_mutation()
    
    return jsonify({'message': 'Repair entry deleted'})


@repairs_bp.route('/stats', methods=['GET'])
@token_required
def get_repair_stats(current_user):
    """Get repair statistics."""
    vehicle_id = request.args.get('vehicle_id', type=int)
    
    # M9: DB aggregation. The scalar totals and the severity breakdown are pure
    # grouped SQL; only `by_type` still scans rows because it fans one repair out
    # over a JSON array column (`repair_types`), which isn't portably groupable —
    # and even that fetches ONLY the three columns it needs, not full ORM rows.
    filters = [Vehicle.user_id == current_user.id]
    if vehicle_id:
        filters.append(RepairEntry.vehicle_id == vehicle_id)

    entry_count, total_cost, warranty_savings = (
        db.session.query(
            func.count(RepairEntry.id),
            func.coalesce(func.sum(RepairEntry.amount), 0),
            # 'Savings' = cost of repairs covered by an existing warranty.
            # case(...) rather than an aggregate FILTER for SQLite/Postgres portability.
            func.coalesce(
                func.sum(case((RepairEntry.under_warranty.is_(True), RepairEntry.amount), else_=0)), 0
            ),
        )
        .join(Vehicle).filter(*filters)
        .one()
    )
    # RepairEntry has no insurance columns — keep the response shape stable.
    insurance_claims = 0.0

    # By severity — grouped in SQL; NULL/'' → 'medium', unknown severities dropped
    # (only the four fixed buckets are counted), exactly as before.
    by_severity = {'low': 0, 'medium': 0, 'high': 0, 'critical': 0}
    for sev_raw, cnt in (
        db.session.query(RepairEntry.severity, func.count(RepairEntry.id))
        .join(Vehicle).filter(*filters)
        .group_by(RepairEntry.severity)
        .all()
    ):
        severity = sev_raw or 'medium'
        if severity in by_severity:
            by_severity[severity] += cnt

    # By type — one repair can list multiple `repair_types` (JSON array) and each
    # gets the full entry amount, so this fans out per row. Fetch only the 3
    # needed columns (not entities) and reproduce the original loop verbatim.
    by_type = {}
    for repair_types, repair_type, amount in (
        db.session.query(RepairEntry.repair_types, RepairEntry.repair_type, RepairEntry.amount)
        .join(Vehicle).filter(*filters)
        .all()
    ):
        types = repair_types or ([repair_type] if repair_type else ['other'])
        for rtype in types:
            if rtype not in by_type:
                by_type[rtype] = {'count': 0, 'cost': 0}
            by_type[rtype]['count'] += 1
            by_type[rtype]['cost'] += float(amount or 0)

    return jsonify({
        'total_cost': float(total_cost or 0),
        'entry_count': entry_count,
        'warranty_savings': float(warranty_savings or 0),
        'insurance_claims': float(insurance_claims),
        'by_severity': by_severity,
        'by_type': by_type,
    })
