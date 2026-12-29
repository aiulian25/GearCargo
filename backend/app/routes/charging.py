"""Online vehicle-scoped charging sessions. No writes to liquid fuel history."""
from flask import Blueprint, current_app, jsonify, request
from sqlalchemy.orm import selectinload

from app import db
from app.models import ChargingEntry, User, Vehicle
from app.routes.auth import token_required
from app.routes.reviewed_receipt import expense_source
from app.services.charging import apply_session, invalidate_coverage
from app.services.charging_defaults import read_tariff, save_tariff
from app.services.maintenance_reminders import lock_vehicle
from app.services.mutations import commit_mutation, mutation_endpoint, revision_conflict
from app.utils.entryparse import INT32_MAX
from app.utils.timeutils import utc_naive_now


charging_bp = Blueprint('charging', __name__)
COLLECTION = '/<int(min=1,max=2147483647):vehicle_id>/charging'
ITEM = COLLECTION + '/<int(min=1,max=2147483647):entry_id>'


@charging_bp.after_request
def private_response(response):
    response.headers['Cache-Control'] = 'private, no-store'
    response.headers['X-GearCargo-Online-Only'] = '1'
    return response


@charging_bp.get('/charging-defaults')
@token_required
def get_defaults(user):
    return jsonify(enabled=current_app.config['CHARGING_WRITES_ENABLED'], **read_tariff(user))


@charging_bp.put('/charging-defaults')
@token_required
@mutation_endpoint(User)
def update_defaults(user):
    if not current_app.config['CHARGING_WRITES_ENABLED']:
        return jsonify(error='Charging writes are not enabled.', code='CHARGING_DISABLED'), 403
    save_tariff(user, request.get_json(silent=True))
    return jsonify(enabled=True, **read_tariff(user))


def _sessions(user, vehicle_id):
    return ChargingEntry.query.filter_by(user_id=user.id, vehicle_id=vehicle_id)


@charging_bp.get(COLLECTION)
@charging_bp.get(ITEM)
@token_required
def read_sessions(user, vehicle_id, entry_id=None):
    db.first_or_404(db.select(Vehicle.id).filter_by(id=vehicle_id, user_id=user.id))
    query = _sessions(user, vehicle_id).options(selectinload(ChargingEntry.attachments))
    if entry_id is not None:
        return jsonify(query.filter_by(id=entry_id).first_or_404().to_dict())
    page = request.args.get('page', type=int) if 'page' in request.args else 1
    size = request.args.get('per_page', type=int) if 'per_page' in request.args else 20
    if page is None or size is None or not 1 <= page <= INT32_MAX or not 1 <= size <= 100:
        return jsonify(error='Invalid page or page size.'), 400
    result = query.order_by(ChargingEntry.date.desc(), ChargingEntry.id.desc()).paginate(
        page=page, per_page=size, error_out=False)
    return jsonify(entries=[row.to_dict() for row in result.items], total=result.total,
                   current_page=result.page, per_page=result.per_page, pages=result.pages)


@charging_bp.post(COLLECTION)
@charging_bp.route(ITEM, methods=['PUT', 'DELETE'])
@token_required
@mutation_endpoint(ChargingEntry)
def write_session(user, vehicle_id, entry_id=None):
    if not current_app.config['CHARGING_WRITES_ENABLED']:
        return jsonify(error='Charging writes are not enabled.', code='CHARGING_DISABLED'), 403
    # Take the vehicle lock first, as for archive and maintenance. Check the
    # revision here so even the conflict response is scoped to both parents.
    car = lock_vehicle(user.id, vehicle_id)
    if car is None:
        return jsonify(error='Vehicle not found.'), 404
    if car.archived:
        return jsonify(error='Restore this vehicle before editing charges.', code='VEHICLE_ARCHIVED'), 409
    if entry_id is None:
        entry = ChargingEntry(user_id=user.id, vehicle_id=vehicle_id)
    else:
        entry = (_sessions(user, vehicle_id).filter_by(id=entry_id)
                 .populate_existing().with_for_update().first_or_404())
        expected = request.headers.get('If-Match')
        if expected is None:
            return jsonify(error='Reload the session before saving.', code='REVISION_REQUIRED'), 428
        if entry.revision != int(expected[1:-1]):
            return revision_conflict(entry)

    if request.method == 'DELETE':
        from app.routes.attachments import documents_deletion_requested, remove_attachments
        invalidate_coverage(entry)
        if documents_deletion_requested():
            remove_attachments(entry.attachments)
        db.session.delete(entry)
    else:
        data = request.get_json(silent=True)
        receipt = None
        if isinstance(data, dict) and ('receipt_attachment_id' in data or 'receipt_revision' in data):
            # The upload is an online vehicle document until this transaction
            # claims it. Never accept a different parent from the request body.
            _, receipt, error = expense_source(user.id, {
                **data, 'vehicle_id': vehicle_id, 'date': data.get('date', entry.date),
                'currency': data.get('currency', entry.currency),
            })
            if error:
                return error
            data = {key: value for key, value in data.items()
                    if key not in ('receipt_attachment_id', 'receipt_revision')}
        apply_session(entry, data, user.chosen_currency, car)
        if receipt is not None:
            receipt.category = 'receipt'
            entry.attachments.append(receipt)
            # A receipt-only change also invalidates older delete/edit forms.
            entry.updated_at = utc_naive_now()
        db.session.add(entry)
        # Like service and repair entries, a new reading can raise the current
        # odometer. Do not roll it back on a later edit or deletion.
        if data.get('odometer') is not None and entry.odometer > (car.current_mileage or 0):
            car.current_mileage = entry.odometer
    car.health_score = car.health_computed_at = car.cost_per_km = None
    commit_mutation()
    if request.method == 'DELETE':
        return jsonify(message='Charging session deleted.')
    return jsonify(entry=entry.to_dict()), 201 if entry_id is None else 200
