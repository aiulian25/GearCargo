"""Versioned dashboard preferences. Widget order is independent of vehicle order."""

from app import db
from app.models import Vehicle


VERSION = 1
# In display order. Missing panels use their own default, including future opt-ins.
WIDGETS = {
    'fuel_prices': True,
    'garage': True,
    'due_soon': True,
    'recent_transactions': True,
    'fleet_forecast': False,
}
ACTIONS = frozenset({
    'add_fuel', 'scan_receipt', 'add_service', 'add_repair', 'add_parking',
    'add_tax', 'add_insurance', 'add_consumable',
})


def validate_layout(raw):
    """Validate and expand a v1 replacement, before resolving vehicle IDs."""
    if (not isinstance(raw, dict)
            or raw.keys() - {'version', 'widgets', 'pinned_actions', 'favourite_vehicle_id'}
            or type(raw.get('version')) is not int or raw['version'] != VERSION):
        raise ValueError('Unsupported dashboard layout.')

    widgets = raw.get('widgets')
    if not isinstance(widgets, list) or len(widgets) > len(WIDGETS):
        raise ValueError('Invalid dashboard widgets.')
    ordered = {}
    for widget in widgets:
        if (not isinstance(widget, dict) or widget.keys() != {'id', 'visible'}
                or not isinstance(widget['id'], str) or widget['id'] not in WIDGETS
                or widget['id'] in ordered or not isinstance(widget['visible'], bool)):
            raise ValueError('Each dashboard widget needs a unique known ID and visibility.')
        ordered[widget['id']] = widget['visible']
    for name, visible in WIDGETS.items():
        ordered.setdefault(name, visible)

    actions = raw.get('pinned_actions')
    if (not isinstance(actions, list) or len(actions) > len(ACTIONS)
            or any(not isinstance(action, str) or action not in ACTIONS for action in actions)
            or len(set(actions)) != len(actions)):
        raise ValueError('Pinned actions must be unique known dashboard actions.')

    favourite = raw.get('favourite_vehicle_id')
    if favourite is not None and (type(favourite) is not int or not 1 <= favourite <= 2_147_483_647):
        raise ValueError('Invalid favourite vehicle.')
    return {
        'version': VERSION,
        'widgets': [{'id': name, 'visible': visible} for name, visible in ordered.items()],
        'pinned_actions': list(actions),
        'favourite_vehicle_id': favourite,
    }


def active_vehicle_id(user, vehicle_id, *, lock=False):
    """Resolve a local ID with the same eligibility rules on save and restore."""
    if vehicle_id is None:
        return None
    query = db.session.query(Vehicle.id).filter_by(id=vehicle_id, user_id=user.id, archived=False)
    if lock:
        query = query.with_for_update()
    return query.scalar()


def _stored_layout(user):
    preferences = user.preferences
    if isinstance(preferences, dict) and 'dashboard_layout' in preferences:
        try:
            return validate_layout(preferences['dashboard_layout'])
        except ValueError:
            pass  # Unreadable or newer version. Leave the stored value intact.
    return None


def profile_layout(user):
    """Resolve the favourite in the profile's existing vehicle-count query."""
    layout = _stored_layout(user) or validate_layout({
        'version': VERSION, 'widgets': [], 'pinned_actions': [],
    })
    favourite = layout['favourite_vehicle_id']
    if favourite is None:
        return layout, None  # Let the usual profile serializer count the vehicles.

    # The profile count includes archived vehicles. Only the favourite must be active.
    total, active = db.session.query(
        db.func.count(Vehicle.id),
        db.func.count().filter(Vehicle.id == favourite, Vehicle.archived.is_(False)),
    ).filter(Vehicle.user_id == user.id).one()
    if not active:
        layout['favourite_vehicle_id'] = None
    return layout, total


def _begin_write():
    # SQLite ignores FOR UPDATE. Reserve the write before reading either row.
    if db.engine.dialect.name == 'sqlite':
        connection = db.session.connection()
        if not connection.connection.driver_connection.in_transaction:
            connection.exec_driver_sql('BEGIN IMMEDIATE')


class LayoutConflict(Exception):
    """The dashboard changed after the editor opened."""


def prepare_update(user, raw, *, expected=None):
    """Validate before applying any fields. Lock vehicle then user, as on archive."""
    layout = None if raw is None else validate_layout(raw)
    _begin_write()
    favourite = layout['favourite_vehicle_id'] if layout is not None else None
    active = active_vehicle_id(user, favourite, lock=True)
    db.session.refresh(user, attribute_names=['preferences'], with_for_update=True)
    # Compare the profile the editor saw, including defaults and any archived
    # favourite. An archive during editing is a conflict even if the proposed
    # layout still names that now unavailable vehicle.
    if expected is not None and expected != profile_layout(user)[0]:
        raise LayoutConflict()
    if favourite is not None and active is None:
        raise ValueError('Choose an active vehicle from your garage.')
    return layout


def set_layout(user, layout):
    """Merge a validated profile or remapped backup value in the caller's transaction."""
    preferences = dict(user.preferences or {})
    if layout is None:
        preferences.pop('dashboard_layout', None)
    else:
        preferences['dashboard_layout'] = layout
    user.preferences = preferences


def clear_favourite(user, vehicle_id):
    """Forget a vehicle on archive or deletion, even if its ID is reused."""
    _begin_write()
    db.session.refresh(user, attribute_names=['preferences'], with_for_update=True)
    layout = _stored_layout(user)
    if layout and layout['favourite_vehicle_id'] == vehicle_id:
        _forget_favourite(user)


def clear_dangling_favourite(user):
    """Resolve the previous ID before an older backup can allocate it to a new car."""
    layout = _stored_layout(user)
    if layout and layout['favourite_vehicle_id'] is not None:
        if active_vehicle_id(user, layout['favourite_vehicle_id']) is None:
            _forget_favourite(user)


def _forget_favourite(user):
    # Preserve the exact saved widget list, including any implicit defaults.
    set_layout(user, {**user.preferences['dashboard_layout'], 'favourite_vehicle_id': None})
