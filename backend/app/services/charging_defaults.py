"""An account's optional home tariff is a draft suggestion, never a ledger input."""
from app import db
from app.models import ChargingEntry
from app.services.domain_validation import validate_field
from app.utils.entryparse import InvalidFieldError, parse_currency_code


PREFERENCE = 'home_charging_tariff'
EMPTY = {'tariff_per_kwh': None, 'currency': None}


def validate_tariff(data):
    """Require a price and its currency together, with no silent rounding."""
    if not isinstance(data, dict) or data.keys() != EMPTY.keys():
        raise InvalidFieldError('validation.invalidValue', 'Provide a home tariff and its currency.')
    tariff = validate_field(ChargingEntry, 'tariff_per_kwh', data['tariff_per_kwh'], exact=True)
    if tariff is None:
        raise InvalidFieldError('validation.required', 'Enter a home tariff.', 'tariff_per_kwh')
    return {'tariff_per_kwh': format(tariff, 'z.6f'), 'currency': parse_currency_code(data['currency'])}


def read_tariff(user):
    prefs = user.preferences
    if isinstance(prefs, dict) and PREFERENCE in prefs:
        try:
            return validate_tariff(prefs[PREFERENCE])
        except InvalidFieldError:
            pass  # Never apply an unreadable preference to a new session.
    return EMPTY


def save_tariff(user, data):
    from app.services.import_identity import lock_imports

    tariff = None if data == EMPTY else validate_tariff(data)
    # Match the checklist and restore lock order. FOR NO KEY UPDATE lets
    # concurrent operation receipts reference the same account safely.
    lock_imports(user.id)
    db.session.refresh(user, attribute_names=['preferences'], with_for_update={'key_share': True})
    prefs = dict(user.preferences or {})
    if tariff is None:
        prefs.pop(PREFERENCE, None)
    else:
        prefs[PREFERENCE] = tariff
    user.preferences = prefs
