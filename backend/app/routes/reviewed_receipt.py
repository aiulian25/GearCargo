"""Resolve the vehicle and optional saved document inside a create mutation."""

from flask import jsonify

from app.models import Attachment, InsurancePolicy, Vehicle


def expense_source(user_id, data, *, insurance=False):
    """Return (vehicle, receipt, error response) for expenses supporting reviewed documents.

    A retry uses its existing operation key. For independent submissions
    across tabs and expense types, lock the same vehicle and document in
    that order until the expense and its attachment link commit together.
    """
    reviewed = 'receipt_attachment_id' in data or 'receipt_revision' in data
    vehicles = Vehicle.query.filter_by(id=data.get('vehicle_id'), user_id=user_id)
    vehicle = (vehicles.with_for_update() if reviewed else vehicles).first()
    if vehicle is None:
        return None, None, (jsonify({'error': 'Vehicle not found'}), 404)
    if not reviewed:
        return vehicle, None, None

    attachment_id = data.get('receipt_attachment_id')
    revision = data.get('receipt_revision')
    dates = (data.get('start_date') and data.get('end_date')) if insurance else (
        data.get('date') or data.get('entry_date'))
    if (type(attachment_id) is not int or not 0 < attachment_id <= 2_147_483_647
            or type(revision) is not int or not 0 < revision < 2**53
            or not data.get('currency') or not dates):
        return None, None, (jsonify({'error': 'Check the saved document, date and currency.'}), 400)

    receipt = Attachment.query.filter_by(
        id=attachment_id, user_id=user_id, vehicle_id=vehicle.id,
    ).with_for_update().first()
    if receipt is None:
        return None, None, (jsonify({'error': 'Receipt not found'}), 404)
    eligible = receipt.is_insurance_candidate if insurance else receipt.is_receipt_candidate
    if (vehicle.archived or receipt.revision != revision or not eligible
            or InsurancePolicy.query.filter_by(document_attachment_id=attachment_id).first() is not None):
        return None, None, (jsonify({
            'error': 'Reopen this document to check its current expense link.',
            'code': 'RECEIPT_PARENT_MISMATCH',
        }), 409)
    return vehicle, receipt, None
