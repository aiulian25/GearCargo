"""Personal dashboard preferences follow source vehicle identity across restores."""
from copy import deepcopy
from io import BytesIO
import json

import pytest

from app import db
from app.models import Vehicle
from app.routes.backup import create_backup_zip, gather_user_data, import_backup_data, restore_from_json, restore_from_zip
from app.services.backup_schema import BackupSchemaError, prepare_backup
from tests.test_backup_full_roundtrip import make_target


def layout(favourite=None):
    return {
        'version': 1,
        'widgets': [{'id': name, 'visible': name != 'fuel_prices'}
                    for name in ('recent_transactions', 'fleet_forecast', 'garage', 'due_soon', 'fuel_prices')],
        'pinned_actions': ['add_fuel', 'scan_receipt'],
        'favourite_vehicle_id': favourite,
    }


def car(owner, name):
    vehicle = Vehicle(user_id=owner.id, name=name)
    db.session.add(vehicle)
    db.session.flush()
    return vehicle


@pytest.mark.parametrize('mode', ['merge', 'replace'])
def test_layout_follows_source_vehicle_on_restore_and_replay(app, user, mode):
    source = car(user, 'Imported car')
    user.preferences = {'dashboard_layout': layout(source.id), 'checklist_settings': {'enabled': False},
                        'local_setting': 'never portable'}
    target = make_target()
    local = car(target, 'Local car')
    target.preferences = {'local_setting': 'keep', 'dashboard_layout': layout(local.id)}
    db.session.commit()
    archive, data = create_backup_zip(user)
    portable = data['user']['preferences']['preferences']
    assert portable == {'dashboard_layout': layout(source.id), 'checklist_settings': {'enabled': False}}

    with app.test_request_context():
        response = restore_from_zip(target, BytesIO(archive.getvalue()), mode)
    assert response.status_code == 200, response.json
    restored = Vehicle.query.filter_by(user_id=target.id, name='Imported car').one()
    assert restored.id not in (local.id, source.id)
    expected = {'dashboard_layout': layout(restored.id), 'checklist_settings': {'enabled': False},
                'local_setting': 'keep'}
    db.session.refresh(target)
    assert target.preferences == expected

    target.preferences = {'local_setting': 'keep'}
    db.session.commit()
    with app.test_request_context():
        replay = restore_from_json(target, BytesIO(json.dumps(data).encode()), mode)
    assert replay.status_code == 200, replay.json
    assert replay.json['imported']['exact_repeats'] == 1
    db.session.refresh(target)
    assert target.preferences == expected
    assert Vehicle.query.filter_by(user_id=target.id).count() == 2


def test_missing_source_id_cannot_select_unrelated_local_vehicle(user):
    target = make_target()
    local = car(target, 'Same number only')
    db.session.commit()
    data = gather_user_data(user, False)
    data['user']['preferences']['preferences']['dashboard_layout'] = layout(local.id)
    original = deepcopy(data)
    import_backup_data(target, data)
    assert target.preferences['dashboard_layout'] == layout(None)
    assert data == original


def test_archived_destination_is_not_selected_on_replay(user):
    source = car(user, 'Initially active')
    user.preferences = {'dashboard_layout': layout(source.id)}
    target = make_target()
    data = gather_user_data(user, False)
    _, vehicles, _ = import_backup_data(target, data)
    restored = db.session.get(Vehicle, vehicles[source.id])
    restored.archived = True
    db.session.commit()
    import_backup_data(target, data, 'replace')
    assert target.preferences['dashboard_layout'] == layout(None)
    assert restored.archived


@pytest.mark.parametrize('mode', ['merge', 'replace'])
def test_older_backup_without_layout_preserves_existing_preferences(user, mode):
    target = make_target()
    local = car(target, 'Local car')
    expected = {'dashboard_layout': layout(local.id), 'local_setting': 'keep'}
    target.preferences = deepcopy(expected)
    db.session.commit()
    data = gather_user_data(user, False)
    assert 'dashboard_layout' not in data['user']['preferences']['preferences']
    data['version'] = '4.7'
    import_backup_data(target, data, mode)
    assert target.preferences == expected


@pytest.mark.parametrize('mode', ['merge', 'replace'])
def test_missing_dashboard_clears_stale_favourite_before_id_reuse(user, mode):
    source = car(user, 'Incoming')
    target = make_target()
    stale_id = source.id + 1
    target.preferences = {'dashboard_layout': layout(stale_id), 'local_setting': 'keep'}
    db.session.commit()
    _, vehicle_map, _ = import_backup_data(target, gather_user_data(user, False), mode)
    assert vehicle_map[source.id] == stale_id
    assert target.preferences == {'dashboard_layout': layout(None), 'local_setting': 'keep'}


def test_malformed_stored_layout_is_omitted_without_losing_other_data(user):
    source = car(user, 'Still backed up')
    original = {'dashboard_layout': {'version': 999}, 'checklist_settings': {'enabled': False}}
    user.preferences = deepcopy(original)
    db.session.commit()
    data = gather_user_data(user, False)
    assert data['user']['preferences']['preferences'] == {'checklist_settings': {'enabled': False}}
    assert data['vehicles'][0]['id'] == source.id and user.preferences == original


def test_absent_layout_does_not_change_unreadable_local_version(user):
    target = make_target()
    original = {'dashboard_layout': {**layout(888), 'version': 2}}
    target.preferences = deepcopy(original)
    db.session.commit()
    import_backup_data(target, gather_user_data(user, False), 'replace')
    assert target.preferences == original


def test_export_removes_archived_favourite_without_mutating_the_profile(user):
    archived = car(user, 'Archived')
    archived.archived = True
    user.preferences = {'dashboard_layout': layout(archived.id)}
    db.session.commit()
    data = gather_user_data(user, False)
    assert data['user']['preferences']['preferences']['dashboard_layout'] == layout(None)
    assert user.preferences['dashboard_layout'] == layout(archived.id)


@pytest.mark.parametrize('change', [
    {'version': 999}, {'favourite_vehicle_id': True}, {'pinned_actions': ['unknown']},
    {'widgets': [{'id': 'garage', 'visible': True}] * 2}, {'unexpected': 'never import'},
])
def test_invalid_layout_fails_preflight_before_restore(user, change):
    data = gather_user_data(user, False)
    data['user']['preferences']['preferences']['dashboard_layout'] = {**layout(), **change}
    before = deepcopy(data)
    with pytest.raises(BackupSchemaError) as invalid:
        prepare_backup(data)
    assert invalid.value.issue['path'] == 'user.preferences.preferences.dashboard_layout'
    assert data == before


def test_archived_source_favourite_and_new_widgets_are_normalized(user):
    archived = car(user, 'Archived')
    archived.archived = True
    db.session.commit()
    data = gather_user_data(user, False)
    partial = layout(archived.id)
    partial['widgets'] = [{'id': 'recent_transactions', 'visible': False}]
    data['user']['preferences']['preferences']['dashboard_layout'] = partial
    prepared = prepare_backup(data)
    restored = prepared.preferences['preferences']['dashboard_layout']
    assert restored['favourite_vehicle_id'] is None
    assert restored['widgets'][0] == {'id': 'recent_transactions', 'visible': False}
    assert {'id': 'due_soon', 'visible': True} in restored['widgets']
    assert restored['widgets'][-1] == {'id': 'fleet_forecast', 'visible': False}
    assert partial['favourite_vehicle_id'] == archived.id and len(partial['widgets']) == 1
