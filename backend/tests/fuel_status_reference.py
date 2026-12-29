"""Full-history reference independent of the API's page and status queries."""

from app.models import FuelEntry, Vehicle
from app.services.fuel_efficiency import measure_fills


def full_statuses(user_id, *vehicle_ids):
    """Walk each vehicle separately, preserving chronological order within it."""
    statuses = {}
    for vehicle_id in vehicle_ids:
        vehicle = Vehicle.query.filter_by(id=vehicle_id, user_id=user_id).one()
        history = (FuelEntry.query.filter_by(user_id=user_id, vehicle_id=vehicle_id)
                   .with_entities(FuelEntry.id, FuelEntry.odometer, FuelEntry.liters, FuelEntry.full_tank,
                                  FuelEntry.fuel_type)
                   .order_by(FuelEntry.date, FuelEntry.id))
        for entry, measurement in measure_fills(history, vehicle.distance_unit):
            statuses[entry.id] = measurement.status
    return statuses


def assert_statuses(rows, expected, ids):
    """Match the requested IDs exactly, even when the response has date ties."""
    actual = {row['id']: row['measurement_status'] for row in rows}
    assert len(actual) == len(rows), 'duplicate fuel entry in response'
    assert actual == {entry_id: expected[entry_id] for entry_id in ids}
