"""FIX-190: fills of unknown currency that cancel out still leave the statistics marked incomplete."""
from datetime import date
from decimal import Decimal

import pytest
from sqlalchemy import null

from app import db
from app.models import FuelEntry, Vehicle


@pytest.fixture
def fills(client, user, auth_headers):
    user.currency = 'GBP'
    vehicle = Vehicle(user_id=user.id, name='Car', make='Acme', model='Road', current_mileage=0, distance_unit='km')
    db.session.add(vehicle)
    db.session.commit()
    headers, user_id, vehicle_id = auth_headers(user.id), user.id, vehicle.id

    def stats_after(*amounts_and_currencies):
        for position, (amount, currency) in enumerate(amounts_and_currencies):
            db.session.add(FuelEntry(user_id=user_id, vehicle_id=vehicle_id, date=date(2026, 3, 1 + position), liters=10,
                                     amount=Decimal(amount), total_price=Decimal(amount),
                                     currency=currency if currency else null()))
        db.session.commit()
        return client.get('/api/fuel/stats', headers=headers).get_json()

    return stats_after


@pytest.mark.parametrize('amounts', [('10', '-10'), ('-10', '10')])
def test_unknown_currency_fills_that_cancel_out_are_still_reported_as_left_out(fills, amounts):
    stats = fills(*((amount, None) for amount in amounts), ('25', 'GBP'))

    assert (stats['converted'], stats['total_cost'], stats['unconverted']) == (False, 25.0, {'UNKNOWN': 0.0})


def test_one_unknown_currency_fill_is_reported_with_its_amount(fills):
    stats = fills(('10', None), ('25', 'GBP'))

    assert (stats['converted'], stats['total_cost'], stats['unconverted']) == (False, 25.0, {'UNKNOWN': 10.0})


def test_a_zero_amount_of_unknown_currency_leaves_nothing_out(fills):
    stats = fills(('0', None), ('25', 'GBP'))

    assert (stats['converted'], stats['total_cost'], stats['unconverted']) == (True, 25.0, {})


def test_fills_in_the_display_currency_are_complete(fills):
    stats = fills(('10', 'GBP'), ('-10', 'GBP'), ('25', 'GBP'))

    assert (stats['converted'], stats['total_cost'], stats['unconverted']) == (True, 25.0, {})
