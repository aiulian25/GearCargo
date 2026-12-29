"""Versioned maintenance examples and per-vehicle wear thresholds.

Templates are editable starting points, never selected from a vehicle's fuel
type. Only the explicit choices in the existing vehicle JSON column persist.
"""
from decimal import Decimal, ROUND_HALF_UP

from app.utils.entryparse import InvalidFieldError, INVALID_NUMBER_KEY, parse_optional_int
from app.utils.units import KM_PER_MILE, distance_unit


TEMPLATE_VERSION = 1
DISABLED = 'disabled'
MAX_INTERVAL = 500000
EXAMPLE_NOTICE = "These intervals are examples. Check the manufacturer's schedule for your vehicle."

# Preserve the original kilometre defaults for every vehicle until opt-in.
MAINTENANCE_INTERVALS = {
    'oil_change': 10000,
    'air_filter': 20000,
    'cabin_filter': 25000,
    'brake_pads': 50000,
    'brake_fluid': 40000,
    'transmission_fluid': 60000,
    'coolant': 50000,
    'spark_plugs': 40000,
    'timing_belt': 100000,
    'tires': 50000,
    'battery': 50000,
}

# Map service types to component health keys (for direct matching)
SERVICE_TYPE_TO_COMPONENTS = {
    'oil_change': ['oil_change'],
    'tire_rotation': ['tires'],
    'brake_service': ['brake_pads', 'brake_fluid'],
    'air_filter': ['air_filter'],
    'cabin_filter': ['cabin_filter'],
    'spark_plugs': ['spark_plugs'],
    'transmission': ['transmission_fluid'],
    'coolant': ['coolant'],
    'timing_belt': ['timing_belt'],
    'inspection': [],
    'full_service': ['oil_change', 'air_filter', 'cabin_filter', 'brake_pads', 'brake_fluid',
                     'transmission_fluid', 'coolant', 'spark_plugs', 'tires', 'battery'],
    'other': [],
}

# Generic examples only. Hybrid assumes a petrol engine. Electric retains
# cabin filtration, brakes, coolant, tyres and the auxiliary battery.
_EXCLUSIONS = {
    'petrol': (),
    'diesel': ('spark_plugs',),
    'hybrid': (),
    'electric': ('oil_change', 'air_filter', 'spark_plugs', 'timing_belt', 'transmission_fluid'),
}


def _default_miles(km):
    steps = Decimal(km) / (500 * KM_PER_MILE)
    return max(1, int(steps.to_integral_value(rounding=ROUND_HALF_UP))) * 500


_DEFAULTS = {
    'km': MAINTENANCE_INTERVALS,
    'miles': {key: _default_miles(km) for key, km in MAINTENANCE_INTERVALS.items()},
}


def require_unit(unit):
    normalized = distance_unit(unit)
    if normalized is None:
        raise InvalidFieldError('validation.invalidValue', 'Choose kilometres or miles.', 'distance_unit')
    return normalized


def templates(unit):
    """Return independent, complete copies in the requested unit."""
    unit = require_unit(unit)
    return {
        'version': TEMPLATE_VERSION,
        'distance_unit': unit,
        'notice': EXAMPLE_NOTICE,
        'templates': {
            name: {**_DEFAULTS[unit], **dict.fromkeys(excluded, DISABLED)}
            for name, excluded in _EXCLUSIONS.items()
        },
    }


def validate_intervals(raw):
    """Normalize the sparse replacement map. Only a top-level null is a reset."""
    if not isinstance(raw, dict):
        raise InvalidFieldError('validation.invalidValue', 'Maintenance intervals must be an object.')
    result = {}
    for key, value in raw.items():
        if key not in MAINTENANCE_INTERVALS:
            raise InvalidFieldError('validation.invalidValue', 'Unknown maintenance component.')
        if value == DISABLED:
            result[key] = DISABLED
        else:
            number = parse_optional_int(value, limits=(1, MAX_INTERVAL))
            if number is None:
                raise InvalidFieldError(INVALID_NUMBER_KEY, 'An interval must be a positive whole number.')
            result[key] = number
    return result


def confirmed_intervals(vehicle):
    """Return explicit distances or None for every enabled component."""
    overrides = vehicle.maintenance_intervals
    if not isinstance(overrides, dict):
        overrides = {}
    unit = distance_unit(vehicle.distance_unit)
    result = {}
    for key in MAINTENANCE_INTERVALS:
        value = overrides.get(key)
        if value == DISABLED:
            continue
        valid = (unit and type(value) in (int, float) and 1 <= value <= MAX_INTERVAL
                 and int(value) == value)
        result[key] = int(value) if valid else None
    return result


def effective_intervals(vehicle):
    """Health may inherit examples. Scheduling requires a confirmed distance."""
    unit = distance_unit(vehicle.distance_unit)
    if unit is None:
        return {}
    return {key: value or _DEFAULTS[unit][key]
            for key, value in confirmed_intervals(vehicle).items()}
