"""FIX-189: a fill created without a price has an unknown cost, the same as one edited to have none."""
from decimal import Decimal

import pytest

from app import db
from app.models import FuelEntry, Vehicle

FILL = {'date': '2026-03-01', 'liters': 10, 'odometer': 1000}


@pytest.fixture
def garage(client, user, auth_headers):
    vehicle = Vehicle(user_id=user.id, name='Car', make='Acme', model='Road', current_mileage=0, distance_unit='km')
    db.session.add(vehicle)
    db.session.commit()
    headers, vehicle_id = auth_headers(user.id), vehicle.id

    def create(**prices):
        response = client.post('/api/fuel', headers=headers, json={**FILL, 'vehicle_id': vehicle_id, **prices})
        assert response.status_code == 201, response.get_json()
        db.session.remove()
        return FuelEntry.query.order_by(FuelEntry.id.desc()).first()

    def stats():
        return client.get('/api/fuel/stats', headers=headers).get_json()

    return create, stats


def stored(entry):
    return entry.total_price, entry.amount


def test_a_fill_created_without_any_price_has_an_unknown_cost(garage):
    create, stats = garage

    entry = create()

    assert stored(entry) == (None, None)
    reported = stats()
    assert reported['cost_complete'] is False and reported['unpriced_count'] == 1


def test_an_explicitly_empty_total_is_unknown_too(garage):
    create, stats = garage

    assert stored(create(total_price=None)) == (None, None)
    assert stats()['cost_complete'] is False


@pytest.mark.parametrize('prices, total', [
    ({'total_price': 0}, Decimal('0')),                      # a free fill stays free
    ({'price_per_liter': 1.5}, Decimal('15')),               # worked out from the unit price
    ({'total_price': 14.2, 'price_per_liter': 1.5}, Decimal('14.2')),
    ({'total_price': -20}, Decimal('-20')),                  # a refund
])
def test_a_fill_with_a_price_keeps_it_and_the_totals_are_complete(garage, prices, total):
    create, stats = garage

    entry = create(**prices)

    assert stored(entry) == (total, total)
    assert 'cost_complete' not in stats() or stats()['cost_complete'] is True


def test_created_and_edited_unknown_costs_are_reported_alike(garage, client, user, auth_headers):
    create, stats = garage
    headers = auth_headers(user.id)
    created_unknown_id = create().id
    priced_id = create(total_price=15).id
    edited = client.put(f'/api/fuel/{priced_id}', headers=headers, json={'total_price': None})
    assert edited.status_code == 200, edited.get_json()
    db.session.remove()

    assert stored(db.session.get(FuelEntry, priced_id)) == stored(db.session.get(FuelEntry, created_unknown_id)) == (None, None)
    assert stats()['unpriced_count'] == 2
