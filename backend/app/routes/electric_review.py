"""Owner-confirmed review of historical electric-labelled fuel purchases."""
from collections import defaultdict

from flask import Blueprint, jsonify, request
from sqlalchemy import or_, select
from sqlalchemy.orm import selectinload

from app import db
from app.models import ElectricReview, Entry, FuelEntry, ImportBatch, ImportIdentity, Vehicle
from app.routes.auth import token_required
from app.services.electric_review import apply_review, snapshot
from app.services.expense_ledger import load_entry_subtypes, recorded_amount
from app.services.import_identity import created_stamp, lock_imports
from app.services.maintenance_reminders import lock_vehicle
from app.services.mutations import mutation_endpoint, revision_conflict
from app.utils.entryparse import INT32_MAX

electric_review_bp = Blueprint('electric_review', __name__)
COLLECTION = '/<int(min=1,max=2147483647):vehicle_id>/electric-review'
ITEM = COLLECTION + '/<int(min=1,max=2147483647):entry_id>'


@electric_review_bp.after_request
def private_response(response):
    response.headers['Cache-Control'] = 'private, no-store'
    response.headers['X-GearCargo-Online-Only'] = '1'
    return response


def _candidates(owner, vehicle):
    return Entry.query.filter(
        Entry.user_id == owner, Entry.vehicle_id == vehicle,
        Entry.type.in_(('fuel', 'charging')),
        or_(Entry.id.in_(select(FuelEntry.id).where(
            FuelEntry.user_id == owner, FuelEntry.vehicle_id == vehicle, FuelEntry.pending_electric)),
            Entry.id.in_(select(ElectricReview.entry_id))),
    )


def _preview(owner, entries):
    if not entries:
        return []
    stamps = {entry.id: created_stamp(entry) for entry in entries}
    reviews = {r.entry_id: r for r in ElectricReview.query.filter(ElectricReview.entry_id.in_(stamps))}
    sources = defaultdict(list)
    for key, stamp, kind, source, source_format in db.session.execute(
        select(ImportIdentity.target_id, ImportIdentity.target_created_at, ImportIdentity.entity_kind,
               ImportIdentity.source_id, ImportBatch.source_format)
        .join(ImportBatch, ImportBatch.id == ImportIdentity.first_batch_id)
        .where(ImportIdentity.user_id == owner, ImportBatch.user_id == owner,
               ImportIdentity.entity_kind.in_(('fuel_entries', 'charging_entries')),
               ImportIdentity.target_id.in_(stamps)).order_by(ImportIdentity.id)
    ):
        if stamps[key] == stamp:
            sources[key].append(dict(kind=kind, source_id=source, format=source_format))
    output = []
    for entry in entries:
        review = reviews.get(entry.id)
        original = dict(review.original) if review else snapshot(entry)
        original.pop('receipt_image', None)  # Never expose legacy private paths.
        amount = recorded_amount(entry)
        output.append(dict(
            id=entry.id, revision=entry.revision, date=entry.date.isoformat(), currency=entry.currency,
            notes=entry.notes, title=entry.title, original=original,
            status=review.status if review else 'pending',
            can_undo=bool(review and review.revision == entry.revision),
            effective_amount=format(amount, '.2f') if amount is not None else None,
            sources=sources[entry.id], events=review.events if review else [],
            attachments=[dict(id=a.id, original_filename=a.original_filename) for a in entry.attachments
                         if a.user_id == owner and a.vehicle_id in (None, entry.vehicle_id)],
        ))
    return output


@electric_review_bp.get(COLLECTION)
@electric_review_bp.get(ITEM)
@token_required
def preview(user, vehicle_id, entry_id=None):
    car = Vehicle.query.filter_by(id=vehicle_id, user_id=user.id).first_or_404()
    info = dict(archived=car.archived, distance_unit=car.distance_unit)
    query = _candidates(user.id, car.id).options(load_entry_subtypes(), selectinload(Entry.attachments))
    if entry_id is not None:
        entry = query.filter(Entry.id == entry_id).first_or_404()
        return jsonify(entry=_preview(user.id, [entry])[0], **info)
    page = request.args.get('page', type=int) if 'page' in request.args else 1
    size = request.args.get('per_page', type=int) if 'per_page' in request.args else 20
    if page is None or size is None or not 1 <= page <= INT32_MAX or not 1 <= size <= 100:
        return jsonify(error='Invalid page or page size.'), 400
    result = query.order_by(Entry.date.desc(), Entry.id.desc()).paginate(page=page, per_page=size, error_out=False)
    return jsonify(entries=_preview(user.id, result.items), total=result.total, pages=result.pages,
                   current_page=result.page, per_page=result.per_page, **info)


@electric_review_bp.put(ITEM)
@token_required
@mutation_endpoint(Entry)
def confirm(user, vehicle_id, entry_id):
    if not request.headers.get('Idempotency-Key') or not request.headers.get('If-Match'):
        return jsonify(error='Review requires an operation ID and current revision.', code='REVISION_REQUIRED'), 428
    lock_imports(user.id)
    car = lock_vehicle(user.id, vehicle_id)
    if car is None:
        return jsonify(error='Vehicle not found.'), 404
    if car.archived:
        return jsonify(error='Restore the vehicle before reviewing.', code='VEHICLE_ARCHIVED'), 409
    entry = (_candidates(user.id, vehicle_id).filter(Entry.id == entry_id)
             .populate_existing().with_for_update(of=Entry).first_or_404())
    if entry.revision != int(request.headers['If-Match'][1:-1]):
        return revision_conflict(entry)
    review = db.session.get(ElectricReview, entry_id)
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error='A decision is required.'), 400
    if data.get('action') == 'undo':
        if not review or review.status == 'pending' or review.revision != entry.revision:
            return revision_conflict(entry)
    elif not isinstance(entry, FuelEntry) or not entry.pending_electric or (review and review.status != 'pending'):
        return revision_conflict(entry)
    elif review and snapshot(entry) != {**review.original, 'currency': entry.currency}:
        # Currency review can relabel a bill. We never write that label, but must
        # not overwrite any other changes with the original evidence.
        return revision_conflict(entry)
    current, _ = apply_review(user, entry, review, data)
    return jsonify(entry=_preview(user.id, [current])[0], archived=False, distance_unit=car.distance_unit)
