"""F05-A worked examples from docs/CHARGING.md.

Check the charging cost service, units and money helpers against the
specified examples. Only the historical cases exercise persisted records.
"""
from datetime import date
from decimal import Decimal, ROUND_HALF_UP

import pytest

from app import db
from app.models import FuelEntry, Vehicle
from app.services.charging import session_cost
from app.services.currency import convert, money
from app.services.domain_validation import validate_field
from app.services.expense_ledger import aggregate, load_expenses, summarize_expenses
from app.services.expense_views import detail_page
from app.utils.units import distance_to_km, volume_to_liters


@pytest.mark.parametrize('kwh, tariff, fee, billed, expected', [
    ('12.345', '0.234567', '0.00', None, '2.90'),     # Home meter
    ('20.000', '0.250000', '1.50', None, '6.50'),     # Public, including fee
    ('20.000', '0.250000', '1.50', '6.20', '6.20'),   # Final bill includes fee
    ('8.000', '0.250000', '1.50', '0.00', '0.00'),    # Waived in full
    ('8.000', '0.000000', '1.50', None, '1.50'),      # Only energy is free
    ('3.000', '0.335000', '0.00', None, '1.01'),      # Half a cent
    ('6.000', None, '1.50', None, None),              # A fee alone is incomplete
    (None, None, '0.00', '4.00', '4.00'),             # Bill without kWh
])
def test_charge_cost_examples(kwh, tariff, fee, billed, expected):
    _, result = session_cost(energy_kwh=Decimal(kwh) if kwh is not None else None,
                             tariff_per_kwh=Decimal(tariff) if tariff is not None else None,
                             fixed_fee=Decimal(fee), billed_total=Decimal(billed) if billed is not None else None)
    assert result == (Decimal(expected) if expected is not None else None)


def test_conversion_rounds_once_per_record_before_adding():
    rates = {'GBP': '0.50'}
    charges = [money('0.01'), money('0.01')]
    assert sum(convert(value, 'EUR', 'GBP', rates) for value in charges) == Decimal('0.02')
    assert convert(sum(charges), 'EUR', 'GBP', rates) == Decimal('0.01')
    assert convert('6.50', 'EUR', 'GBP', {}) is None
    assert convert('0.00', 'EUR', 'GBP', {}) == 0


def _per_100(energy, distance):
    # Round only the displayed rate. Never round the denominator or a component rate.
    return (100 * energy / distance).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP)


def test_ev_windows_weight_distance_in_km_and_exclude_opening_charge():
    # Opening at 1,000 km, a partial session, then the same charge level at 1,200 km.
    opening, partial, closing = map(Decimal, ('7.000', '12.345', '17.655'))
    assert opening + partial + closing == Decimal('37.000')
    km_a = distance_to_km(1200 - 1000, 'km')
    energy_a = partial + closing
    assert 100 * energy_a / km_a == 15
    assert _per_100(energy_a, km_a / distance_to_km(1, 'mi')) == Decimal('24.14')

    km_b = distance_to_km(100 - 0, 'miles')
    energy_b = Decimal('20.000')
    assert km_b == Decimal('160.934400')
    assert _per_100(energy_b, km_b) == Decimal('12.43')
    assert _per_100(energy_a + energy_b, km_a + km_b) == Decimal('13.85')
    assert distance_to_km(100, None) is None


def test_plugin_hybrid_keeps_energy_and_distance_evidence_separate():
    electric, petrol = Decimal('12.000'), Decimal('6.00')
    total_km = distance_to_km(400 - 200, 'km')
    assert money(electric * Decimal('0.25')) + money(petrol * Decimal('1.50')) == Decimal('12.00')
    assert 100 * petrol / total_km == 3  # Per 100 km of mixed travel
    electric_km = distance_to_km(80, 'km')  # Independent electric-only counter
    assert 100 * electric / electric_km == 15
    assert 100 * electric / total_km == 6  # Would mislabel the mixed distance


@pytest.mark.parametrize('standard, input_price, liters, price, recomputed', [
    ('us_gallons', '0.25', '75.71', '0.066', '5.00'),
    ('imperial_gallons', '0.25', '90.92', '0.055', '5.00'),
    ('imperial_gallons', '0.28', '90.92', '0.062', '5.64'),
])
def test_old_input_can_be_scaled_despite_an_electric_label(standard, input_price, liters, price, recomputed):
    volume = volume_to_liters(20, standard)
    unit_price = Decimal(input_price) / volume_to_liters(1, standard)
    assert validate_field(FuelEntry, 'liters', volume) == Decimal(liters)
    assert validate_field(FuelEntry, 'price_per_liter', unit_price) == Decimal(price)
    # A matching bill cannot establish the unit. Repricing can even change the bill.
    assert money(Decimal(liters) * Decimal(price)) == Decimal(recomputed)


def test_historical_money_is_counted_once_across_current_ledger_reads(user):
    user.currency = 'GBP'
    car = Vehicle(user_id=user.id, name='Historical EV', distance_unit='miles', fuel_type='electric')
    db.session.add(car)
    db.session.flush()
    day = date(2025, 4, 30)
    # Same date and label do not identify duplicates. Only null falls back.
    values = [('5.00', '4.99'), ('0.00', '5.00'), (None, '2.50'), ('-1.00', '1.00')]
    for total, amount in values:
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=car.id, date=day, currency='GBP',
                                 fuel_type='electric', liters=Decimal('75.71'), price_per_liter=Decimal('0.066'),
                                 total_price=Decimal(total) if total is not None else None, amount=Decimal(amount)))
        db.session.flush()  # Make same-day ordering by entry ID explicit.
    db.session.commit()

    rows = load_expenses([car.id], day, day)
    assert [r.amount for r in rows] == list(map(Decimal, ['5.00', '0.00', '2.50', '-1.00']))
    summary = summarize_expenses([car.id], 'GBP', {}, day, day)
    assert summary == aggregate(rows, 'GBP', {}, day, day)
    assert summary['entry_counts']['total'] == 4
    assert summary['recorded_total'] == summary['totals']['fuel'] == 6.50
    assert [(m['month'], m['total']) for m in summary['monthly']] == [('2025-04', 6.50)]
    page = detail_page(car, user, 'fuel', day, day)
    assert page['total'] == 4 and page['page_total'] == 6.50
    assert [r['period_amount'] for r in page['records']] == [-1.00, 2.50, 0.00, 5.00]
    assert load_expenses([car.id], date(2025, 5, 1), date(2025, 5, 31)) == []
