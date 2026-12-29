"""F05-E. Online charging and legacy fuel forms share an expense, never a unit."""
from decimal import Decimal

import pytest

from app import db
from app.models import Attachment, ChargingEntry, FuelEntry, Vehicle
from tests.test_charging import garage
from tests.test_mutation_retries import operation
from tests.test_receipt_review_links import receipt


HOME = dict(energy_kwh='20.000', energy_basis='metered', tariff_per_kwh='0.25',
            fixed_fee='1.50', currency='GBP', location_type='home', date='2026-01-01')


def test_header_and_new_fuel_writes_require_kwh_for_electricity(client, garage, app):
    auth, car, _ = garage
    car.fuel_type = 'electric'
    db.session.commit()
    item = f'/api/vehicles/{car.id}'
    for path in [item, item + '?view=header']:
        response = client.get(path, headers=auth).json
        assert response['fuel_type'] == 'electric' and response['charging_writes_enabled']
    payload = dict(vehicle_id=car.id, liters=20, total_cost=5, mileage=1200)
    for fields in [{}, dict(fuel_type='electric'), dict(fuel_type=''), dict(fuel_type=None)]:
        rejected = client.post('/api/fuel', json=payload | fields, headers=operation(auth))
        assert rejected.status_code == 400 and rejected.json['code'] == 'CHARGING_REQUIRED'
    assert car.current_mileage == 0
    car.fuel_type = 'plugin_hybrid'
    db.session.commit()
    invalid = client.post('/api/fuel', headers=auth, json=payload | dict(fuel_type='electric'))
    assert invalid.status_code == 400
    assert FuelEntry.query.count() == ChargingEntry.query.count() == 0
    valid = client.post('/api/fuel', headers=operation(auth), json=payload | dict(fuel_type='petrol'))
    assert valid.status_code == 201
    row = valid.json['entry']
    relabel = client.put(f"/api/fuel/{row['id']}", headers=operation(auth, row['revision']), json={'fuel_type': 'electric'})
    assert relabel.status_code == 409 and FuelEntry.query.one().fuel_type == 'petrol'
    app.config['CHARGING_WRITES_ENABLED'] = False
    assert not client.get(item + '?view=header', headers=auth).json['charging_writes_enabled']
    assert client.post('/api/fuel', headers=auth, json=payload | dict(fuel_type='electric')).status_code == 400


def test_home_tariff_is_only_a_draft_suggestion(client, garage):
    auth, _, url = garage
    defaults = '/api/vehicles/charging-defaults'
    def set_rate(rate):
        return client.put(defaults, headers=operation(auth), json=dict(currency='GBP', tariff_per_kwh=rate)).json
    first = set_rate('0.234567')
    saved = client.post(url, headers=operation(auth), json=HOME | dict(tariff_per_kwh=first['tariff_per_kwh']))
    assert saved.status_code == 201
    row = saved.json['entry']
    assert row['amount'] == '6.19'
    assert set_rate('0.33')['tariff_per_kwh'] == '0.330000'
    assert client.get(f"{url}/{row['id']}", headers=auth).json == row
    for location in ('home', 'public'):
        unpriced = client.post(url, headers=operation(auth), json=HOME | dict(
            tariff_per_kwh=None, location_type=location))
        assert unpriced.json['entry']['amount'] is None
        free = client.post(url, headers=operation(auth), json=HOME | dict(
            location_type=location, billed_total='0'))
        assert free.json['entry']['amount'] == '0.00'


def test_online_receipt_claim_and_retry_for_new_and_edited_charges(client, garage, user):
    auth, car, url = garage
    saved = None
    for posting in [True, False]:
        document = db.session.get(Attachment, receipt(user.id, car.id))
        db.session.commit()
        data = HOME | dict(receipt_attachment_id=document.id, receipt_revision=document.revision)
        method = client.post if posting else client.put
        path = url if posting else f"{url}/{saved['id']}"
        headers = operation(auth, None if posting else saved['revision'])
        response = method(path, json=data, headers=headers)
        assert response.status_code == (201 if posting else 200), response.json
        record = response.json['entry']
        assert record['amount'] == '6.50' and record['tariff_per_kwh'] == '0.250000'
        if saved:
            assert saved['revision'] < record['revision']
        saved = record
        assert len(saved['attachments']) == (1 if posting else 2)
        retry = method(path, json=data, headers=headers)
        assert retry.headers['Idempotent-Replay'] == 'true' and retry.data == response.data
        linked = client.get(f'/api/attachments/{document.id}', headers=auth).json
        assert linked['expense_link'] == {'kind': 'charging', 'id': saved['id']}
        assert client.post(url, json=data, headers=operation(auth)).status_code == 409
    assert ChargingEntry.query.one().amount == Decimal('6.50')
    removed = client.delete(f"{url}/{saved['id']}", headers=operation(auth, saved['revision']))
    assert removed.status_code == 200 and not ChargingEntry.query.count()
    assert Attachment.query.filter_by(vehicle_id=car.id, entry_id=None).count() == 2


@pytest.mark.parametrize('case', ['wrong_car', 'stale', 'missing', 'invalid_charge', 'commit_failure'])
def test_failed_charge_keeps_document_unlinked(client, garage, user, case, monkeypatch):
    auth, car, url = garage
    other = Vehicle(user_id=user.id, name='Different vehicle')
    db.session.add(other)
    db.session.commit()
    document = db.session.get(Attachment, receipt(user.id, other.id if case == 'wrong_car' else car.id))
    db.session.commit()
    data = HOME | dict(receipt_attachment_id=document.id, receipt_revision=document.revision, odometer=500)
    headers = operation(auth)
    if case == 'stale':
        data['receipt_revision'] += 1
    if case == 'missing':
        del data['receipt_revision']
    if case == 'invalid_charge':
        data['energy_kwh'] = '-1'
    if case == 'commit_failure':
        def fail():
            raise RuntimeError('cancel transaction')
        with monkeypatch.context() as patch:
            patch.setattr(db.session, 'commit', fail)
            with pytest.raises(RuntimeError, match='cancel transaction'):
                client.post(url, json=data, headers=headers)
    else:
        result = client.post(url, json=data, headers=headers)
        assert result.status_code == {'wrong_car': 404, 'stale': 409}.get(case, 400)
    assert document.entry_id is None and car.current_mileage == 0 and not ChargingEntry.query.count()
    if case == 'commit_failure':
        assert client.post(url, json=data, headers=headers).status_code == 201
