"""FIX-014: the forms no longer ask for "Remind me"; values already stored are kept.

Nothing reads the value to decide an alert (the account alert window does), so
the field is not offered any more. It stays in the database, in the API and in
personal backups, and renewals keep copying it.
"""
from datetime import timedelta

import pytest

from app import db
from app.models import ParkingEntry, TaxEntry
from app.routes.backup import gather_user_data
from app.services import process_recurring_tax_entries
from app.utils.timeutils import utc_today
from tests.test_mutation_retries import car, operation

CHOSEN_EARLIER = 14
DEFAULTS = {'/api/taxes': 30, '/api/parking': 7}


def body(path, vehicle, **extra):
    today = utc_today().isoformat()
    common = {'vehicle_id': vehicle.id, 'date': today, 'amount': 40, 'currency': 'EUR', **extra}
    if path == '/api/taxes':
        return {**common, 'tax_type': 'road_tax'}
    return {**common, 'parking_type': 'monthly', 'location': 'Residents zone'}


@pytest.mark.parametrize('path', DEFAULTS)
def test_a_save_without_the_field_keeps_what_is_stored(client, user, auth_headers, path):
    auth = auth_headers(user.id)
    vehicle = car(user)
    fresh = client.post(path, headers=operation(auth), json=body(path, vehicle))
    assert fresh.status_code == 201, fresh.json
    assert fresh.json['entry']['reminder_days'] == DEFAULTS[path]

    earlier = client.post(path, headers=operation(auth), json=body(path, vehicle, reminder_days=CHOSEN_EARLIER))
    entry = earlier.json['entry']
    assert entry['reminder_days'] == CHOSEN_EARLIER
    edited = client.put(f'{path}/{entry["id"]}', headers=operation(auth, entry['revision']), json={'amount': 45})
    assert edited.status_code == 200, edited.json
    assert edited.json['entry']['reminder_days'] == CHOSEN_EARLIER


def test_stored_values_travel_in_a_backup_and_onto_the_next_payment(app, user):
    vehicle = car(user)
    last_month = utc_today() - timedelta(days=31)
    db.session.add(TaxEntry(user_id=user.id, vehicle_id=vehicle.id, date=last_month, amount=40, tax_type='road_tax',
                            recurring=True, recurrence_type='monthly', next_due_date=utc_today(),
                            reminder_days=CHOSEN_EARLIER))
    db.session.add(ParkingEntry(user_id=user.id, vehicle_id=vehicle.id, date=last_month, amount=40,
                                parking_type='monthly', reminder_days=CHOSEN_EARLIER))
    db.session.commit()

    exported = gather_user_data(user, False)['vehicles'][0]
    assert [row['reminder_days'] for row in exported['tax_entries']] == [CHOSEN_EARLIER]
    assert [row['reminder_days'] for row in exported['parking_entries']] == [CHOSEN_EARLIER]

    process_recurring_tax_entries(app)
    db.session.expire_all()
    assert TaxEntry.query.count() == 2
    assert {row.reminder_days for row in TaxEntry.query} == {CHOSEN_EARLIER}
