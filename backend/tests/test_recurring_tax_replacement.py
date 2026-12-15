"""A tax made recurring replaces the recurring tax of its type on the vehicle, at once.

One recurring tax per vehicle and type is the rule. Only the daily job enforced it, by keeping
the series with the later next payment and the older record on a tie. A new plan added on the
old plan's day of the month lost its recurring flag the next morning, and the old price went on
being booked.
"""
from datetime import date

import app.services as services
from app import db
from app.models import TaxEntry
from app.routes import taxes
from tests.test_recurrence_day_of_month import TAXES_URL, add_vehicle, run

OLD_PLAN_PAID = date(2025, 9, 2)
NEW_PLAN_PAID = date(2026, 9, 2)
NEXT_PAYMENT_OF_BOTH_PLANS = date(2026, 10, 2)
ROAD_TAX = 'road_tax'
INSPECTION = 'inspection'
CREATED = 201
SAVED = 200


def _add_tax(app, user, vehicle_id, tax_type=ROAD_TAX, **fields):
    with app.app_context():
        tax = TaxEntry(user_id=user.id, vehicle_id=vehicle_id, amount=22.34, currency='GBP', status='paid',
                       title=tax_type, tax_type=tax_type, **fields)
        db.session.add(tax)
        db.session.commit()
        return tax.id


def _add_running_plan(app, user, vehicle_id, tax_type=ROAD_TAX):
    return _add_tax(app, user, vehicle_id, tax_type, date=OLD_PLAN_PAID, recurring=True,
                    recurrence_type='monthly', next_due_date=NEXT_PAYMENT_OF_BOTH_PLANS)


def _record_new_plan(client, auth_headers, user, vehicle_id, recurring=True):
    return client.post(TAXES_URL, headers=auth_headers(user.id), json={
        'vehicle_id': vehicle_id, 'tax_type': ROAD_TAX, 'amount': 24.09,
        'date': NEW_PLAN_PAID.isoformat(), 'recurring': recurring, 'recurrence_type': 'monthly',
    })


def _recurring_taxes(app, vehicle_id):
    with app.app_context():
        db.session.remove()
        rows = TaxEntry.query.filter(TaxEntry.vehicle_id == vehicle_id, TaxEntry.recurring == True)  # noqa: E712
        return sorted(row.id for row in rows)


def test_a_new_recurring_tax_replaces_the_running_one_and_stays_after_the_daily_job(
        app, client, user, auth_headers, monkeypatch):
    monkeypatch.setattr(taxes, 'utc_today', lambda: NEW_PLAN_PAID)
    vehicle_id = add_vehicle(app, user)
    old_plan_id = _add_running_plan(app, user, vehicle_id)

    response = _record_new_plan(client, auth_headers, user, vehicle_id)
    new_plan_id = response.get_json()['entry']['id']
    replaced_at_once = _recurring_taxes(app, vehicle_id)
    run(app, monkeypatch, services.process_recurring_tax_entries, NEW_PLAN_PAID)

    assert response.status_code == CREATED, response.data[:200]
    assert response.get_json()['entry']['next_due_date'] == NEXT_PAYMENT_OF_BOTH_PLANS.isoformat()
    assert replaced_at_once == [new_plan_id]
    assert _recurring_taxes(app, vehicle_id) == [new_plan_id]
    with app.app_context():
        assert db.session.get(TaxEntry, old_plan_id).next_due_date is None


def test_making_an_older_tax_recurring_replaces_the_running_one(app, client, user, auth_headers):
    vehicle_id = add_vehicle(app, user)
    _add_running_plan(app, user, vehicle_id)
    older_tax_id = _add_tax(app, user, vehicle_id, date=date(2025, 8, 9))

    response = client.put(f'{TAXES_URL}/{older_tax_id}', headers=auth_headers(user.id),
                          json={'recurring': True, 'recurrence_type': 'monthly'})

    assert response.status_code == SAVED, response.data[:200]
    assert _recurring_taxes(app, vehicle_id) == [older_tax_id]


def test_only_the_same_type_on_the_same_vehicle_is_replaced(app, client, user, auth_headers):
    vehicle_id, other_vehicle_id = add_vehicle(app, user), add_vehicle(app, user)
    inspection_id = _add_running_plan(app, user, vehicle_id, INSPECTION)
    plan_on_the_other_vehicle_id = _add_running_plan(app, user, other_vehicle_id)

    new_plan_id = _record_new_plan(client, auth_headers, user, vehicle_id).get_json()['entry']['id']

    assert _recurring_taxes(app, vehicle_id) == sorted([inspection_id, new_plan_id])
    assert _recurring_taxes(app, other_vehicle_id) == [plan_on_the_other_vehicle_id]


def test_a_tax_that_is_not_recurring_replaces_nothing(app, client, user, auth_headers):
    vehicle_id = add_vehicle(app, user)
    running_plan_id = _add_running_plan(app, user, vehicle_id)

    response = _record_new_plan(client, auth_headers, user, vehicle_id, recurring=False)

    assert response.status_code == CREATED, response.data[:200]
    assert _recurring_taxes(app, vehicle_id) == [running_plan_id]


def test_the_replaced_tax_is_sent_to_the_calendar_like_a_cancelled_one(app, client, user, auth_headers, monkeypatch):
    sent_to_the_calendar = []
    monkeypatch.setattr(taxes, 'sync_entry_to_calendar_safe',
                        lambda owner, kind, entry, action: sent_to_the_calendar.append((entry.id, action)))
    vehicle_id = add_vehicle(app, user)
    old_plan_id = _add_running_plan(app, user, vehicle_id)

    new_plan_id = _record_new_plan(client, auth_headers, user, vehicle_id).get_json()['entry']['id']

    assert sent_to_the_calendar == [(new_plan_id, 'create'), (old_plan_id, 'update')]
