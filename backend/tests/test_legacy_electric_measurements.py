"""F05-D. A historical electric label identifies uncertainty, not liquid or energy."""
from decimal import Decimal

import pytest

from app import db
from app.models import FuelEntry, Vehicle
from app.services.calendar_service import get_event_data_for_entry
from app.services.fuel_efficiency import measurement_statuses, recalculate_efficiencies
from app.services.pdf_report_service import get_vehicle_entries
from app.services.unit_rebuild import preview_metrics
from app.utils.timeutils import utc_today
from tests.test_mutation_retries import operation


def _car(user):
    user.currency = 'GBP'
    vehicle = Vehicle(user_id=user.id, name='Mixed history', fuel_type='petrol', distance_unit='km')
    db.session.add(vehicle)
    db.session.flush()
    return vehicle


def _fill(car, odometer, *, liters='10', fuel=None, full=True, amount=10, total=10):
    entry = FuelEntry(user_id=car.user_id, vehicle_id=car.id, date=utc_today(), currency='GBP',
                      odometer=odometer, liters=Decimal(liters), full_tank=full, fuel_type=fuel,
                      price_per_liter=Decimal('0.066') if fuel == 'electric' else 1,
                      station='Needs review' if fuel == 'electric' else 'Liquid',
                      amount=amount, total_price=total)
    db.session.add(entry)
    db.session.flush()
    return entry


@pytest.mark.parametrize('full,odometer', [(False, None), (True, 150)])
def test_unverified_fill_interrupts_a_same_day_window_and_rebuilds_on_deletion(
        user, client, auth_headers, full, odometer):
    car = _car(user)
    first = _fill(car, 100)
    partial = _fill(car, 120, full=False, liters='2.00')
    pending = _fill(car, odometer, liters='75.71', fuel='electric', full=full)
    anchor = _fill(car, 200)
    valid = _fill(car, 400)
    entries = [first, partial, pending, anchor, valid]
    recalculate_efficiencies(car.id, user.id)
    assert list(measurement_statuses(user.id, entries).values()) == [
        'first_full_fill', 'partial', 'pending_electric', 'first_full_fill', 'measured']
    assert measurement_statuses(user.id, [anchor]) == {anchor.id: 'first_full_fill'}
    assert anchor.fuel_efficiency is anchor.trip_distance is None
    assert pending.fuel_efficiency is pending.trip_distance is None
    assert (valid.fuel_efficiency, valid.trip_distance) == (5, 200)
    assert preview_metrics(db.session.connection())['changes'] == []
    db.session.commit()
    headers = operation(auth_headers(user.id), pending.revision)
    response = client.delete(f'/api/fuel/{pending.id}', headers=headers)
    assert response.status_code == 200, response.json
    db.session.expire_all()
    assert (anchor.fuel_efficiency, anchor.trip_distance) == (12, 100)
    assert (valid.fuel_efficiency, valid.trip_distance) == (5, 200)


def test_pending_quantity_excluded_from_liquid_reads_but_cost_retained(user, client, auth_headers):
    car = _car(user)
    _fill(car, 100)
    pending = _fill(car, 200, liters='90.92', fuel='electric', amount=Decimal('4.99'), total=5)
    _fill(car, 300)
    _fill(car, 500)
    recalculate_efficiencies(car.id, user.id)
    db.session.commit()
    headers = auth_headers(user.id)
    base = f'/api/vehicles/{car.id}'

    def read(path):
        response = client.get('/api/' + path, headers=headers)
        assert response.status_code == 200, response.json
        return response.json

    stats = read('fuel/stats')
    assert stats['entry_count'] == 4 and stats['total_cost'] == 35
    assert (stats['total_liters'], stats['avg_price_per_liter'], stats['avg_efficiency']) == (30, 1, 5)
    assert [s['name'] for s in read('fuel/stations')['stations']] == ['Liquid']
    summary = read('vehicles/summary')
    assert summary['total_fuel_volume'] == 30 and summary['total_cost'] == 35
    health = read(f'vehicles/{car.id}/health')
    assert health['carbon_footprint']['total_co2_kg'] == pytest.approx(69.3)
    assert health['cost_efficiency']['total_costs'] == 35
    month = utc_today().strftime('%Y-%m')
    assert health['cost_efficiency']['monthly_costs'][month] == 35
    assert health['carbon_footprint']['monthly_emissions'][month] == pytest.approx(69.3)
    fuel = read(f'fuel/{pending.id}')
    assert fuel['pending_electric'] and fuel['measurement_status'] == 'pending_electric'
    assert fuel['liters'] == 90.92 and fuel['cost'] == 5 and fuel['amount'] == 4.99
    for path, key in [('timeline', 'entries'), ('recent-activity', 'entries'),
                      ('/api/vehicles/recent-transactions', 'transactions')]:
        rows = client.get(path if path.startswith('/') else base + '/' + path, headers=headers).json[key]
        assert next(row['cost'] for row in rows if row['id'] == pending.id) == 5
    day = utc_today().isoformat()
    calendar = read(f'calendar/entries?start_date={day}&end_date={day}')
    item = next(row for row in calendar['entries'] if row['id'] == f'fuel-{pending.id}')
    assert item['details']['liters'] is item['details']['price_per_liter'] is None
    assert item['cost'] == 5 and '90.92' not in item['title']
    event = get_event_data_for_entry('fuel', pending, car.name)
    assert '90.9' not in event['title'] and 'Volume' not in event['description']
    private_report = get_vehicle_entries(car, utc_today(), utc_today(), currency='GBP')
    assert private_report['fuel'][1]['amount'] == 5
    assert 'review' in private_report['fuel'][1]['description'].lower()
    assert '90.92' not in private_report['fuel'][1]['description']


def test_unverified_edit_requires_review_and_missing_price_stays_unknown(user, client, auth_headers):
    car = _car(user)
    row = _fill(car, 50, fuel='electric', amount=None, total=None)
    db.session.commit()
    headers = auth_headers(user.id)
    url = f'/api/fuel/{row.id}'
    response = client.put(url, headers=operation(headers, row.revision), json={'fuel_type': 'diesel', 'liters': 23})
    assert response.status_code == 409
    assert response.json['code'] == 'ELECTRIC_REVIEW_REQUIRED'
    db.session.expire_all()
    assert row.fuel_type == 'electric' and row.liters == 10 and row.amount is None
    assert client.get(url, headers=headers).json['cost'] is None
    fuel_stats = client.get('/api/fuel/stats', headers=headers).json
    assert fuel_stats['unpriced_fuel_count'] == 1 and not fuel_stats['cost_complete']
    assert fuel_stats['total_liters'] == 0 and fuel_stats['avg_price_per_liter'] is None
    stats = client.get(f'/api/vehicles/{car.id}/stats', headers=headers).json
    assert stats['unpriced_fuel_count'] == stats['ytd_unpriced_fuel_count'] == 1
    assert not stats['cost_complete']
    assert client.get(f'/api/vehicles/{car.id}/recent-activity', headers=headers).json['entries'][0]['cost'] is None


def test_ordinary_edit_cannot_reopen_corrected_fuel_or_change_review_history(user, client, auth_headers):
    car = _car(user)
    row = _fill(car, 50, fuel='electric', amount=None, total=None)
    db.session.commit()
    headers = auth_headers(user.id)
    url = f'/api/fuel/{row.id}'
    review = f'/api/vehicles/{car.id}/electric-review/{row.id}'
    response = client.put(review, headers=operation(headers, row.revision),
                          json={'action': 'fuel', 'fuel_type': 'diesel', 'volume': '12',
                                'volume_unit': 'liters', 'full_tank': True})
    assert response.status_code == 200, response.json
    decision = response.json['entry']
    assert decision['status'] == 'fuel' and decision['can_undo']
    assert client.get(url, headers=headers).json['cost'] is None
    response = client.put(url, headers=operation(headers, decision['revision']),
                          json={'fuel_type': 'electric', 'liters': 22})
    assert response.status_code == 409, response.json
    assert response.json['code'] == 'ELECTRIC_REVIEW_REQUIRED'
    assert client.get(review, headers=headers).json['entry'] == decision
    corrected = client.get(url, headers=headers).json
    assert corrected['fuel_type'] == 'diesel' and corrected['liters'] == 12
    response = client.put(url, headers=operation(headers, decision['revision']),
                          json={'fuel_type': 'petrol'})
    assert response.status_code == 200 and response.json['entry']['fuel_type'] == 'petrol'


def test_upgrade_resets_only_ambiguous_measurements_and_dependent_caches(user):
    from migrations.f05d_measurements import reset_pending

    car = _car(user)
    _fill(car, 100)
    before = _fill(car, 200)
    pending = _fill(car, 250, liters='75.71', fuel='electric', amount=Decimal('4.99'), total=5)
    _fill(car, None, full=False)
    anchor = _fill(car, 300)
    after = _fill(car, 400)
    recalculate_efficiencies(car.id, user.id)
    car.health_score = 97
    car.avg_fuel_efficiency = 99
    db.session.flush()
    # Simulate persisted metrics computed by a pre-upgrade server.
    db.session.execute(FuelEntry.__table__.update().where(FuelEntry.id.in_([pending.id, anchor.id]))
                       .values(fuel_efficiency=100, trip_distance=50))
    db.session.expire_all()
    original_revision, stamp = pending.revision, pending.updated_at
    preview = preview_metrics(db.session.connection())
    assert [item['entry_id'] for item in preview['changes']] == [pending.id, anchor.id]
    reset_pending(db.session.connection())
    db.session.expire_all()
    assert pending.trip_distance is pending.fuel_efficiency is None
    assert anchor.trip_distance is anchor.fuel_efficiency is None
    assert before.fuel_efficiency == after.fuel_efficiency == 10
    assert car.health_score is car.avg_fuel_efficiency is None
    assert pending.amount == Decimal('4.99') and pending.total_price == 5
    assert pending.liters == Decimal('75.71') and pending.updated_at == stamp
    assert pending.revision == original_revision + 1
    assert preview_metrics(db.session.connection())['changes'] == []
    reset_pending(db.session.connection())
    db.session.expire_all()
    assert pending.revision == original_revision + 1


# FIX-171: search shows the saved cost, as the timeline does, and a recorded zero as zero.
def test_search_uses_the_saved_cost_with_explicit_nulls(user, client, auth_headers):
    from sqlalchemy import update
    car = _car(user)
    pairs = [(5, Decimal('4.99')), (0, Decimal('4.99')), (None, 0), (None, None), (None, Decimal('2.50'))]
    ids = []
    for index, (total, amount) in enumerate(pairs):
        entry = _fill(car, 100 + index, liters='9', fuel='electric', amount=amount or 1, total=total)
        entry.title = f'Legacy charge {index}'
        ids.append(entry.id)
    db.session.commit()
    # Stored as a legacy import leaves them: the amount column's default would hide a missing amount.
    fills, entries = FuelEntry.__table__, FuelEntry.__mapper__.base_mapper.local_table
    for entry_id, (total, amount) in zip(ids, pairs):
        db.session.execute(update(entries).where(entries.c.id == entry_id).values(amount=amount))
        db.session.execute(update(fills).where(fills.c.id == entry_id).values(total_price=total))
    db.session.commit()

    results = client.get('/api/search?q=Legacy charge', headers=auth_headers(user.id)).json['results']['entries']
    by_id = {row['id']: row['amount'] for row in results}

    assert [by_id[entry_id] for entry_id in ids] == [5, 0, 0, None, 2.5]
