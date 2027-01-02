"""The vehicle a fleet-list row belongs to, as the row is shown.

The fleet lists took a row's name and distance unit from the active vehicles, so a row of an
archived car showed no name and its miles as kilometres (FIX-170). Each row now carries its own
vehicle's name and unit, read with the row.
"""


def with_parent_vehicle(row, payload):
    """`payload` with the name and distance unit of the vehicle `row` belongs to, archived or not."""
    vehicle = row.vehicle
    return {**payload, 'vehicle_name': vehicle.name if vehicle else None,
            'distance_unit': vehicle.distance_unit if vehicle else None,
            'vehicle_archived': bool(vehicle.archived) if vehicle else None}
