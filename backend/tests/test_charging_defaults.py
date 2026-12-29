"""F05-E. A private home tariff pre-fills new drafts without repricing any purchase."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from io import BytesIO
import json
from threading import Barrier

import pytest

from app import db
from app.models import ChargingEntry, MutationOperation, User
from app.routes.backup import create_backup_zip, gather_user_data, restore_from_json, restore_from_zip
from app.services.backup_schema import BackupSchemaError, prepare_backup
from tests.test_backup_full_roundtrip import make_target
from tests.test_charging import create, garage
from tests.test_mutation_retries import operation


URL = '/api/vehicles/charging-defaults'
PREF = 'home_charging_tariff'
EMPTY = dict(tariff_per_kwh=None, currency=None)
RATE = dict(tariff_per_kwh='0.234567', currency='GBP')


def test_tariff_is_owner_only_online_and_does_not_reprice_sessions(client, user, garage, auth_headers):
    auth, _, sessions = garage
    other = auth_headers(make_target().id)
    user.preferences = {'checklist_settings': {'enabled': True}}
    db.session.commit()
    assert client.get(URL).status_code == client.put(URL, json=RATE).status_code == 401
    blank = client.get(URL, headers=auth)
    assert blank.json == dict(enabled=True, **EMPTY)
    assert 'no-store' in blank.headers['Cache-Control'] and blank.headers['X-GearCargo-Online-Only'] == '1'
    assert PREF not in user.preferences
    saved = client.put(URL, headers=operation(auth), json=RATE)
    assert saved.status_code == 200 and saved.json == dict(enabled=True, **RATE)
    assert client.get(URL, headers=other).json == blank.json
    assert user.preferences == {'checklist_settings': {'enabled': True}, PREF: RATE}
    assert PREF not in user.to_profile_dict(include_private=True)['preferences']
    assert client.get(URL, headers=auth).json == saved.json
    original = create(client, garage, **RATE)
    assert original['amount'] == '4.69'
    # A session stores exactly the rate supplied by the draft. Neither a public
    # charge nor a home session without a confirmed rate inherits this setting.
    for location in ('public', 'home'):
        row = create(client, garage, location_type=location)
        assert row['tariff_per_kwh'] is row['amount'] is None
    user.currency = 'EUR'
    db.session.commit()
    assert client.get(URL, headers=auth).json == saved.json
    free = client.put(URL, headers=operation(auth), json=dict(tariff_per_kwh=0, currency='EUR'))
    assert free.json == dict(enabled=True, tariff_per_kwh='0.000000', currency='EUR')
    assert client.get(URL, headers=auth).json == free.json
    assert client.put(URL, headers=operation(auth), json=EMPTY).json == blank.json
    assert user.preferences == {'checklist_settings': {'enabled': True}}
    assert client.get(f"{sessions}/{original['id']}", headers=auth).json == original


def test_retry_cannot_replace_a_newer_default(client, user, auth_headers):
    auth = auth_headers(user.id)
    headers = operation(auth)
    saved = client.put(URL, headers=headers, json=RATE)
    assert saved.status_code == 200
    changed = client.put(URL, headers=operation(auth), json=dict(tariff_per_kwh='0.25', currency='EUR'))
    assert changed.json == dict(enabled=True, tariff_per_kwh='0.250000', currency='EUR')
    replay = client.put(URL, headers=headers, json=RATE)
    assert replay.headers['Idempotent-Replay'] == 'true' and replay.data == saved.data
    assert client.put(URL, headers=headers, json=EMPTY).status_code == 409
    assert client.get(URL, headers=auth).json == changed.json
    assert MutationOperation.query.count() == 2 and ChargingEntry.query.count() == 0


def test_independent_home_tariff_saves_keep_other_settings(app, user, auth_headers):
    if db.engine.dialect.name != 'postgresql':
        pytest.skip('Requires PostgreSQL account locks')
    user.preferences = {'seasonal_checklists': {'spring': True}}
    db.session.commit()
    auth = auth_headers(user.id)
    tariffs = [RATE, {'tariff_per_kwh': '0.000000', 'currency': 'EUR'}]
    barrier = Barrier(2)

    def update(rate):
        barrier.wait(timeout=10)
        return app.test_client().put(URL, headers=operation(auth), json=rate)

    db.session.remove()
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(update, tariffs))
    assert [response.json for response in responses] == [dict(enabled=True, **rate) for rate in tariffs]
    prefs = app.test_client().get(URL, headers=auth).json
    assert prefs in [response.json for response in responses]
    assert MutationOperation.query.count() == 2
    assert User.query.one().preferences['seasonal_checklists'] == {'spring': True}


def test_default_validation_and_disabled_writes(app, client, user, auth_headers, monkeypatch):
    auth = auth_headers(user.id)
    user.preferences = {PREF: RATE}
    db.session.commit()
    for bad in [
        [], {}, {'currency': 'EUR'}, {'tariff_per_kwh': '0.05'}, RATE | {'vehicle_id': 2},
        *(RATE | {'currency': value} for value in [None, '', 'XXX', 'KWD', True]),
        *(RATE | {'tariff_per_kwh': value} for value in [
            None, '', True, 'NaN', 'Infinity', '-0.01', '0.0000001', '1000000', {}, [],
        ]),
    ]:
        response = client.put(URL, headers=operation(auth), json=bad)
        assert response.status_code == 400, (bad, response.json)
        assert user.preferences == {PREF: RATE}
    monkeypatch.setitem(app.config, 'CHARGING_WRITES_ENABLED', False)
    assert client.get(URL, headers=auth).json == dict(enabled=False, **RATE)
    response = client.put(URL, headers=operation(auth), json=EMPTY)
    assert response.status_code == 403 and response.json['code'] == 'CHARGING_DISABLED'
    assert user.preferences == {PREF: RATE} and not MutationOperation.query.count()


@pytest.mark.parametrize('kind', ['json', 'zip'])
def test_backup_preserves_home_rate_and_local_preferences(user, app, kind):
    user.preferences = {PREF: RATE, 'unrelated': 'source'}
    target = make_target()
    target.preferences = {'unrelated': 'keep'}
    db.session.commit()
    archive, data = create_backup_zip(user)
    assert data['user']['preferences']['preferences'] == {PREF: RATE}
    with app.test_request_context():
        if kind == 'zip':
            response = restore_from_zip(target, BytesIO(archive.getvalue()), 'merge')
        else:
            response = restore_from_json(target, BytesIO(json.dumps(data).encode()), 'merge')
        assert response.status_code == 200, response.json
        db.session.refresh(target)
        assert target.preferences == {PREF: RATE, 'unrelated': 'keep'}
        data['user']['preferences']['preferences'].pop(PREF)
        response = restore_from_json(target, BytesIO(json.dumps(data).encode()), 'replace')
        assert response.status_code == 200
        db.session.refresh(target)
        assert target.preferences == {PREF: RATE, 'unrelated': 'keep'}


def test_invalid_tariff_is_never_applied_or_exported(user, client, auth_headers):
    corrupt = RATE | {'unexpected': 'not portable'}
    user.preferences = {PREF: corrupt, 'seasonal_checklists': {'spring': True}}
    db.session.commit()
    assert client.get(URL, headers=auth_headers(user.id)).json == dict(enabled=True, **EMPTY)
    data = gather_user_data(user, False)
    assert data['user']['preferences']['preferences'] == {'seasonal_checklists': {'spring': True}}
    assert user.preferences[PREF] == corrupt
    for bad in [corrupt, EMPTY, RATE | {'tariff_per_kwh': '0.1234567'}, RATE | {'currency': 'XXX'}]:
        payload = deepcopy(data)
        payload['user']['preferences']['preferences'][PREF] = bad
        with pytest.raises(BackupSchemaError) as error:
            prepare_backup(payload)
        assert error.value.issue['path'] == f'user.preferences.preferences.{PREF}'
