"""Portable review evidence travels with its expense."""
from copy import deepcopy
from decimal import Decimal, InvalidOperation

from app.models import Entry, ElectricReview
from app.models.fuel import is_pending_electric
from app.services.backup_schema import BackupSchemaError
from app.services.currency_review import LEGACY_ENTRY_CURRENCY


def portable_review(review, revision):
    """Omit the obsolete server-local receipt path and local revision number."""
    if not isinstance(review.original, dict) or not isinstance(review.events, list) or not review.events:
        raise BackupSchemaError('Invalid electric review evidence.', 'electric_review')
    return {
        'original': {**review.original, 'receipt_image': None},
        'events': deepcopy(review.events),
        'undo_available': review.revision == revision,
    }


def export_reviews(user_id, records):
    """Read all reviews in one owner-scoped query, including the current undo state."""
    query = ElectricReview.query.join(Entry, ElectricReview.entry_id == Entry.id).filter(
        Entry.user_id == user_id).add_columns(Entry.revision)
    reviews = {item.entry_id: portable_review(item, revision) for item, revision in query}
    targets = {}
    if reviews:
        for kind in ('fuel_entries', 'charging_entries'):
            for row in records[kind]:
                if row['id'] in reviews:
                    row['electric_review'] = reviews.pop(row['id'])
                    targets[row['id']] = kind
    if reviews:
        raise BackupSchemaError('Missing reviewed expense.', 'electric_review')
    return targets


def validate_review(kind, row, review, path):
    """Never restore an undo that would change the date, owner or price."""
    from app.services.electric_review import charging_values, effective_amount, fuel_values, validate_history

    try:
        if set(review) != {'original', 'events', 'undo_available'} or not isinstance(review['undo_available'], bool):
            raise ValueError()
        original, events = review['original'], review['events']
        validate_history(original, events)
        if original['receipt_image'] is not None:
            raise ValueError()
        decision = events[-1]
        charging = kind == 'charging_entries'
        pending = decision['action'] == 'undo'
        if (decision['action'] == 'charging') != charging or (pending and review['undo_available']):
            raise ValueError()
        if not charging and is_pending_electric(row['fuel_type']) != pending:
            raise ValueError()
        if charging:
            if row['currency'] is None and original['currency'] is not None:
                raise ValueError()
            if row['location_type'] == 'unknown' and decision['location_type'] != 'unknown':
                raise ValueError()
        if not pending and not review['undo_available']:
            # Later local edits are distinct from the original owner's decision.
            # Preserve the evidence, but never authorize undo over those edits.
            return
        # A pending record can be reviewed again. Its evidence must still match
        # the original record too, including a possibly different raw amount.
        expected = charging_values(original, decision) if charging else fuel_values(original, decision)
        amount = effective_amount(original)
        if pending:
            amount = Decimal(original['amount']) if original['amount'] is not None else None
        # A currency review after undo can relabel the historical EUR default.
        # Subsequent decisions and undo preserve the effective label on Entry.
        relabelled = original['currency'] == LEGACY_ENTRY_CURRENCY and row['currency'] is not None
        if (original['date'] != row['date'].isoformat()
                or (original['currency'] != row['currency'] and not relabelled)
                or original['odometer'] != row['odometer'] or row['amount'] != amount
                or any(row.get(key) != value for key, value in expected.items())):
            raise ValueError()
    except (ValueError, KeyError, TypeError, AttributeError, InvalidOperation, IndexError, OverflowError):
        raise BackupSchemaError('Inconsistent electric review evidence or decision.', path) from None
