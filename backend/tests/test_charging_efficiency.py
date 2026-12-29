"""Exercise period comparisons with real joined rows and the expense endpoint."""
from datetime import date, timedelta
from decimal import Decimal

import pytest

from app import db
from app.models import ChargingEntry, FuelEntry, User, Vehicle
from app.services.charging_efficiency import charging_comparison
from tests.benchmark_api import sql_meter
from tests.test_charging import create, garage


START = date(2025, 1, 31)
END = date(2025, 12, 31)


def charge(car, day, road, energy='20', amount='5', **values):
    bill = Decimal(amount) if amount is not None else None
    fields = dict(date=START + timedelta(days=day), user_id=car.user_id, vehicle_id=car.id,
                  energy_basis='metered', energy_kwh=Decimal(energy) if energy else None,
                  odometer=road, location_type='home', measurement_point='charger',
                  end_charge_percent=80, history_complete=True, currency='GBP',
                  amount=bill, cost_basis='billed' if bill is not None else 'unknown', billed_total=bill)
    row = ChargingEntry(**(fields | values))
    db.session.add(row)
    return row


@pytest.fixture
def ev(user):
    car = Vehicle(name='EV', user_id=user.id, fuel_type='electric', distance_unit='km')
    db.session.add(car)
    db.session.flush()
    return car


def compare(car, rates=None):
    return charging_comparison(car, START, END, 'GBP', rates or {})


def test_real_page_includes_all_period_top_ups_but_not_the_opening_bill(client, garage, auth_headers):
    auth, car, path = garage
    car.fuel_type = 'electric'
    db.session.commit()
    url = path.removesuffix('charging') + 'expense-records?year=2025&category='

    def read(query='charging'):
        response = client.get(url + query, headers=auth)
        assert response.status_code == 200
        if query.startswith('charging'):
            assert 'no-store' in response.headers['Cache-Control']
        return response.json

    assert read()['charging_comparison']['meters'] == []
    assert 'charging_comparison' not in read('fuel')
    create(client, garage, date='2025-01-31', measurement_point='charger', energy_kwh='7',
           odometer=1000, end_charge_percent='80.00', billed_total='7')
    # Deliberately create in reverse order. Only the owner's sequence counts.
    create(client, garage, date='2025-02-01', session_order=2, energy_kwh='17.655',
           location_type='public', measurement_point='charger', history_complete=True, odometer=1200,
           end_charge_percent=80, billed_total='6.20', fixed_fee='1.50', tariff_per_kwh='0.25')
    create(client, garage, date='2025-02-01', session_order=1, measurement_point='charger',
           energy_kwh='12.345', history_complete=True, tariff_per_kwh='0.25')
    first = read('charging&per_page=1')['charging_comparison']
    meter, = first['meters']
    assert meter == dict(measurement_point='charger', metered_kwh='37.000', measured_kwh='30.000',
                         distance=200, intervals=1, kwh_per_100_km='15.00', kwh_per_100_mi='24.14',
                         cost_per_km='0.0465', cost_per_mi='0.0748',
                         home=dict(matched=2, sessions=2, cost_per_kwh='0.5216'),
                         public=dict(matched=1, sessions=1, cost_per_kwh='0.3512'))
    assert read('charging&per_page=1&page=3')['charging_comparison'] == first
    month, = read('charging&month=2')['charging_comparison']['meters']
    assert month['distance'] is None and month['metered_kwh'] == '30.000'
    assert month['kwh_per_100_km'] is month['cost_per_mi'] is None
    assert month['home']['cost_per_kwh'] == '0.2503'

    other = User(username='different', email='different@example.invalid', password_hash='unused')
    db.session.add(other)
    db.session.flush()
    charge(car, 1, 1300, user_id=other.id)
    second = Vehicle(user_id=car.user_id, name='Other EV')
    db.session.add(second)
    db.session.flush()
    charge(second, 1, 1300)
    car.archived = True
    db.session.commit()
    assert client.get(url + 'charging', headers=auth_headers(other.id)).status_code == 404
    assert read()['charging_comparison'] == first


@pytest.mark.parametrize('unit', ['miles', 'mi'])
def test_miles_converted_once_with_weighted_adjacent_windows(ev, unit):
    ev.distance_unit = unit
    charge(ev, 0, 0, history_complete=None, amount=None)
    charge(ev, 1, 100)
    first, = compare(ev)['meters']
    assert (first['kwh_per_100_km'], first['kwh_per_100_mi']) == ('12.43', '20.00')
    assert (first['cost_per_km'], first['cost_per_mi']) == ('0.0311', '0.0500')
    charge(ev, 2, 300, '25', '10')
    result, = compare(ev)['meters']
    assert (result['intervals'], result['measured_kwh'], result['distance']) == (2, '45.000', 300)
    assert (result['kwh_per_100_km'], result['kwh_per_100_mi']) == ('9.32', '15.00')


@pytest.mark.parametrize('gap', [
    {'end_charge_percent': None}, {'end_charge_percent': '80.01'}, {'odometer': None},
    {'odometer': 1000}, {'odometer': 900}, {'history_complete': False}, {'history_complete': None},
    {'measurement_point': 'unknown'}, {'measurement_point': 'supply'},
    {'energy_basis': 'estimated', 'measurement_point': 'unknown'},
    {'energy_basis': 'unknown', 'energy_kwh': None, 'measurement_point': 'unknown'},
])
def test_no_interpolation_or_zero_fallback(ev, gap):
    charge(ev, 0, 1000)
    charge(ev, 1, 1200, **gap)
    for meter in compare(ev)['meters']:
        assert meter['intervals'] == 0
        for key in ('distance', 'measured_kwh', 'kwh_per_100_km', 'kwh_per_100_mi', 'cost_per_mi', 'cost_per_km'):
            assert meter[key] is None


def test_gaps_do_not_bridge_and_a_clean_boundary_restarts_measurement(ev):
    charge(ev, 0, 1000, '7')
    charge(ev, 1, None, '12.345', energy_basis='estimated', measurement_point='unknown', end_charge_percent=None)
    charge(ev, 2, 1200, '17.655')
    partial = compare(ev)
    assert partial['estimated_kwh'] == '12.345' and partial['estimated_count'] == 1
    assert partial['meters'][0]['metered_kwh'] == '24.655' and partial['meters'][0]['distance'] is None
    charge(ev, 3, 900, end_charge_percent=None)
    charge(ev, 4, 1400)
    charge(ev, 5, 1500, '12', measurement_point='supply')
    charge(ev, 6, 1600, '15', measurement_point='supply')
    charge(ev, 7, None, None, energy_basis='unknown', measurement_point='unknown')
    charge(ev, 8, 1800, '18', measurement_point='supply')
    result = compare(ev)
    assert result['unknown_count'] == 1
    charger, supply = result['meters']
    assert charger['distance'] is None
    assert (supply['distance'], supply['measured_kwh'], supply['kwh_per_100_km']) == (100, '15.000', '15.00')


def test_first_matching_level_wins_without_reusing_partial_charges(ev):
    charge(ev, 0, 0)
    charge(ev, 1, 50, '5', end_charge_percent=60)
    charge(ev, 2, 200, '25')
    charge(ev, 3, 250, '4', end_charge_percent=60)
    charge(ev, 4, 300, '5', end_charge_percent=60)
    measured, = compare(ev)['meters']
    assert (measured['intervals'], measured['distance'], measured['measured_kwh']) == (2, 250, '35.000')


def test_known_prices_match_their_own_meter_location_and_currency(ev):
    charge(ev, 0, 0, '7', None)
    charge(ev, 1, 100, '10', '0.01', currency='EUR')
    charge(ev, 2, 200, '10', '0.01', currency='EUR')
    charge(ev, 3, 300, '10', '0', currency='JPY', location_type='public')
    charge(ev, 4, 400, '50', '-1', location_type='unknown')
    missing = compare(ev)
    row, = missing['meters']
    assert missing['rate_status'] == 'missing'
    assert row['home'] == dict(sessions=3, matched=0, cost_per_kwh=None)
    assert row['public']['cost_per_kwh'] == '0.0000'
    assert row['cost_per_km'] is None and row['kwh_per_100_km'] == '20.00'
    converted, = compare(ev, {'GBP': '0.50'})['meters']
    assert converted['home'] == dict(sessions=3, matched=2, cost_per_kwh='0.0010')
    assert converted['cost_per_km'] == '-0.0025'
    charge(ev, 5, 500, '5', None)
    partial, = compare(ev, {'GBP': '0.50'})['meters']
    assert partial['cost_per_km'] is partial['cost_per_mi'] is None and partial['distance'] == 500


def test_ambiguous_day_or_pending_fuel_invalidates_the_whole_day(ev):
    charge(ev, 0, 0)
    charge(ev, 1, 100, session_order=1)
    last = charge(ev, 1, 200)
    charge(ev, 2, 300)
    assert compare(ev)['meters'][0]['distance'] is None
    last.session_order = 1
    assert compare(ev)['meters'][0]['distance'] is None
    last.session_order = 2
    assert compare(ev)['meters'][0]['distance'] == 300
    db.session.add(FuelEntry(date=START + timedelta(days=1), fuel_type=' Electric ', vehicle_id=ev.id,
                             user_id=ev.user_id, liters=20, full_tank=True, odometer=150))
    assert compare(ev)['meters'][0]['distance'] is None


def test_plugin_requires_independent_positive_counters_and_keeps_liquid_separate(ev):
    ev.fuel_type = 'plugin_hybrid'
    charge(ev, 0, 200, electric_odometer=100)
    close = charge(ev, 2, 400, '12', '3')
    for day, road, liters in [(0, 200, 50), (1, None, 1), (2, 400, 5)]:
        db.session.add(FuelEntry(date=START + timedelta(days=day), fuel_type='petrol', vehicle_id=ev.id,
                                 user_id=ev.user_id, liters=liters, full_tank=road is not None, odometer=road))
    for reading in (None, 100, 99, 301):
        close.electric_odometer = reading
        result = compare(ev)
        assert result['liquid'] == dict(distance=200, liters_per_100_km='3.00')
        assert result['meters'][0]['distance'] is None
    close.electric_odometer = 180
    result = compare(ev)
    assert result['monthly'] == [
        dict(month=1, liters='50.00', metered_kwh={'charger': '20.000'}),
        dict(month=2, liters='6.00', metered_kwh={'charger': '12.000'}),
    ]
    measured, = result['meters']
    assert (measured['distance'], measured['kwh_per_100_km'], measured['cost_per_km']) == (80, '15.00', '0.0375')
    charge(ev, 1, 210, '1', electric_odometer=111, end_charge_percent=None)
    assert compare(ev)['meters'][0]['distance'] is None
    ev.fuel_type = 'hybrid'
    assert compare(ev)['meters'][0]['distance'] is None
    ev.distance_unit = 'unverified'
    assert compare(ev)['liquid']['distance'] is None


def test_hybrid_series_excludes_pending_estimates_and_does_not_invent_zero(ev):
    ev.fuel_type = 'plugin_hybrid'
    charge(ev, 0, 0, measurement_point='supply', electric_odometer=0)
    charge(ev, 0, 0, '10')
    charge(ev, 1, 100, '15', energy_basis='estimated', measurement_point='unknown')
    db.session.add(FuelEntry(user_id=ev.user_id, vehicle_id=ev.id, date=START, fuel_type='electric', liters=60))
    db.session.add(FuelEntry(user_id=ev.user_id, vehicle_id=ev.id, date=END, fuel_type='petrol', liters=10))
    assert compare(ev)['monthly'] == [
        dict(month=1, liters=None, metered_kwh={'supply': '20.000', 'charger': '10.000'}),
        dict(month=2, liters=None, metered_kwh={}),
        dict(month=12, liters='10.00', metered_kwh={}),
    ]


def test_zero_counter_and_rounding_use_unrounded_rate_and_exact_mile(ev):
    ev.fuel_type = 'plugin_hybrid'
    charge(ev, 0, 0, electric_odometer=0)
    charge(ev, 1, 100, '10.005', electric_odometer=100)
    measured, = compare(ev)['meters']
    assert (measured['kwh_per_100_km'], measured['kwh_per_100_mi']) == ('10.01', '16.10')
    ev.fuel_type = 'electric'
    assert compare(ev)['meters'][0]['distance'] is None


def test_large_ordered_day_one_projection_and_no_entries_after_batch_lost(ev):
    for index in reversed(range(600)):
        charge(ev, 0, index * 10, '1.505', session_order=index + 1)
    db.session.flush()
    with sql_meter(db.engine) as measure, measure() as count:
        row, = compare(ev)['meters']
    assert count.sql == 1
    assert (row['intervals'], row['distance'], row['kwh_per_100_km']) == (599, 5990, '15.05')
    charge(ev, 0, 6000, session_order=600)
    assert compare(ev)['meters'][0]['distance'] is None
