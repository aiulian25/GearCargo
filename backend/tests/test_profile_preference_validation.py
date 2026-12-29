"""Regression tests for R4-12 — preference writes on /auth/me and register.

`PUT /auth/me` applied `language` (String(10)), `timezone` (String(50)),
`currency` (String(5)) and the rest of the preference list verbatim, so an
over-long value was a `DataError` 500. `alert_days_before` went through the
notification loop with no coercion at all, and `services/due.py:91` later feeds
it to `timedelta(days=max(0, days))` — so a string stored here broke `/due`,
the dashboard widget and the e-mail digest long after the request that caused
it. Register had the same gap on `language` / `timezone`.

The identity fields were already guarded by R2; these tests cover the
preference half and assert the same "validate everything before writing
anything" rule.
"""

import pytest

from app import db
from app.models import User


def _register(client, **overrides):
    payload = {
        'email': 'newuser@example.com',
        'password': 'StrongPass123!',
        'username': 'newuser',
    }
    payload.update(overrides)
    return client.post('/api/auth/register', json=payload)


@pytest.mark.parametrize('field, bad_value', [
    ('language', 'en-GB-oxendict-x-toolong'),   # String(10)
    ('timezone', 'Europe/' + 'x' * 60),         # String(50)
    ('theme', 'ultra-dark-mode'),               # String(10)
    ('currency', 'EUROSS'),                     # String(5)
    ('distance_unit', 'kilometres!'),           # String(10)
    ('volume_unit', 'hectolitres'),             # String(10)
    ('date_format', 'DD/MM/YYYY HH:MM:SS.mmm'),  # String(20)
    ('country_preference', 'ROU1'),             # String(3)
])
def test_update_profile_rejects_over_long_preferences(app, client, user, auth_headers,
                                                      field, bad_value):
    response = client.put('/api/auth/me', headers=auth_headers(user.id),
                          json={field: bad_value})

    assert response.status_code == 400, response.get_json()   # was: DataError 500
    payload = response.get_json()
    assert payload['message_key'] == 'validation.maxLength'
    assert payload['field'] == field


def test_update_profile_does_not_half_apply_a_rejected_request(app, client, user, auth_headers):
    response = client.put('/api/auth/me', headers=auth_headers(user.id),
                          json={'theme': 'light', 'currency': 'EUROSS'})

    assert response.status_code == 400, response.get_json()
    with app.app_context():
        # The valid field in the same request must not survive the rejection.
        assert db.session.get(User, user.id).theme != 'light'


def test_update_profile_still_stores_valid_preferences(app, client, user, auth_headers):
    response = client.put('/api/auth/me', headers=auth_headers(user.id),
                          json={'language': 'ro', 'currency': 'RON', 'theme': 'light',
                                'timezone': 'Europe/Bucharest', 'distance_unit': 'km',
                                'date_format': 'DD/MM/YYYY', 'country_preference': 'RO'})

    assert response.status_code == 200, response.get_json()
    with app.app_context():
        stored = db.session.get(User, user.id)
        assert stored.language == 'ro'
        assert stored.currency == 'RON'
        assert stored.theme == 'light'
        assert stored.timezone == 'Europe/Bucharest'
        assert stored.country_preference == 'RO'


# --- alert_days_before: the value /due, the widget and the digest consume ----

@pytest.mark.parametrize('bad_value', ['abc', {}, [1]])
def test_update_profile_rejects_a_non_numeric_alert_window(app, client, user, auth_headers,
                                                           bad_value):
    response = client.put('/api/auth/me', headers=auth_headers(user.id),
                          json={'alert_days_before': bad_value})

    assert response.status_code == 400, response.get_json()
    assert response.get_json()['message_key'] == 'validation.invalidNumber'


def test_a_rejected_alert_window_leaves_due_working(app, client, user, auth_headers):
    """The 500 this prevents surfaced in /due, not in the request that caused it."""
    rejected = client.put('/api/auth/me', headers=auth_headers(user.id),
                          json={'alert_days_before': 'abc'})
    assert rejected.status_code == 400

    due = client.get('/api/due', headers=auth_headers(user.id))

    assert due.status_code == 200, due.get_json()             # was: TypeError 500


@pytest.mark.parametrize('sent, stored', [
    ('21', 21),        # the string a number input submits
    (0, 1),            # clamped up — 0 would mean "no horizon at all"
    (-5, 1),
    (99999, 365),      # clamped down
])
def test_update_profile_clamps_the_alert_window(app, client, user, auth_headers, sent, stored):
    response = client.put('/api/auth/me', headers=auth_headers(user.id),
                          json={'alert_days_before': sent})

    assert response.status_code == 200, response.get_json()
    with app.app_context():
        assert db.session.get(User, user.id).alert_days_before == stored


# --- location coordinates ---------------------------------------------------

def test_update_profile_stores_coordinates_with_a_decimal_comma(app, client, user, auth_headers):
    response = client.put('/api/auth/me', headers=auth_headers(user.id),
                          json={'location_lat': '44,4268', 'location_lon': '26,1025'})

    assert response.status_code == 200, response.get_json()
    with app.app_context():
        stored = db.session.get(User, user.id)
        assert round(stored.location_lat, 4) == 44.4268
        assert round(stored.location_lon, 4) == 26.1025


@pytest.mark.parametrize('field, bad_value', [
    ('location_lat', 'abc'),
    ('location_lat', 91),          # out of range
    ('location_lon', -181),
])
def test_update_profile_rejects_impossible_coordinates(app, client, user, auth_headers,
                                                       field, bad_value):
    response = client.put('/api/auth/me', headers=auth_headers(user.id),
                          json={field: bad_value})

    assert response.status_code == 400, response.get_json()   # was: silently discarded
    with app.app_context():
        assert getattr(db.session.get(User, user.id), field) is None


def test_update_profile_clears_a_coordinate_with_an_empty_string(app, client, user, auth_headers):
    client.put('/api/auth/me', headers=auth_headers(user.id),
               json={'location_lat': 44.4268})

    response = client.put('/api/auth/me', headers=auth_headers(user.id),
                          json={'location_lat': ''})

    assert response.status_code == 200, response.get_json()
    with app.app_context():
        assert db.session.get(User, user.id).location_lat is None


# --- register ---------------------------------------------------------------

@pytest.mark.parametrize('field, bad_value', [
    ('language', 'en-GB-oxendict-x-toolong'),
    ('timezone', 'Europe/' + 'x' * 60),
])
def test_register_rejects_over_long_preferences(app, client, field, bad_value):
    response = _register(client, **{field: bad_value})

    assert response.status_code == 400, response.get_json()   # was: DataError 500
    assert response.get_json()['message_key'] == 'validation.maxLength'
    with app.app_context():
        assert User.query.filter_by(email='newuser@example.com').first() is None


def test_register_still_accepts_valid_preferences(app, client):
    response = _register(client, language='ro', timezone='Europe/Bucharest')

    assert response.status_code == 201, response.get_json()
    with app.app_context():
        created = User.query.filter_by(email='newuser@example.com').first()
        assert created.language == 'ro'
        assert created.timezone == 'Europe/Bucharest'


# F02-A: assert the wire format independently of the production widget registry.
_DASHBOARD_WIDGETS = ('fuel_prices', 'garage', 'due_soon', 'recent_transactions', 'fleet_forecast')
_DASHBOARD_ACTIONS = (
    'add_repair', 'scan_receipt', 'add_fuel', 'add_parking', 'add_consumable',
    'add_insurance', 'add_service', 'add_tax',
)
_PRIVATE_PREFS = {'avatar_history': ['/uploads/avatars/old.jpg'], 'extra': {'view': 'compact'}}


def _layout(**overrides):
    return {
        'version': 1,
        'widgets': [{'id': name, 'visible': name != 'fleet_forecast'} for name in _DASHBOARD_WIDGETS],
        'pinned_actions': [],
        'favourite_vehicle_id': None,
        **overrides,
    }


def _profile(client, headers):
    response = client.get('/api/auth/me', headers=headers)
    assert response.status_code == 200, response.get_json()
    profile = response.get_json()
    assert 'preferences' not in profile
    return profile


def _update_profile(client, headers, **changes):
    response = client.put('/api/auth/me', headers=headers, json=changes)
    assert response.status_code == 200, response.get_json()
    return response.get_json()['user']


def _vehicle_id(owner_id, name, *, archived=False):
    from app.models import Vehicle

    vehicle = Vehicle(user_id=owner_id, name=name, archived=archived)
    db.session.add(vehicle)
    db.session.commit()
    return vehicle.id


@pytest.mark.parametrize('preferences', [
    None,
    {},
    _PRIVATE_PREFS,
    {'dashboard_layout': 'old format'},
    {'dashboard_layout': _layout(version=2, pinned_actions=['scan_receipt'])},
    {'dashboard_layout': _layout(widgets=[{'id': 'garage', 'visible': 'false'}])},
])
def test_dashboard_layout_defaults_are_read_only(app, client, user, auth_headers, preferences):
    user.preferences = preferences
    db.session.commit()
    profile = _profile(client, auth_headers(user.id))
    assert profile['dashboard_layout'] == _layout()
    with app.app_context():
        assert db.session.get(User, user.id).preferences == preferences


def test_dashboard_layout_appends_newly_available_widgets_without_rewriting_storage(app, client, user, auth_headers):
    old_widgets = [{'id': 'garage', 'visible': False}, {'id': 'fuel_prices', 'visible': True}]
    old = _layout(widgets=old_widgets, pinned_actions=['scan_receipt'])
    user.preferences = {**_PRIVATE_PREFS, 'dashboard_layout': old}
    db.session.commit()
    headers = auth_headers(user.id)
    expected = _layout(widgets=old_widgets + [
        {'id': 'due_soon', 'visible': True},
        {'id': 'recent_transactions', 'visible': True},
        {'id': 'fleet_forecast', 'visible': False},
    ], pinned_actions=['scan_receipt'])
    assert _profile(client, headers)['dashboard_layout'] == expected
    # A subsequent unrelated profile write must not persist the derived view.
    assert _update_profile(client, headers, language='ro')['dashboard_layout'] == expected
    with app.app_context():
        assert db.session.get(User, user.id).preferences == {**_PRIVATE_PREFS, 'dashboard_layout': old}


def test_fleet_forecast_is_opt_in_for_legacy_profiles_and_resists_stale_edits(client, user, auth_headers):
    favourite = _vehicle_id(user.id, 'Favourite')
    headers = auth_headers(user.id)
    old = _layout(widgets=list(reversed(_layout()['widgets'][:4])),
                  pinned_actions=['add_fuel'], favourite_vehicle_id=favourite)
    user.preferences = {'dashboard_layout': old}
    db.session.commit()
    hidden = {**old, 'widgets': old['widgets'] + [{'id': 'fleet_forecast', 'visible': False}]}
    assert _profile(client, headers)['dashboard_layout'] == hidden
    db.session.refresh(user)
    assert user.preferences == {'dashboard_layout': old}

    enabled = {**old, 'widgets': [{'id': 'fleet_forecast', 'visible': True}] + old['widgets']}
    saved = _update_profile(client, headers, dashboard_layout=enabled, expected_dashboard_layout=old)
    assert saved['dashboard_layout'] == enabled
    # A device with the four-widget layout open must not silently drop the new choice.
    stale = client.put('/api/auth/me', headers=headers, json={
        'expected_dashboard_layout': old, 'dashboard_layout': old,
    })
    assert stale.status_code == 409 and stale.json['code'] == 'DASHBOARD_LAYOUT_CONFLICT'
    assert _profile(client, headers)['dashboard_layout'] == enabled
    assert _update_profile(client, headers, dashboard_layout=None)['dashboard_layout'] == _layout()


def test_dashboard_layout_round_trip_and_reset_preserve_private_settings_and_vehicle_order(
        app, client, user, auth_headers):
    from app.models import Vehicle

    user.preferences = dict(_PRIVATE_PREFS)
    first = _vehicle_id(user.id, 'Car')
    second = _vehicle_id(user.id, 'Van')
    headers = auth_headers(user.id)
    ordered = client.post('/api/vehicles/reorder', headers=headers, json={'order': [second, first]})
    assert ordered.status_code == 200, ordered.get_json()

    # The favourite is deliberately last in the garage. All widgets may be hidden.
    layout = _layout(
        widgets=[{'id': name, 'visible': False} for name in reversed(_DASHBOARD_WIDGETS)],
        pinned_actions=list(_DASHBOARD_ACTIONS), favourite_vehicle_id=first,
    )
    saved = _update_profile(client, headers, dashboard_layout=layout, language='ro', alert_days_before=21)
    assert saved['dashboard_layout'] == layout
    assert saved['preferences'] == _PRIVATE_PREFS
    assert saved['vehicle_count'] == 2
    assert saved['language'] == 'ro' and saved['alert_days_before'] == 21
    assert _profile(client, headers)['dashboard_layout'] == layout
    with app.app_context():
        stored = db.session.get(User, user.id)
        assert stored.preferences == {**_PRIVATE_PREFS, 'dashboard_layout': layout}
        assert 'dashboard_layout' not in stored.to_dict()
        assert 'preferences' not in stored.to_dict()
        assert [db.session.get(Vehicle, vid).display_order for vid in (second, first)] == [0, 1]

    reset = _update_profile(client, headers, dashboard_layout=None)
    assert reset['dashboard_layout'] == _layout()
    assert _profile(client, headers)['dashboard_layout'] == _layout()
    with app.app_context():
        stored = db.session.get(User, user.id)
        assert stored.preferences == _PRIVATE_PREFS
        assert stored.language == 'ro' and stored.alert_days_before == 21
        assert [db.session.get(Vehicle, vid).display_order for vid in (second, first)] == [0, 1]


def test_dashboard_layout_partial_save_fills_defaults_and_clears_omitted_favourite(client, user, auth_headers):
    favourite = _vehicle_id(user.id, 'Van')
    headers = auth_headers(user.id)
    _update_profile(client, headers, dashboard_layout=_layout(favourite_vehicle_id=favourite))
    partial = {'version': 1, 'widgets': [{'id': 'recent_transactions', 'visible': False}],
               'pinned_actions': ['add_fuel', 'add_tax']}
    expected = _layout(widgets=partial['widgets'] + [w for w in _layout()['widgets'] if w['id'] != 'recent_transactions'],
                       pinned_actions=partial['pinned_actions'])
    assert _update_profile(client, headers, dashboard_layout=partial)['dashboard_layout'] == expected
    assert _profile(client, headers)['dashboard_layout'] == expected


@pytest.mark.parametrize('layout', [
    [], 'default', {}, False,
    {'widgets': [], 'pinned_actions': []},
    {'version': 1, 'widgets': []},
    {'version': 1, 'pinned_actions': []},
    _layout(version=True), _layout(version=1.0), _layout(version=2),
    _layout(unexpected=True),
    _layout(widgets={}), _layout(widgets=['garage']),
    _layout(widgets=[{'id': 'garage'}]),
    _layout(widgets=[{'id': 'garage', 'visible': 1}]),
    _layout(widgets=[{'id': 'garage', 'visible': 'false'}]),
    _layout(widgets=[{'id': 'garage', 'visible': True, 'extra': 'unknown'}]),
    _layout(widgets=[{'id': 'unknown', 'visible': True}]),
    _layout(widgets=[{'id': [], 'visible': True}]),
    _layout(widgets=[{'id': 'garage', 'visible': False}, {'id': 'garage', 'visible': True}]),
    _layout(pinned_actions='add_fuel'), _layout(pinned_actions=[{}]),
    _layout(pinned_actions=['unknown']), _layout(pinned_actions=['add_tax', 'add_tax']),
    _layout(favourite_vehicle_id=True), _layout(favourite_vehicle_id='1'),
    _layout(favourite_vehicle_id=1.0), _layout(favourite_vehicle_id=0),
    _layout(favourite_vehicle_id=-1), _layout(favourite_vehicle_id=2**64),
])
def test_dashboard_layout_rejects_invalid_updates_atomically(app, client, user, auth_headers, layout):
    from app.models import Vehicle

    # True, 1.0 and "1" must fail on type even when vehicle 1 exists.
    db.session.add(Vehicle(id=1, user_id=user.id, name='Car'))
    original = {**_PRIVATE_PREFS, 'dashboard_layout': _layout(pinned_actions=['add_repair'])}
    user.preferences = original
    user.language = 'en'
    db.session.commit()
    response = client.put('/api/auth/me', headers=auth_headers(user.id),
                          json={'language': 'ro', 'dashboard_layout': layout})
    assert response.status_code == 400, response.get_json()
    with app.app_context():
        stored = db.session.get(User, user.id)
        assert stored.language == 'en'
        assert stored.preferences == original


def test_dashboard_layout_valid_change_not_applied_with_invalid_profile_setting(app, client, user, auth_headers):
    user.preferences = dict(_PRIVATE_PREFS)
    db.session.commit()
    response = client.put('/api/auth/me', headers=auth_headers(user.id), json={
        'dashboard_layout': _layout(pinned_actions=['add_tax']), 'alert_days_before': 'invalid',
    })
    assert response.status_code == 400
    with app.app_context():
        assert db.session.get(User, user.id).preferences == _PRIVATE_PREFS


def test_dashboard_layout_and_favourites_belong_to_one_account(app, client, user, auth_headers):
    other = User(username='other', email='other@example.com', is_active=True)
    other.set_password('StrongPass123!')
    db.session.add(other)
    db.session.commit()
    other_vehicle = _vehicle_id(other.id, 'Van')
    archived = _vehicle_id(user.id, 'Archived car', archived=True)
    owner_headers, other_headers = auth_headers(user.id), auth_headers(other.id)
    layout = _layout(favourite_vehicle_id=other_vehicle, pinned_actions=['add_insurance'])
    _update_profile(client, other_headers, dashboard_layout=layout)
    for invalid in (other_vehicle, archived, archived + 1000):
        response = client.put('/api/auth/me', headers=owner_headers, json={
            'language': 'ro', 'dashboard_layout': _layout(favourite_vehicle_id=invalid),
        })
        assert response.status_code == 400, response.get_json()
    assert _profile(client, owner_headers)['dashboard_layout'] == _layout()
    assert _profile(client, other_headers)['dashboard_layout'] == layout
    with app.app_context():
        assert db.session.get(User, user.id).language == 'en'


@pytest.mark.parametrize('state', ['archived', 'missing', 'other_account'])
def test_dashboard_layout_stale_favourite_is_not_exposed_or_rewritten(
        app, client, user, auth_headers, state):
    if state == 'other_account':
        other = User(username='previous', email='previous@example.com', is_active=True)
        other.set_password('StrongPass123!')
        db.session.add(other)
        db.session.commit()
        favourite = _vehicle_id(other.id, 'Other vehicle')
    elif state == 'archived':
        favourite = _vehicle_id(user.id, 'Old car', archived=True)
    else:
        favourite = 404
    # A stale ID can already be present in an older account's stored JSON.
    original = _layout(favourite_vehicle_id=favourite, pinned_actions=['add_parking'])
    user.preferences = {**_PRIVATE_PREFS, 'dashboard_layout': original}
    db.session.commit()
    headers = auth_headers(user.id)
    expected = {**original, 'favourite_vehicle_id': None}
    assert _profile(client, headers)['dashboard_layout'] == expected
    updated = _update_profile(client, headers, language='ro')
    assert updated['dashboard_layout'] == expected
    assert updated['preferences'] == _PRIVATE_PREFS
    assert updated['vehicle_count'] == (1 if state == 'archived' else 0)
    with app.app_context():
        assert db.session.get(User, user.id).preferences == {**_PRIVATE_PREFS, 'dashboard_layout': original}


@pytest.mark.parametrize('operation', ['archive', 'soft_delete', 'delete'])
def test_dashboard_layout_unavailable_favourite_does_not_change_the_other_choices(
        app, client, user, auth_headers, operation):
    vehicle_id = _vehicle_id(user.id, 'Favourite')
    headers = auth_headers(user.id)
    layout = _layout(favourite_vehicle_id=vehicle_id, pinned_actions=['add_parking'])
    _update_profile(client, headers, dashboard_layout=layout)
    if operation == 'archive':
        result = client.post(f'/api/vehicles/{vehicle_id}/archive', headers=headers)
    else:
        suffix = '?hard=true' if operation == 'delete' else ''
        result = client.delete(f'/api/vehicles/{vehicle_id}{suffix}', headers=headers)
    assert result.status_code == 200, result.get_json()
    expected = {**layout, 'favourite_vehicle_id': None}
    with app.app_context():
        assert db.session.get(User, user.id).preferences == {'dashboard_layout': expected}
    if operation != 'delete':
        assert client.post(f'/api/vehicles/{vehicle_id}/unarchive', headers=headers).status_code == 200
    assert _profile(client, headers)['dashboard_layout'] == expected


def test_archiving_another_vehicle_preserves_favourite(client, user, auth_headers):
    favourite = _vehicle_id(user.id, 'Keep')
    other = _vehicle_id(user.id, 'Archive')
    headers = auth_headers(user.id)
    layout = _layout(favourite_vehicle_id=favourite)
    _update_profile(client, headers, dashboard_layout=layout)
    assert client.post(f'/api/vehicles/{other}/archive', headers=headers).status_code == 200
    assert _profile(client, headers)['dashboard_layout'] == layout


def test_dashboard_layout_registration_returns_default_profile(client):
    response = _register(client)
    assert response.status_code == 201, response.get_json()
    profile = response.get_json()['user']
    assert profile['dashboard_layout'] == _layout()
    assert 'preferences' not in profile


def test_dashboard_layout_password_login_returns_personal_layout(client, user):
    layout = _layout(pinned_actions=['add_repair', 'add_fuel'])
    user.preferences = {**_PRIVATE_PREFS, 'dashboard_layout': layout}
    db.session.commit()
    response = client.post('/api/auth/login', json={'email': user.email, 'password': 'StrongPass123!'})
    assert response.status_code == 200, response.get_json()
    profile = response.get_json()['user']
    assert profile['dashboard_layout'] == layout
    assert 'preferences' not in profile


@pytest.mark.parametrize('reset', [False, True])
def test_dashboard_editor_rejects_stale_save_or_reset_atomically(client, user, auth_headers, reset):
    user.preferences = dict(_PRIVATE_PREFS)
    db.session.commit()
    headers = auth_headers(user.id)
    original = _profile(client, headers)['dashboard_layout']
    newer = _layout(pinned_actions=['add_fuel'])
    updated = _update_profile(client, headers, dashboard_layout=newer, expected_dashboard_layout=original)
    assert updated['dashboard_layout'] == newer

    stale = client.put('/api/auth/me', headers=headers, json={
        'language': 'ro', 'expected_dashboard_layout': original,
        'dashboard_layout': None if reset else _layout(pinned_actions=['add_service']),
    })
    assert stale.status_code == 409, stale.json
    assert stale.json['code'] == 'DASHBOARD_LAYOUT_CONFLICT'
    db.session.refresh(user)
    assert user.language == 'en' and user.preferences == {**_PRIVATE_PREFS, 'dashboard_layout': newer}
    reset_profile = _update_profile(client, headers, dashboard_layout=None, expected_dashboard_layout=newer)
    assert reset_profile['dashboard_layout'] == _layout()
    assert reset_profile['preferences'] == _PRIVATE_PREFS


@pytest.mark.parametrize('expected', [None, {'version': 1}, _layout(favourite_vehicle_id=True)])
def test_dashboard_editor_rejects_invalid_expected_layout(client, user, auth_headers, expected):
    headers = auth_headers(user.id)
    response = client.put('/api/auth/me', headers=headers, json={
        'language': 'ro', 'expected_dashboard_layout': expected, 'dashboard_layout': _layout(),
    })
    assert response.status_code == 400, response.json
    assert response.json['field'] == 'expected_dashboard_layout'
    db.session.refresh(user)
    assert user.language == 'en' and 'dashboard_layout' not in user.preferences


def test_dashboard_editor_compares_resolved_favourite_after_archive(client, user, auth_headers):
    favourite = _vehicle_id(user.id, 'Favourite')
    headers = auth_headers(user.id)
    saved = _layout(favourite_vehicle_id=favourite)
    _update_profile(client, headers, dashboard_layout=saved)
    assert client.post(f'/api/vehicles/{favourite}/archive', headers=headers).status_code == 200
    changed = {**saved, 'pinned_actions': ['add_service']}
    stale = client.put('/api/auth/me', headers=headers, json={
        'expected_dashboard_layout': saved, 'dashboard_layout': changed,
    })
    assert stale.status_code == 409, stale.json
    assert stale.json['code'] == 'DASHBOARD_LAYOUT_CONFLICT'
    assert _profile(client, headers)['dashboard_layout'] == _layout()


def test_dashboard_editor_accepts_resolved_layout_and_new_widgets(client, user, auth_headers):
    favourite = _vehicle_id(user.id, 'Archived', archived=True)
    user.preferences = {'dashboard_layout': _layout(
        widgets=[{'id': 'garage', 'visible': False}], favourite_vehicle_id=favourite)}
    db.session.commit()
    headers = auth_headers(user.id)
    original = _profile(client, headers)['dashboard_layout']
    assert original['favourite_vehicle_id'] is None
    desired = {**original, 'widgets': list(reversed(original['widgets']))}
    _update_profile(client, headers, dashboard_layout=desired, expected_dashboard_layout=original)
    stale = client.put('/api/auth/me', headers=headers, json={
        'expected_dashboard_layout': original, 'dashboard_layout': None,
    })
    assert stale.status_code == 409, stale.json
    assert _profile(client, headers)['dashboard_layout'] == desired
