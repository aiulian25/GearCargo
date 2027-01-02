"""FIX-191: grams of CO2 per kilometre use the fuel and the distance of the same measured windows."""
import pytest

from app import db
from app.models import Vehicle

PETROL_KG_PER_LITRE = 2.31
KM_PER_MILE = 1.609344


@pytest.fixture
def car(client, user, auth_headers):
    headers = auth_headers(user.id)

    def with_fills(*fills, distance_unit='km'):
        vehicle = Vehicle(user_id=user.id, name='Car', make='Acme', model='Road', fuel_type='petrol',
                          current_mileage=0, distance_unit=distance_unit)
        db.session.add(vehicle)
        db.session.commit()
        for day, (odometer, litres, full) in enumerate(fills, start=1):
            created = client.post('/api/fuel', headers=headers, json={
                'vehicle_id': vehicle.id, 'date': f'2026-01-{day:02d}', 'odometer': odometer, 'liters': litres,
                'total_price': litres * 1.5, 'full_tank': full})
            assert created.status_code == 201, created.get_json()
        health = client.get(f'/api/vehicles/{vehicle.id}/health', headers=headers).get_json()
        return health['carbon_footprint'], health['cost_efficiency']

    return with_fills


def test_the_opening_fill_is_not_counted_against_the_measured_distance(car):
    carbon, _ = car((1000, 40, True), (1100, 10, True))

    assert carbon['avg_efficiency'] == 10.0
    assert carbon['co2_per_km_grams'] == 231.0
    assert carbon['total_co2_kg'] == round(50 * PETROL_KG_PER_LITRE, 1)  # every litre bought, kept apart


def test_an_unfinished_trip_does_not_change_the_rate(car):
    carbon, _ = car((1000, 40, True), (1100, 10, True), (1110, 20, False))

    assert carbon['co2_per_km_grams'] == 231.0


def test_miles_readings_give_grams_per_kilometre(car):
    carbon, _ = car((1000, 40, True), (1100, 10, True), distance_unit='miles')

    assert carbon['co2_per_km_grams'] == pytest.approx(231.0 / KM_PER_MILE, abs=0.1)


def test_a_single_fill_has_no_measured_rate(car):
    carbon, _ = car((1000, 40, True))

    assert carbon['co2_per_km_grams'] is None
