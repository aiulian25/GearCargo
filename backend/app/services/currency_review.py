"""Money records still labelled with a built-in currency their owner never chose.

Until late July 2026 every expense was saved as EUR and every policy as USD, whatever the
person paid in. The label is corrected only when the person confirms, and amounts are never
converted.
"""
import hashlib
import json

from sqlalchemy import select, update

from app import db
from app.models import Entry
from app.models.insurance import InsurancePolicy
from app.models.reconciliation import StatementMatch

LEGACY_ENTRY_CURRENCY = 'EUR'
LEGACY_POLICY_CURRENCY = 'USD'
KEPT_CURRENCIES_PREFERENCE = 'currency_review_kept'


class ReviewChanged(Exception):
    """The records or the destination are no longer what the person was shown."""


def _sources(user):
    # A statement match proves the expense really was paid in its recorded currency.
    matched_entries = select(StatementMatch.entry_id).where(StatementMatch.entry_id.isnot(None))
    return (
        (LEGACY_ENTRY_CURRENCY, Entry, Entry.date, (
            Entry.user_id == user.id, Entry.currency == LEGACY_ENTRY_CURRENCY,
            Entry.id.notin_(matched_entries))),
        (LEGACY_POLICY_CURRENCY, InsurancePolicy, InsurancePolicy.start_date, (
            InsurancePolicy.user_id == user.id, InsurancePolicy.currency == LEGACY_POLICY_CURRENCY)),
    )


def _kept_currencies(user):
    return set((user.preferences or {}).get(KEPT_CURRENCIES_PREFERENCE) or [])


def _open_sources(user):
    settled = _kept_currencies(user) | {user.chosen_currency}
    return [source for source in _sources(user) if source[0] not in settled]


def _members(model, date_column, criteria):
    """(id, revision, date) of each record in a group, in a stable order."""
    return db.session.execute(select(model.id, model.revision, date_column).where(*criteria).order_by(model.id)).all()


def _review_token(user, currency, members):
    """What a decision is about: these records, as they are now, relabelled to this currency.

    FIX-040: a decision used to name only the old currency, so it was applied to whatever carried
    that label by then and to whatever the account's currency had become.
    """
    reviewed = [user.chosen_currency, currency, [[record_id, revision] for record_id, revision, _date in members]]
    return hashlib.sha256(json.dumps(reviewed).encode()).hexdigest()


def review_groups(user):
    """Record groups whose label differs from the person's currency and awaits their decision."""
    groups = []
    for currency, model, date_column, criteria in _open_sources(user):
        members = _members(model, date_column, criteria)
        if not members:
            continue
        dates = [day for _record_id, _revision, day in members]
        groups.append({'currency': currency, 'count': len(members), 'first_date': min(dates).isoformat(),
                       'last_date': max(dates).isoformat(), 'review_token': _review_token(user, currency, members)})
    return groups


def relabel(user, currency, review_token):
    """Mark the reviewed group as the person's currency. Returns how many records changed.

    Raises ReviewChanged, with nothing written, when the group or the destination differs from the review.
    """
    relabelled = 0
    for legacy_currency, model, date_column, criteria in _open_sources(user):
        if legacy_currency != currency:
            continue
        # A statement match locks its expense before it allocates. Taking the same locks first, in the
        # same order, makes the two wait for each other; membership is read only after that.
        db.session.execute(select(model.id).where(model.user_id == user.id, model.currency == legacy_currency)
                           .order_by(model.id).with_for_update())
        members = _members(model, date_column, criteria)
        if _review_token(user, currency, members) != review_token:
            db.session.rollback()
            raise ReviewChanged()
        reviewed_ids = [record_id for record_id, _revision, _date in members]
        # The revision moves so a form opened before the change cannot put the old label back.
        relabelled += db.session.execute(
            update(model).where(model.id.in_(reviewed_ids), model.currency == legacy_currency)
            .values(currency=user.chosen_currency, revision=model.revision + 1)
            .execution_options(synchronize_session=False)).rowcount
    db.session.commit()
    db.session.expire_all()
    return relabelled


def keep(user, currency, _review_token=None):
    """Remember that this group really is in its recorded currency, so it is not asked again."""
    user.preferences = {**(user.preferences or {}),
                        KEPT_CURRENCIES_PREFERENCE: sorted(_kept_currencies(user) | {currency})}
    db.session.commit()
