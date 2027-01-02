"""FIX-019: the in-app calendar shows charging sessions and consumable purchases too."""
from datetime import date
from decimal import Decimal

import pytest

from app import db
from app.models import ChargingEntry, ConsumableEntry, FuelEntry, ServiceEntry, Vehicle
from tests.test_attachment_parent_consistency import car

ONLINE_ONLY_HEADER = 'X-GearCargo-Online-Only'
DAY = date(2026, 6, 15)


def charge(user, vehicle, day=DAY, amount='6.20', **fields):
    cost = Decimal(amount) if amount is not None else None
    row = ChargingEntry(user_id=user.id, vehicle_id=vehicle.id, date=day, currency='EUR', location_type='public',
                        energy_basis='metered', energy_kwh=Decimal('20.000'), billed_total=cost, amount=cost,
                        cost_basis='billed' if cost is not None else 'unknown', **fields)
    db.session.add(row)
    db.session.commit()
    return row


def consumable(user, vehicle, day=DAY, **fields):
    row = ConsumableEntry(**{'user_id': user.id, 'vehicle_id': vehicle.id, 'date': day, 'amount': 320, 'currency': 'EUR',
                             'consumable_type': 'tire', 'title': 'Winter tyres', **fields})
    db.session.add(row)
    db.session.commit()
    return row


def entries(client, auth, start=DAY, end=DAY, vehicle=None):
    query = f'start_date={start.isoformat()}&end_date={end.isoformat()}' + (f'&vehicle_id={vehicle.id}' if vehicle else '')
    response = client.get(f'/api/calendar/entries?{query}', headers=auth)
    assert response.status_code == 200, response.json
    return response


def by_id(response):
    return {item['id']: item for item in response.json['entries']}


def test_every_kind_of_expense_on_one_date_is_in_the_calendar(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    db.session.add_all([FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=DAY, amount=50, liters=30, price_per_liter=1.6),
                        ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=DAY, amount=80, title='Service')])
    db.session.commit()
    session = charge(user, vehicle, site_name='Ionity A1')
    tyres = consumable(user, vehicle)

    found = by_id(entries(client, auth))
    assert {item['type'] for item in found.values()} == {'fuel', 'service', 'charging', 'consumable'}
    charging = found[f'charging-{session.id}']
    assert (charging['title'], charging['date'], charging['vehicle_id'], charging['cost']) == (
        'Ionity A1', DAY.isoformat(), vehicle.id, 6.2)
    assert charging['details']['energy_kwh'] == 20.0 and charging['details']['currency'] == 'EUR'
    purchase = found[f'consumable-{tyres.id}']
    assert (purchase['title'], purchase['cost'], purchase['details']['consumable_type']) == ('Winter tyres', 320.0, 'tire')
    assert all(item['vehicle_name'] for item in found.values())


def test_a_charge_with_no_known_cost_has_no_amount(client, user, auth_headers):
    vehicle = car(user)
    unpriced = charge(user, vehicle, amount=None)
    item = by_id(entries(client, auth_headers(user.id)))[f'charging-{unpriced.id}']
    assert item['cost'] is None and item['title']


def test_month_edges_the_vehicle_filter_and_archived_vehicles(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle, second, parked = car(user), car(user), car(user)
    first_day, last_day = date(2026, 6, 1), date(2026, 6, 30)
    inside = [charge(user, vehicle, first_day), charge(user, vehicle, last_day),
              consumable(user, vehicle, first_day), consumable(user, vehicle, last_day)]
    charge(user, vehicle, date(2026, 5, 31))
    consumable(user, vehicle, date(2026, 7, 1))
    other = consumable(user, second, DAY)
    charge(user, parked, DAY)
    consumable(user, parked, DAY)
    db.session.get(Vehicle, parked.id).archived = True
    db.session.commit()

    def identities(**scope):
        return sorted(item['id'] for item in entries(client, auth, first_day, last_day, **scope).json['entries'])

    expected = sorted(f'{"charging" if isinstance(row, ChargingEntry) else "consumable"}-{row.id}' for row in inside)
    assert identities(vehicle=vehicle) == expected
    assert identities() == sorted([*expected, f'consumable-{other.id}'])


def test_a_response_with_charging_rows_is_kept_out_of_the_offline_cache(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    consumable(user, vehicle)
    plain = entries(client, auth)
    assert ONLINE_ONLY_HEADER not in plain.headers
    charge(user, vehicle)
    with_charging = entries(client, auth)
    assert with_charging.headers[ONLINE_ONLY_HEADER] == '1' and 'no-store' in with_charging.headers['Cache-Control']


@pytest.mark.parametrize('kind', ['charging', 'consumable'])
def test_another_owner_s_records_stay_out(client, user, auth_headers, kind):
    from tests.test_attachment_parent_consistency import other_user
    stranger = other_user()
    foreign = car(stranger)
    (charge if kind == 'charging' else consumable)(stranger, foreign)
    assert entries(client, auth_headers(user.id)).json['entries'] == []


# FIX-259: amounts keep their sign and currency; an unknown amount and a non-financial event carry no price.
def test_amounts_keep_their_sign_and_currency_and_events_carry_no_price(client, user, auth_headers):
    from app.models import Reminder
    auth = auth_headers(user.id)
    vehicle = car(user)
    pounds = ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=DAY, amount=50, currency='GBP', title='Pounds')
    refund = ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=DAY, amount=-35, currency='GBP', title='Refund')
    dollars = ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=DAY, amount=50, currency='USD', title='Dollars')
    fill = FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=DAY, amount=40, total_price=40, liters=20, currency='EUR')
    reminder = Reminder(user_id=user.id, vehicle_id=vehicle.id, title='Check', due_date=DAY, reminder_type='custom')
    db.session.add_all([pounds, refund, dollars, fill, reminder])
    db.session.commit()
    free = charge(user, vehicle, amount='0')
    unknown = charge(user, vehicle, amount=None)

    rows = by_id(entries(client, auth))

    assert [(rows[f'service-{row.id}']['cost'], rows[f'service-{row.id}']['currency']) for row in (pounds, refund, dollars)] == [
        (50.0, 'GBP'), (-35.0, 'GBP'), (50.0, 'USD')]
    assert (rows[f'charging-{free.id}']['cost'], rows[f'charging-{unknown.id}']['cost']) == (0.0, None)
    assert rows[f'fuel-{fill.id}']['cost'] == 40.0 and rows[f'fuel-{fill.id}']['currency'] == 'EUR'
    assert '40' not in rows[f'fuel-{fill.id}']['title']
    reminder_rows = [item for item in rows.values() if item['type'] == 'reminder']
    assert reminder_rows and all(item['cost'] is None for item in reminder_rows)
