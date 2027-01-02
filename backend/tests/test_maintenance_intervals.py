"""Per-vehicle maintenance intervals, examples and revision-checked template saves."""

from datetime import timedelta

import pytest

from app import db
from app.models import Vehicle, ServiceEntry
from app.routes.vehicles import _effective_intervals, MAINTENANCE_INTERVALS
from app.utils.timeutils import utc_today

TODAY = utc_today()


def _mk_vehicle(app, user, **kwargs):
    with app.app_context():
        v = Vehicle(user_id=user.id, name='F150', make='Ford', model='F-150', **kwargs)
        db.session.add(v)
        db.session.commit()
        db.session.refresh(v)
        db.session.expunge(v)
        return v


def test_defaults_converted_for_miles_vehicles(app, user):
    v_km = _mk_vehicle(app, user, distance_unit='km')
    v_mi = _mk_vehicle(app, user, distance_unit='miles')
    with app.app_context():
        km = _effective_intervals(v_km)
        mi = _effective_intervals(v_mi)
    assert km['oil_change'] == 10000
    assert mi['oil_change'] == 6000                  # 10000 km ≈ 6213 mi → 6000
    assert mi['timing_belt'] == 62000                # 100000 km → 62137 → 62000
    assert set(mi) == set(MAINTENANCE_INTERVALS)


def test_overrides_respected_and_garbage_ignored(app, user):
    v = _mk_vehicle(app, user, distance_unit='km', maintenance_intervals={
        'oil_change': 20000,          # valid override (long-life diesel)
        'brake_pads': -5,             # non-positive → ignored
        'timing_belt': 9999999,       # over cap → ignored
        'flux_capacitor': 1000,       # unknown key → ignored
        'coolant': True,              # bool → ignored
    })
    with app.app_context():
        eff = _effective_intervals(v)
    assert eff['oil_change'] == 20000
    assert eff['brake_pads'] == MAINTENANCE_INTERVALS['brake_pads']
    assert eff['timing_belt'] == MAINTENANCE_INTERVALS['timing_belt']
    assert eff['coolant'] == MAINTENANCE_INTERVALS['coolant']
    assert 'flux_capacitor' not in eff


def test_put_validates_intervals(app, client, user, auth_headers):
    v = _mk_vehicle(app, user)

    ok = client.put(f'/api/vehicles/{v.id}', json={
        'maintenance_intervals': {'oil_change': 20000, 'tires': 40000},
    }, headers=auth_headers(user.id))
    assert ok.status_code == 200
    assert ok.get_json()['vehicle']['maintenance_intervals'] == {
        'oil_change': 20000, 'tires': 40000}

    assert client.put(f'/api/vehicles/{v.id}', json={
        'maintenance_intervals': {'flux_capacitor': 1000},
    }, headers=auth_headers(user.id)).status_code == 400
    assert client.put(f'/api/vehicles/{v.id}', json={
        'maintenance_intervals': {'oil_change': -1},
    }, headers=auth_headers(user.id)).status_code == 400
    assert client.put(f'/api/vehicles/{v.id}', json={
        'maintenance_intervals': 'not-a-dict',
    }, headers=auth_headers(user.id)).status_code == 400

    # null clears all overrides.
    cleared = client.put(f'/api/vehicles/{v.id}', json={'maintenance_intervals': None},
                         headers=auth_headers(user.id))
    assert cleared.get_json()['vehicle']['maintenance_intervals'] is None


def test_health_wear_uses_override_and_unit(app, client, user, auth_headers):
    """8000 since the oil change: overdue on the 10000-default at 80%→due_soon,
    but a 20000 override halves the wear percentage."""
    v = _mk_vehicle(app, user, distance_unit='km', current_mileage=58000)
    with app.app_context():
        db.session.add(ServiceEntry(user_id=user.id, vehicle_id=v.id, amount=100,
                                    date=TODAY - timedelta(days=120),
                                    service_type='oil_change', odometer=50000))
        db.session.commit()

    comp = client.get(f'/api/vehicles/{v.id}/health',
                      headers=auth_headers(user.id)).get_json()['components']['oil_change']
    assert comp['interval'] == 10000
    assert comp['distance_unit'] == 'km'
    assert comp['wear_percentage'] == 80
    assert comp['status'] == 'due_soon'

    client.put(f'/api/vehicles/{v.id}', json={
        'maintenance_intervals': {'oil_change': 20000},
    }, headers=auth_headers(user.id))

    comp = client.get(f'/api/vehicles/{v.id}/health',
                      headers=auth_headers(user.id)).get_json()['components']['oil_change']
    assert comp['interval'] == 20000
    assert comp['wear_percentage'] == 40
    assert comp['status'] == 'good'


def test_health_uses_miles_thresholds_for_miles_vehicle(app, client, user, auth_headers):
    """A miles vehicle 5000 mi past its oil change: vs the raw 10000-km default
    that's 50%, but vs the converted 6000-mi default it's 83% (due_soon)."""
    v = _mk_vehicle(app, user, distance_unit='miles', current_mileage=35000)
    with app.app_context():
        db.session.add(ServiceEntry(user_id=user.id, vehicle_id=v.id, amount=100,
                                    date=TODAY - timedelta(days=100),
                                    service_type='oil_change', odometer=30000))
        db.session.commit()

    comp = client.get(f'/api/vehicles/{v.id}/health',
                      headers=auth_headers(user.id)).get_json()['components']['oil_change']
    assert comp['interval'] == 6000
    assert comp['distance_unit'] == 'miles'
    assert comp['wear_percentage'] == 83
    assert comp['status'] == 'due_soon'


CATALOGUE = '/api/vehicles/maintenance-templates'
ELECTRIC_DISABLED = {'oil_change', 'air_filter', 'spark_plugs', 'timing_belt', 'transmission_fluid'}


def test_versioned_examples_are_complete_editable_copies_and_require_a_unit(client, user, auth_headers):
    headers = auth_headers(user.id)
    assert client.get(CATALOGUE + '?distance_unit=km').status_code == 401
    for query in ('', '?distance_unit=', '?distance_unit=minutes', '?distance_unit=yards'):
        invalid = client.get(CATALOGUE + query, headers=headers)
        assert invalid.status_code == 400 and invalid.json['field'] == 'distance_unit'

    km = client.get(CATALOGUE + '?distance_unit=km', headers=headers).json
    assert km['version'] == 1 and km['distance_unit'] == 'km'
    assert 'example' in km['notice'].lower() and 'manufacturer' in km['notice'].lower()
    templates = km['templates']
    assert set(templates) == {'petrol', 'diesel', 'hybrid', 'electric'}
    for name, expected in [('petrol', set()), ('hybrid', set()), ('diesel', {'spark_plugs'}),
                           ('electric', ELECTRIC_DISABLED)]:
        assert templates[name] == {k: 'disabled' if k in expected else v
                                   for k, v in MAINTENANCE_INTERVALS.items()}
    miles = client.get(CATALOGUE + '?distance_unit=miles', headers=headers).json
    assert miles == client.get(CATALOGUE + '?distance_unit=mi', headers=headers).json
    assert miles['distance_unit'] == 'miles'
    assert miles['templates']['petrol'] == {
        'oil_change': 6000, 'air_filter': 12500, 'cabin_filter': 15500, 'brake_pads': 31000,
        'brake_fluid': 25000, 'transmission_fluid': 37500, 'coolant': 31000,
        'spark_plugs': 25000, 'timing_belt': 62000, 'tires': 31000, 'battery': 31000,
    }
    assert miles['templates']['electric']['oil_change'] == 'disabled'
    templates['electric']['brake_pads'] = 19001
    assert client.get(CATALOGUE + '?distance_unit=km', headers=headers).json[
        'templates']['electric']['brake_pads'] == 50000
    assert Vehicle.query.count() == 0


def test_ev_opt_in_keeps_brakes_and_existing_reminder_and_reset_is_deliberate(app, client, user, auth_headers):
    from app.models import Reminder
    headers = auth_headers(user.id)
    legacy = {'oil_change': 15001, 'brake_pads': 30001}
    v = _mk_vehicle(app, user, distance_unit='miles', fuel_type='electric', current_mileage=31000,
                    maintenance_intervals=legacy)
    url = f'/api/vehicles/{v.id}'
    db.session.add(Reminder(user_id=user.id, vehicle_id=v.id, title='Inspect brakes',
                            due_date=TODAY + timedelta(days=60), due_mileage=31000,
                            reminder_type='brake_inspection'))
    db.session.commit()
    initial = client.get(url, headers=headers).json
    assert initial['maintenance_template_version'] == 1
    assert initial['maintenance_intervals'] == legacy and initial['revision'] == v.revision
    original = client.get(url + '/health', headers=headers).json['components']
    assert original['oil_change']['interval'] == 15001 and 'spark_plugs' in original
    assert original['brake_pads']['interval'] == 30001
    samples = client.get(CATALOGUE + '?distance_unit=miles', headers=headers).json
    edited = samples['templates']['electric']
    edited['brake_pads'] = 30001
    current = client.get(url, headers=headers).json
    assert current['maintenance_intervals'] == legacy
    assert current['health_score'] is not None
    auth = {**headers, 'If-Match': f'"{current["revision"]}"', 'X-GearCargo-Mutation-Version': '1',
            'Idempotency-Key': 'maintenance-version-1'}
    result = client.put(url, json={'maintenance_intervals': edited}, headers=auth)
    assert result.status_code == 200, result.json
    saved = result.json['vehicle']
    assert saved['maintenance_intervals'] == edited and saved['health_score'] is None
    assert saved['revision'] == current['revision'] + 1
    replay = client.put(url, json={'maintenance_intervals': edited}, headers=auth)
    assert replay.headers.get('Idempotent-Replay') == 'true' and replay.json == result.json
    stale = client.put(url, json={'maintenance_intervals': None},
                       headers={**auth, 'Idempotency-Key': 'maintenance-stale-reset'})
    assert stale.status_code == 409 and stale.json['code'] == 'REVISION_CONFLICT'
    for unrelated in ({'name': 'Renamed'}, {'fuel_type': 'hybrid'}):
        response = client.put(url, json=unrelated, headers=headers)
        assert response.json['vehicle']['maintenance_intervals'] == edited
    health = client.get(url + '/health', headers=headers).json
    assert set(health['components']) == set(MAINTENANCE_INTERVALS) - ELECTRIC_DISABLED
    assert health['components']['brake_pads']['interval'] == 30001
    assert health['components']['brake_pads']['status'] == 'overdue'
    actions = {r['component'] for r in health['recommended_actions'] if r.get('component')}
    assert 'brake_pads' in actions and not ELECTRIC_DISABLED.intersection(actions)
    reminder = Reminder.query.one()
    assert (reminder.title, reminder.due_mileage, reminder.completed) == ('Inspect brakes', 31000, False)
    blocked = client.post(url + '/health/actions/complete', headers=headers, json={'component': 'oil_change'})
    assert blocked.status_code == 409 and ServiceEntry.query.count() == 0
    reset = client.put(url, headers=headers, json={'maintenance_intervals': None})
    assert reset.json['vehicle']['maintenance_intervals'] is None
    reset_components = client.get(url + '/health', headers=headers).json['components']
    assert reset_components['oil_change']['interval'] == 6000
    assert reset_components['brake_pads']['interval'] == 31000
    assert 'spark_plugs' in reset_components


def test_explicit_on_create_and_reset_one_component(client, user, auth_headers):
    headers = auth_headers(user.id)
    values = {'oil_change': 'disabled', 'brake_fluid': 1, 'tires': 500000}
    response = client.post('/api/vehicles', headers=headers,
                           json={'name': 'Van', 'distance_unit': 'mi', 'maintenance_intervals': values})
    assert response.status_code == 201
    vehicle = response.json['vehicle']
    assert vehicle['maintenance_intervals'] == values
    url = f"/api/vehicles/{vehicle['id']}"
    del values['oil_change']
    assert client.put(url, headers=headers, json={'maintenance_intervals': values}).status_code == 200
    components = client.get(url + '/health', headers=headers).json['components']
    assert components['oil_change']['interval'] == 6000
    assert components['tires']['interval'] == 500000 and components['brake_fluid']['interval'] == 1
    assert client.put(url, headers=headers, json={'maintenance_intervals': {}}).json[
        'vehicle']['maintenance_intervals'] is None


def test_reject_invalid_components_and_intervals_atomically(app, client, user, auth_headers):
    headers = auth_headers(user.id)
    original = {'oil_change': 6001}
    v = _mk_vehicle(app, user, maintenance_intervals=original)
    url = f'/api/vehicles/{v.id}'
    for invalid in [0, -1, True, False, 1.2, 500001, None, '', 'Disabled', 'off', 'NaN', [], {}, '1.5']:
        overrides = {'oil_change': 'disabled', 'brake_pads': invalid}
        response = client.put(url, headers=headers, json={'name': 'Lost', 'maintenance_intervals': overrides})
        assert response.status_code == 400 and response.json['field'] == 'maintenance_intervals'
    bad = client.put(url, headers=headers, json={'maintenance_intervals': {'unknown': 'disabled'}})
    assert bad.status_code == 400
    unchanged = client.get(url, headers=headers).json
    assert unchanged['name'] == v.name and unchanged['maintenance_intervals'] == original
    assert unchanged['revision'] == v.revision


def test_unknown_units_never_invent_wear_or_relabel_stored_values(app, client, user, auth_headers):
    headers = auth_headers(user.id)
    for unit in (None, 'minutes', 'yards'):
        v = _mk_vehicle(app, user, current_mileage=22000, maintenance_intervals={'oil_change': 12000})
        car = db.session.get(Vehicle, v.id)
        car.distance_unit = unit
        db.session.commit()
        url = f'/api/vehicles/{v.id}'
        assert _effective_intervals(car) == {}
        health = client.get(url + '/health', headers=headers).json
        assert health['components'] == {} and health['scores']['components'] is None
        assert health['vehicle_info']['distance_unit'] is None
        assert not any(r.get('component') for r in health['recommended_actions'])
        rejected = client.put(url, headers=headers, json={'maintenance_intervals': {'brake_pads': 1}})
        assert rejected.status_code == 400 and rejected.json['field'] == 'distance_unit'
        assert client.get(url, headers=headers).json['maintenance_intervals'] == {'oil_change': 12000}
        reset = client.put(url, headers=headers, json={'maintenance_intervals': None})
        assert reset.status_code == 200 and reset.json['vehicle']['maintenance_intervals'] is None
    assert client.post('/api/vehicles', headers=headers, json={
        'name': 'Missing unit', 'distance_unit': None, 'maintenance_intervals': {'tires': 1},
    }).status_code == 400


def test_archive_and_other_accounts_cannot_change_intervals(app, client, auth_headers, user):
    from app.models import User
    other = User(username='other', email='other@example.invalid', password_hash='unused', is_active=True)
    db.session.add(other)
    db.session.commit()
    v = _mk_vehicle(app, user, maintenance_intervals={'brake_pads': 1234})
    changed = {'maintenance_intervals': {'oil_change': 'disabled'}}
    headers = auth_headers(user.id)
    url = f'/api/vehicles/{v.id}'
    assert client.put(url, headers=auth_headers(other.id), json=changed).status_code == 404
    assert client.post(url + '/archive', headers=headers).status_code == 200
    locked = client.put(url, headers=headers, json=changed)
    assert locked.status_code == 409 and locked.json['code'] == 'VEHICLE_ARCHIVED'
    restored = client.post(url + '/unarchive', headers=headers).json['vehicle']
    assert restored['maintenance_intervals'] == {'brake_pads': 1234}


def test_disabled_only_has_no_distance_to_relabel_and_no_perfect_score(client, user, auth_headers):
    headers = auth_headers(user.id)
    disabled = dict.fromkeys(MAINTENANCE_INTERVALS, 'disabled')
    response = client.post('/api/vehicles', headers=headers,
                           json={'name': 'No thresholds', 'maintenance_intervals': disabled})
    url = f"/api/vehicles/{response.json['vehicle']['id']}"
    assert client.get(url, headers=headers).json['distance_unit_locked'] is False
    assert client.put(url, headers=headers, json={'distance_unit': 'miles'}).status_code == 200
    health = client.get(url + '/health', headers=headers).json
    assert health['components'] == {} and health['scores']['components'] is None
    assert health['overall_score'] == (100 * 35 + 50 * 30) // 65
    assert not any(item.get('component') for item in health['recommended_actions'])
    enabled = {**disabled, 'brake_fluid': '10001'}
    response = client.put(url, headers=headers, json={'maintenance_intervals': enabled, 'current_mileage': 10001})
    assert response.json['vehicle']['maintenance_intervals']['brake_fluid'] == 10001
    assert client.get(url, headers=headers).json['distance_unit_locked'] is True
    assert client.put(url, headers=headers, json={'distance_unit': 'km'}).status_code == 409
    health = client.get(url + '/health', headers=headers).json
    assert set(health['components']) == {'brake_fluid'} and health['scores']['components'] == 85
    assert [a.get('component') for a in health['recommended_actions'] if 'component' in a] == ['brake_fluid']


def test_malformed_legacy_values_cannot_disable_parts_or_produce_zero_intervals(app, user):
    bad = {'oil_change': 0.25, 'spark_plugs': None, 'air_filter': False, 'brake_pads': 2.5,
           'brake_fluid': 'off', 'coolant': 'Disabled', 'mystery': 'disabled'}
    v = _mk_vehicle(app, user, distance_unit='km', maintenance_intervals=bad)
    assert _effective_intervals(v) == MAINTENANCE_INTERVALS
    assert v.maintenance_intervals == bad


def _edit_headers(headers, revision, action):
    return {**headers, 'X-GearCargo-Mutation-Version': '1',
            'Idempotency-Key': f'template-editor-{action}', 'If-Match': f'"{revision}"'}


@pytest.mark.parametrize('unit,oil', [('km', 10000), ('miles', 6000)])
def test_template_and_vehicle_fields_share_one_revision(client, user, auth_headers, unit, oil):
    """Applying from Edit includes the ordinary form fields as well as the staged map."""
    headers = auth_headers(user.id)
    examples = client.get(CATALOGUE, query_string={'distance_unit': unit}, headers=headers).json['templates']
    original = {**examples['diesel'], 'brake_pads': 32001}
    created = client.post('/api/vehicles', headers=headers, json={
        'name': 'Van', 'distance_unit': unit, 'maintenance_intervals': original, 'current_mileage': oil,
    })
    assert created.status_code == 201
    assert created.json['vehicle']['maintenance_intervals'] == original
    url = f"/api/vehicles/{created.json['vehicle']['id']}"
    first = client.get(url + '/health', headers=headers).json
    assert first['components']['oil_change']['status'] == 'overdue'
    editing = client.get(url, headers=headers).json
    assert editing['health_score'] == first['overall_score']

    # The preview kept the custom brake interval and accepted the EV exclusions.
    staged = {**examples['electric'], 'brake_pads': 32001}
    payload = {'name': 'Electric van', 'current_mileage': oil, 'maintenance_intervals': staged}
    saving = _edit_headers(headers, editing['revision'], 'save')
    result = client.put(url, headers=saving, json=payload)
    assert result.status_code == 200, result.json
    saved = result.json['vehicle']
    assert saved['revision'] == editing['revision'] + 1
    assert saved['health_score'] is None and saved['health_computed_at'] is None

    stale = client.put(url, headers=_edit_headers(headers, editing['revision'], 'replace'),
                       json={'name': 'Lost edit', 'maintenance_intervals': examples['petrol']})
    assert stale.status_code == 409 and stale.json['code'] == 'REVISION_CONFLICT'
    latest = client.get(url, headers=headers).json
    assert latest['name'] == 'Electric van' and latest['maintenance_intervals'] == staged
    assert latest['revision'] == saved['revision']
    health = client.get(url + '/health', headers=headers).json
    assert set(health['components']) == set(MAINTENANCE_INTERVALS) - ELECTRIC_DISABLED
    assert health['components']['brake_pads']['interval'] == 32001
    assert health['overall_score'] > first['overall_score']
    assert client.get(url, headers=headers).json['health_score'] == health['overall_score']


def test_health_refresh_does_not_supersede_a_template_preview(app, client, user, auth_headers):
    headers = auth_headers(user.id)
    v = _mk_vehicle(app, user, distance_unit='km')
    url = f'/api/vehicles/{v.id}'
    preview = client.get(url, headers=headers).json
    selected = client.get(CATALOGUE + '?distance_unit=km', headers=headers).json['templates']['diesel']
    # Viewing Health in another tab only refreshes derived information.
    assert client.get(url + '/health', headers=headers).status_code == 200
    response = client.put(url, headers=_edit_headers(headers, preview['revision'], 'apply'),
                          json={'maintenance_intervals': selected})
    assert response.status_code == 200, response.json
    assert response.json['vehicle']['revision'] == preview['revision'] + 1


def test_archive_during_template_preview_preserves_the_whole_vehicle(app, client, user, auth_headers):
    headers = auth_headers(user.id)
    settings = {'brake_pads': 30123, 'spark_plugs': 'disabled'}
    v = _mk_vehicle(app, user, distance_unit='miles', maintenance_intervals=settings)
    url = f'/api/vehicles/{v.id}'
    template = client.get(CATALOGUE + '?distance_unit=miles', headers=headers).json['templates']['hybrid']
    payload = {'name': 'Edited', 'current_mileage': 2000, 'maintenance_intervals': template}
    archived = client.post(url + '/archive', headers=headers).json['vehicle']
    for version, code in [(v.revision, 'REVISION_CONFLICT'), (archived['revision'], 'VEHICLE_ARCHIVED')]:
        result = client.put(url, headers=_edit_headers(headers, version, code), json=payload)
        assert result.status_code == 409 and result.json['code'] == code
    restored = client.post(url + '/unarchive', headers=headers).json['vehicle']
    assert restored['revision'] == archived['revision'] + 1
    assert restored['name'] == v.name and restored['current_mileage'] == v.current_mileage
    assert restored['maintenance_intervals'] == settings


# FIX-085: the completion odometer is stored as sent when it is a whole number in range, refused otherwise.
@pytest.mark.parametrize('sent, stored', [
    (None, None), (0, 0), (1, 1), (1000, 1000), ('1e3', 1000), (9_999_999, 9_999_999), ('', None),
])
def test_completion_stores_a_valid_odometer(app, client, user, auth_headers, sent, stored):
    vehicle = _mk_vehicle(app, user)
    answer = client.post(f'/api/vehicles/{vehicle.id}/health/actions/complete', headers=auth_headers(user.id),
                         json={'component': 'general_service', 'mileage': sent})
    assert answer.status_code == 201, answer.json
    assert db.session.get(ServiceEntry, answer.json['service_entry_id']).odometer == stored


@pytest.mark.parametrize('sent', [-1, 10_000_000, 4.99, '4.99', True, 'ten', [1]])
def test_completion_refuses_an_invalid_odometer(app, client, user, auth_headers, sent):
    vehicle = _mk_vehicle(app, user)
    answer = client.post(f'/api/vehicles/{vehicle.id}/health/actions/complete', headers=auth_headers(user.id),
                         json={'component': 'general_service', 'mileage': sent})
    assert answer.status_code == 400 and answer.json['field'] == 'mileage'
    assert ServiceEntry.query.count() == 0


# FIX-182: a service recommendation names its issue, so the client can translate it.
def test_service_recommendations_carry_their_issue_id(app, client, user, auth_headers):
    vehicle = _mk_vehicle(app, user)
    with app.app_context():
        db.session.add(ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today() - timedelta(days=410),
                                    title='Service', amount=50, service_type='oil_change'))
        db.session.commit()

    actions = client.get(f'/api/vehicles/{vehicle.id}/health', headers=auth_headers(user.id)).json['recommended_actions']

    service_actions = [action for action in actions if action['type'] == 'service']
    assert {'issue_id': 'overdue_service', 'title': 'Service overdue'}.items() <= service_actions[0].items()


# FIX-183: the limited-history threshold is a distance, 10,000 km, whatever unit the car reads in.
@pytest.mark.parametrize('mileage, unit, flagged', [
    (12000, 'km', True), (7457, 'miles', True), (7457, 'mi', True),
    (9999, 'km', False), (6213, 'miles', False), (6214, 'miles', True), (6214, 'mi', True),
    (12000, 'leagues', False),
])
def test_limited_history_compares_the_same_distance_in_either_unit(app, client, user, auth_headers, mileage, unit, flagged):
    vehicle = _mk_vehicle(app, user, current_mileage=mileage, distance_unit=unit)

    health = client.get(f'/api/vehicles/{vehicle.id}/health', headers=auth_headers(user.id)).json

    assert any(issue['id'] == 'few_services' for issue in health['maintenance']['issues']) is flagged
