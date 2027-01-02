"""FIX-185, server side of the forms' change: an edit that names no currency leaves an unknown one unknown."""
import uuid
from datetime import date
from decimal import Decimal

import pytest
from sqlalchemy import null

from app import db
from app.models import ConsumableEntry, Entry, ParkingEntry, RepairEntry, ServiceEntry, TaxEntry, Vehicle
from app.services.expense_ledger import summarize_expenses

FIRST_OF_MARCH = date(2026, 3, 1)
AMOUNT = Decimal('31')
RESOURCES = {
    'services': (ServiceEntry, {'service_type': 'oil_change'}),
    'repairs': (RepairEntry, {'repair_type': 'brakes', 'description': 'Pads'}),
    'parking': (ParkingEntry, {'parking_type': 'street'}),
    'taxes': (TaxEntry, {'tax_type': 'road_tax'}),
    'consumables': (ConsumableEntry, {'consumable_type': 'tire'}),
}


def mutation_headers(auth_headers, user, revision):
    return {**auth_headers(user.id), 'Idempotency-Key': uuid.uuid4().hex, 'X-GearCargo-Mutation-Version': '1',
            'If-Match': f'"{revision}"'}


@pytest.mark.parametrize('resource', sorted(RESOURCES))
def test_saving_only_the_notes_leaves_an_unknown_currency_unknown(client, user, auth_headers, resource):
    model, fields = RESOURCES[resource]
    vehicle = Vehicle(user_id=user.id, name='Car')
    db.session.add(vehicle)
    db.session.flush()
    entry = model(user_id=user.id, vehicle_id=vehicle.id, date=FIRST_OF_MARCH, amount=AMOUNT, currency=null(), **fields)
    db.session.add(entry)
    db.session.commit()

    response = client.put(f'/api/{resource}/{entry.id}', headers=mutation_headers(auth_headers, user, entry.revision),
                          json={'notes': 'Edited note'})

    assert response.status_code == 200, response.json
    db.session.expire_all()
    stored = db.session.get(Entry, entry.id)
    assert (stored.notes, stored.currency, stored.amount) == ('Edited note', None, AMOUNT)
    summary = summarize_expenses([vehicle.id], user.chosen_currency, {}, start=FIRST_OF_MARCH, end=FIRST_OF_MARCH)
    assert summary['recorded_total'] == 0 and summary['unconverted'] == {'UNKNOWN': 31.0}
