"""The vehicle Health card and the Charts page show one lifetime cost per distance, in the vehicle's own unit.

Before, the Health card divided fuel, service and repairs by the sum of fill-to-fill trips and showed it per km for a
miles car, so it disagreed with Charts, and a reading that went backwards counted the same miles twice.
"""
from datetime import date

import pytest

from app import db
from app.models import FuelEntry, ParkingEntry, TaxEntry, Vehicle

FILLS = ((1000, 1), (1500, 10), (1400, 11), (2000, 20))
FILL_PRICE = 50
TAX = 120
PARKING = 30
CURRENCY = 'GBP'
ODOMETER_SPAN = 2000 - 1000


def entry_date(day):
    return date(2026, 1, day)


def test_health_shows_the_charts_cost_per_distance_in_the_vehicle_unit(client, user, auth_headers):
    vehicle = Vehicle(user_id=user.id, name='Miles car', distance_unit='miles')
    db.session.add(vehicle)
    db.session.flush()
    for odometer, day in FILLS:
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=entry_date(day), odometer=odometer,
                                 liters=40, full_tank=True, amount=FILL_PRICE, total_price=FILL_PRICE,
                                 currency=CURRENCY))
    db.session.add(TaxEntry(user_id=user.id, vehicle_id=vehicle.id, date=entry_date(5), amount=TAX, currency=CURRENCY))
    db.session.add(ParkingEntry(user_id=user.id, vehicle_id=vehicle.id, date=entry_date(6), amount=PARKING,
                                currency=CURRENCY))
    db.session.commit()
    headers = auth_headers(user.id)

    health = client.get(f'/api/vehicles/{vehicle.id}/health', headers=headers).get_json()['cost_efficiency']
    charts = client.get(f'/api/vehicles/{vehicle.id}/cost-analytics', headers=headers).get_json()

    every_expense = len(FILLS) * FILL_PRICE + TAX + PARKING
    assert health['distance_unit'] == 'miles'
    assert health['total_distance'] == charts['total_distance'] == ODOMETER_SPAN
    assert health['total_costs'] == pytest.approx(every_expense)
    assert health['cost_per_distance'] == charts['cost_per_distance_lifetime'] == pytest.approx(
        every_expense / ODOMETER_SPAN)
