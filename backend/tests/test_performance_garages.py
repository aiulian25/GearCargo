"""B01 contracts shared by fresh SQLite and PostgreSQL test runs."""
from datetime import timedelta
from decimal import Decimal
from io import BytesIO
from pathlib import Path

import pytest
from PIL import Image

from app import db
from app.models import Attachment, Entry, FuelEntry, User, Vehicle
from tests.performance_garages import (NOW, PROFILES, SEED, TODAY, performance_garage,
                                       seed_garage)


# Independent expectations for the default seed. Money is in GBP pence.
# (cars, active rows, recorded, scheduled insurance, active badges, expiring badges)
EXPECTED = {
    'empty':         (0,     0,        0,      0,  0, 0),
    'small':         (1,   100,   364728,  10000,  1, 1),
    'large':         (10, 10000, 35160529, 100000, 10, 6),
    'timeline':      (1,   200,   695528,      0,  0, 0),
    'policies':      (10,    0,        0, 100000, 10, 6),
    'ledger':        (1,  1001,  3485458,  40000,  1, 1),
    'fuel_frequent': (1, 10000, 27524910,      0,  0, 0),
    'fuel_distant':  (1, 10000, 27524910,      0,  0, 0),
}


def _get(client, path, headers):
    response = client.get('/api/' + path, headers=headers)
    assert response.status_code == 200, response.get_json()
    return response.get_json()


@pytest.mark.parametrize('performance_garage', EXPECTED, indirect=True)
def test_fresh_profile_matches_reference(app, client, auth_headers, performance_garage):
    garage = performance_garage
    name = garage.profile
    cars, count, recorded, insurance, active, expiring = EXPECTED[name]
    headers = auth_headers(garage.owner_id)
    assert garage.vehicle_ids == tuple(range(1, cars + 1))
    assert [v['id'] for v in _get(client, 'vehicles', headers)['vehicles']] == list(garage.vehicle_ids)
    summary = _get(client, 'vehicles/summary', headers)
    assert summary['as_of'] == summary['end_date'] == '2026-06-15'
    assert summary['vehicle_count'] == cars
    assert summary['converted'] and summary['currency'] == 'GBP'
    assert summary['recorded_total'] == recorded / 100
    assert summary['insurance_estimate'] == insurance / 100
    assert summary['total_cost'] == (recorded + insurance) / 100

    policies = _get(client, 'insurance/active', headers)['policies']
    expiring_soon = _get(client, 'insurance/expiring?days=30', headers)['policies']
    assert [p['id'] for p in policies] == list(range(1, PROFILES[name].policies + 1))
    assert {p['vehicle_id'] for p in policies} == set(garage.vehicle_ids[:active])
    assert {p['vehicle_id'] for p in expiring_soon} == set(garage.vehicle_ids[:expiring])
    assert all(p['is_active'] for p in policies)
    expected_days = [1, 7, 14, 21, 29, 30][:len(policies)]
    nearest = {}
    for policy in expiring_soon:
        nearest.setdefault(policy['vehicle_id'], policy['days_until_expiry'])
    assert nearest == dict(zip(garage.vehicle_ids[:expiring], expected_days[:expiring], strict=True))
    assert [p['days_until_expiry'] for p in expiring_soon] == expected_days
    assert [p['end_date'] for p in expiring_soon] == [
        (TODAY + timedelta(days=days)).isoformat() for days in expected_days]

    with app.app_context():
        assert User.query.count() == 2
        scoped = name in ('small', 'large')
        assert Vehicle.query.count() == cars + (2 if scoped else 0)
        assert Entry.query.count() == count + (2 if scoped else 0)
        assert Attachment.query.count() == (2 * cars if scoped else 0)
        rows = (db.session.query(Entry.id, Entry.vehicle_id, Entry.type, Entry.currency)
                .filter(Entry.vehicle_id.in_(garage.vehicle_ids), Entry.user_id == garage.owner_id)
                .order_by(Entry.vehicle_id.desc(), Entry.date.desc(), Entry.id.desc()).all())
        assert [row.id for row in rows] == list(range(count, 0, -1))
        if count:
            assert {row.currency for row in rows} == {'GBP', 'EUR', 'USD'}
            for vid in garage.vehicle_ids:
                history = [row for row in rows if row.vehicle_id == vid]
                assert len(history) == count // cars
                types = {row.type for row in history}
                if name.startswith('fuel_'):
                    assert types == {'fuel'}
                else:
                    assert types == {'fuel', 'service', 'repair', 'tax', 'parking', 'consumable'}
    if scoped:
        photos = [v['photo_url'] for v in summary['vehicles']]
        sizes = set()
        for url in photos:
            with client.get(url) as photo:
                assert photo.status_code == 200
                with Image.open(BytesIO(photo.data)) as image:
                    sizes.add(image.size)
                    image.verify()
        assert sizes == ({(320, 180), (1920, 1080)} if cars > 1 else {(320, 180)})
        archived = _get(client, 'vehicles/archived', headers)['vehicles']
        assert [v['id'] for v in archived] == [garage.archived_id]
        other = _get(client, 'vehicles/summary', auth_headers(garage.other_owner_id))
        assert [v['id'] for v in other['vehicles']] == [garage.other_vehicle_id]
        assert other['total_cost'] == 99999

    if name.startswith('fuel_'):
        with app.app_context():
            full = FuelEntry.query.filter_by(full_tank=True).order_by(FuelEntry.id)
            ids = [row.id for row in full.with_entities(FuelEntry.id)]
            assert ids == ([1, 10000] if name == 'fuel_distant' else [1, *range(2, 10001, 2)])
        page = _get(client, 'fuel?per_page=20', headers)
        assert page['total'] == 10000
        assert [item['id'] for item in page['entries']] == list(range(10000, 9980, -1))
        latest = page['entries'][0]
        assert latest['measurement_status'] == 'measured'
        assert latest['trip_distance'] == (999900 if name == 'fuel_distant' else 200)


@pytest.mark.parametrize('performance_garage', ['timeline'], indirect=True)
def test_tied_dates_across_timeline_pages(client, auth_headers, performance_garage):
    headers = auth_headers(performance_garage.owner_id)
    url = f'vehicles/{performance_garage.vehicle_ids[0]}/timeline?per_page=10'
    first = _get(client, url, headers)
    second = _get(client, url + '&page=2', headers)
    assert first['total'] == 200
    assert first['entries'][-1]['date'] == second['entries'][0]['date']
    assert [entry['id'] for entry in first['entries'] + second['entries']] == list(range(200, 180, -1))
    assert all(entry['created_at'] == '2026-06-15T12:00:00Z' for entry in first['entries'])
    assert 'insurance' not in second


def test_fixture_clock_scope_media_and_links(app, client, auth_headers, performance_garage, tmp_path):
    headers = auth_headers(performance_garage.owner_id)
    car = _get(client, 'vehicles', headers)['vehicles'][0]
    assert car['created_at'] == '2026-06-15T12:00:00Z'
    seasons = _get(client, 'checklists', headers)['checklists']
    assert next(item for item in seasons if item['id'] == 'summer')['is_in_season']
    latest = _get(client, 'fuel?per_page=1', headers)['entries'][0]
    receipt, = latest['attachments']
    assert receipt['entry_id'] == latest['id'] and receipt['has_text']
    with client.get(receipt['download_url'], headers=headers) as response:
        assert response.status_code == 200
        assert len(response.data) == receipt['file_size']
        Image.open(BytesIO(response.data)).verify()
    with app.app_context():
        assert db.session.get(Vehicle, car['id']).updated_at == NOW
        for attachment in Attachment.query.all():
            assert attachment.vehicle_id == attachment.entry.vehicle_id == car['id']
            assert attachment.user_id == attachment.entry.user_id == performance_garage.owner_id
            assert Path(attachment.filepath).is_relative_to(tmp_path)
            assert attachment.updated_at == NOW


def test_seed_safety_and_variation(app, tmp_path, monkeypatch):
    assert PROFILES.keys() == EXPECTED.keys()
    with monkeypatch.context() as patch:
        patch.setitem(app.config, 'TESTING', False)
        with pytest.raises(RuntimeError, match='test app'):
            seed_garage(app, patch, tmp_path)
    seed_garage(app, monkeypatch, tmp_path, seed=SEED + 1)
    with pytest.raises(RuntimeError, match='empty'):
        seed_garage(app, monkeypatch, tmp_path)
    with app.app_context():
        first = FuelEntry.query.order_by(FuelEntry.id).first()
        assert first.date == TODAY - timedelta(days=33)
        assert first.liters == 35  # The default seed produces 29.
        assert first.amount == Decimal('1.50') * first.liters
        assert User.query.count() == 2
