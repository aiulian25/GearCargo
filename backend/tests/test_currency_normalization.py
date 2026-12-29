"""Tests for F1 — currency normalization (backend/app/services/currency.py +
the cost-analytics / summary endpoints).

Rates are patched to a fixed EUR-based dict so the tests are deterministic and
never touch the network.
"""

from datetime import timedelta

import pytest
from sqlalchemy import null

from app import db
from app.models import User, Vehicle, FuelEntry, ServiceEntry
from app.services import currency as currency_svc
from app.utils.timeutils import utc_today


# EUR-based: "units of X per 1 EUR" (EUR itself is the base = 1.0, not a key).
FIXED_RATES = {'GBP': 0.86, 'USD': 1.08, 'RON': 5.0}


@pytest.fixture(autouse=True)
def _patch_rates(monkeypatch):
    """Force deterministic, offline rates for every test in this module."""
    monkeypatch.setattr(currency_svc, 'get_rates_cached', lambda app: dict(FIXED_RATES))
    # The route modules imported the symbol by name, so patch those bindings too.
    import app.routes.vehicles as vroutes
    import app.routes.fuel as froutes
    monkeypatch.setattr(vroutes, 'get_rates_cached', lambda app: dict(FIXED_RATES))
    monkeypatch.setattr(froutes, 'get_rates_cached', lambda app: dict(FIXED_RATES))


def _mk_vehicle(user_id, name='Focus'):
    v = Vehicle(user_id=user_id, name=name, make='Ford', model='Focus')
    db.session.add(v)
    db.session.commit()
    db.session.refresh(v)
    return v


# --- Pure helper -----------------------------------------------------------

def test_to_display_same_currency_is_passthrough():
    amt, ok = currency_svc.to_display(100, 'GBP', 'GBP', FIXED_RATES)
    assert ok is True and amt == 100


def test_to_display_eur_to_gbp():
    amt, ok = currency_svc.to_display(100, 'EUR', 'GBP', FIXED_RATES)
    assert ok is True and round(amt, 2) == 86.00  # 100 EUR * 0.86


def test_to_display_usd_to_gbp_pivots_through_eur():
    amt, ok = currency_svc.to_display(100, 'USD', 'GBP', FIXED_RATES)
    # 100 USD -> EUR (/1.08) -> GBP (*0.86)
    assert ok is True and round(amt, 2) == round(100 / 1.08 * 0.86, 2)


def test_to_display_missing_rate_flags_unconverted():
    amt, ok = currency_svc.to_display(100, 'JPY', 'GBP', FIXED_RATES)
    assert ok is False and amt == 100  # returned unchanged, flagged


def test_sum_to_display_reports_fx_and_converted():
    total, converted, fx = currency_svc.sum_to_display(
        [('EUR', 100), ('USD', 100)], 'GBP', FIXED_RATES)
    assert converted is True and fx is True
    assert round(total, 2) == round(100 * 0.86 + 100 / 1.08 * 0.86, 2)


@pytest.mark.parametrize('unlabelled, exact', [(100, False), (0, True)])
def test_sum_to_display_leaves_out_an_amount_with_no_currency(unlabelled, exact):
    """It used to be counted as euros. An unknown currency belongs in no total."""
    total, converted, fx = currency_svc.sum_to_display(
        [('GBP', 50), (None, unlabelled)], 'GBP', FIXED_RATES)
    assert (total, converted, fx) == (50, exact, False)


# --- Endpoint: cost-analytics ---------------------------------------------

def test_cost_analytics_converts_mixed_currencies_to_user_currency(app, client, user, auth_headers):
    """Acceptance: user.currency=GBP, EUR 100 + USD 100 -> single GBP total,
    display_currency='GBP', converted=True."""
    with app.app_context():
        u = db.session.get(User, user.id)
        u.currency = 'GBP'
        db.session.commit()
        v = _mk_vehicle(user.id)
        today = utc_today()
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=v.id,
                                 date=today - timedelta(days=3), amount=100,
                                 total_price=100, currency='EUR', fuel_type='petrol'))
        db.session.add(ServiceEntry(user_id=user.id, vehicle_id=v.id,
                                    date=today - timedelta(days=2), amount=100,
                                    currency='USD', title='Service'))
        db.session.commit()
        vid = v.id

    resp = client.get(f'/api/vehicles/{vid}/cost-analytics', headers=auth_headers(user.id))
    assert resp.status_code == 200
    data = resp.get_json()

    assert data['display_currency'] == 'GBP'
    assert data['currency'] == 'GBP'
    assert data['converted'] is True
    assert data['fx_applied'] is True
    expected = round(100 * 0.86 + 100 / 1.08 * 0.86, 2)
    assert data['total_cost'] == expected


def test_cost_analytics_flags_unconverted_when_rate_missing(app, client, user, auth_headers):
    with app.app_context():
        u = db.session.get(User, user.id)
        u.currency = 'GBP'
        db.session.commit()
        v = _mk_vehicle(user.id)
        today = utc_today()
        # JPY has no rate in FIXED_RATES -> converted must be False.
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=v.id,
                                 date=today - timedelta(days=1), amount=5000,
                                 total_price=5000, currency='JPY', fuel_type='petrol'))
        db.session.commit()
        vid = v.id

    resp = client.get(f'/api/vehicles/{vid}/cost-analytics', headers=auth_headers(user.id))
    assert resp.status_code == 200
    data = resp.get_json()
    assert data['converted'] is False
    assert data['display_currency'] == 'GBP'


# --- Endpoint: fleet summary (also verifies the is_active->archived fix) ----

def test_summary_converts_and_ignores_archived(app, client, user, auth_headers):
    with app.app_context():
        u = db.session.get(User, user.id)
        u.currency = 'GBP'
        db.session.commit()
        v = _mk_vehicle(user.id)
        today = utc_today()
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=v.id,
                                 date=today - timedelta(days=1), amount=100,
                                 total_price=100, currency='EUR', fuel_type='petrol'))
        db.session.commit()
        vid = v.id

    resp = client.get('/api/vehicles/summary', headers=auth_headers(user.id))
    assert resp.status_code == 200  # would 500 before the is_active fix
    data = resp.get_json()
    assert data['display_currency'] == 'GBP'
    assert data['total_cost'] == round(100 * 0.86, 2)
    assert data['fx_applied'] is True

    # Archiving the only vehicle drops it from the summed total.
    with app.app_context():
        vv = db.session.get(Vehicle, vid)
        vv.archived = True
        db.session.commit()
    resp2 = client.get('/api/vehicles/summary', headers=auth_headers(user.id))
    assert resp2.status_code == 200
    assert resp2.get_json()['vehicle_count'] == 0


# --- Endpoint: per-vehicle stats + fuel stats (F28) --------------------------

def test_vehicle_stats_converts_mixed_fuel_currencies(app, client, user, auth_headers):
    """EUR 100 + GBP 50 fuel, display GBP -> fuel_costs = 100*0.86 + 50."""
    with app.app_context():
        u = db.session.get(User, user.id)
        u.currency = 'GBP'
        db.session.commit()
        v = _mk_vehicle(user.id)
        today = utc_today()
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=v.id,
                                 date=today - timedelta(days=3), amount=100,
                                 total_price=100, currency='EUR', fuel_type='petrol'))
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=v.id,
                                 date=today - timedelta(days=1), amount=50,
                                 total_price=50, currency='GBP', fuel_type='petrol'))
        db.session.commit()
        vid = v.id

    resp = client.get(f'/api/vehicles/{vid}/stats', headers=auth_headers(user.id))
    assert resp.status_code == 200
    data = resp.get_json()

    assert data['display_currency'] == 'GBP'
    assert data['converted'] is True
    assert data['fx_applied'] is True
    expected = round(100 * 0.86 + 50, 2)
    assert round(data['fuel_costs'], 2) == expected
    assert round(data['total_costs'], 2) == expected  # only fuel entries exist


def test_vehicle_stats_matches_summary_conversion_basis(app, client, user, auth_headers):
    """Acceptance: stats.total_costs ≈ summary.total_cost for one vehicle."""
    with app.app_context():
        u = db.session.get(User, user.id)
        u.currency = 'GBP'
        db.session.commit()
        v = _mk_vehicle(user.id)
        today = utc_today()
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=v.id,
                                 date=today - timedelta(days=5), amount=700,
                                 total_price=700, currency='RON', fuel_type='diesel'))
        db.session.add(ServiceEntry(user_id=user.id, vehicle_id=v.id,
                                    date=today - timedelta(days=2), amount=50,
                                    currency='GBP', title='Service'))
        db.session.commit()
        vid = v.id

    stats = client.get(f'/api/vehicles/{vid}/stats',
                       headers=auth_headers(user.id)).get_json()
    summary = client.get('/api/vehicles/summary',
                         headers=auth_headers(user.id)).get_json()

    # 700 RON -> EUR (/5.0) -> GBP (*0.86) = 120.40, + 50 GBP
    expected = round(700 / 5.0 * 0.86 + 50, 2)
    assert round(stats['total_costs'], 2) == expected
    assert round(summary['total_cost'], 2) == expected


def test_vehicle_stats_converts_insurance_premiums(app, client, user, auth_headers):
    from app.models import InsurancePolicy
    with app.app_context():
        u = db.session.get(User, user.id)
        u.currency = 'GBP'
        db.session.commit()
        v = _mk_vehicle(user.id)
        today = utc_today()
        db.session.add(InsurancePolicy(
            user_id=user.id, vehicle_id=v.id, provider='Acme', status='active',
            premium=108, currency='USD', payment_frequency='annual',
            start_date=today - timedelta(days=30),
            end_date=today + timedelta(days=335)))
        db.session.commit()
        vid = v.id

    data = client.get(f'/api/vehicles/{vid}/stats',
                      headers=auth_headers(user.id)).get_json()
    # 108 USD -> EUR (/1.08) -> GBP (*0.86) = 86.00 annualized
    assert round(data['insurance_annual_cost'], 2) == 86.00
    assert data['fx_applied'] is True


def test_fuel_stats_converts_cost_but_not_volume(app, client, user, auth_headers):
    with app.app_context():
        u = db.session.get(User, user.id)
        u.currency = 'GBP'
        db.session.commit()
        v = _mk_vehicle(user.id)
        today = utc_today()
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=v.id,
                                 date=today - timedelta(days=3), amount=100,
                                 total_price=100, liters=40,
                                 currency='EUR', fuel_type='petrol'))
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=v.id,
                                 date=today - timedelta(days=1), amount=50,
                                 total_price=50, liters=20,
                                 currency='GBP', fuel_type='petrol'))
        db.session.commit()
        vid = v.id

    resp = client.get(f'/api/fuel/stats?vehicle_id={vid}', headers=auth_headers(user.id))
    assert resp.status_code == 200
    data = resp.get_json()
    assert round(data['total_cost'], 2) == round(100 * 0.86 + 50, 2)
    assert data['total_liters'] == 60.0          # unit-based, no FX
    assert data['display_currency'] == 'GBP'
    assert data['converted'] is True
    assert data['fx_applied'] is True


def test_fuel_stats_leave_out_a_fill_up_with_no_currency(app, client, user, auth_headers):
    """A legacy restore stores no currency. Counted as euros, it was converted into the total."""
    with app.app_context():
        db.session.get(User, user.id).currency = 'GBP'
        vehicle = _mk_vehicle(user.id)
        fill_up = dict(user_id=user.id, vehicle_id=vehicle.id, date=utc_today(), fuel_type='petrol')
        db.session.add(FuelEntry(amount=50, total_price=50, liters=20, currency='GBP', **fill_up))
        # An explicit SQL NULL: a plain None would take the owner's currency from the column default.
        db.session.add(FuelEntry(amount=100, total_price=100, liters=40, currency=null(), **fill_up))
        db.session.commit()

    data = client.get('/api/fuel/stats', headers=auth_headers(user.id)).get_json()

    assert data['total_cost'] == 50
    assert data['total_liters'] == 60.0
    assert data['converted'] is False
    assert data['fx_applied'] is False


def test_fuel_stats_empty_keeps_stable_shape(client, user, auth_headers):
    resp = client.get('/api/fuel/stats?vehicle_id=999999', headers=auth_headers(user.id))
    assert resp.status_code == 200
    data = resp.get_json()
    assert data['total_cost'] == 0
    assert data['converted'] is True and data['fx_applied'] is False


# --- F48: per-entry currency picker ----------------------------------------

def test_fuel_create_defaults_to_user_currency(app, client, user, auth_headers):
    """A GBP user's fill-up sent WITHOUT a currency must store 'GBP', not 'EUR'.

    Previously the create hardcoded 'EUR', so a GBP fill was mislabelled and the
    FX pipeline "converted" it as if it were euros.
    """
    with app.app_context():
        u = db.session.get(User, user.id)
        u.currency = 'GBP'
        db.session.commit()
        v = _mk_vehicle(user.id)
        vid = v.id

    resp = client.post('/api/fuel', headers=auth_headers(user.id), json={
        'vehicle_id': vid, 'liters': 40, 'price_per_liter': 1.5,
        'fuel_type': 'petrol',
    })
    assert resp.status_code == 201, resp.get_data(as_text=True)
    assert resp.get_json()['entry']['currency'] == 'GBP'


def test_fuel_create_honours_explicit_currency_and_converts(app, client, user, auth_headers):
    """A RON fill by a GBP user stores 'RON' and /stats converts it via EUR."""
    with app.app_context():
        u = db.session.get(User, user.id)
        u.currency = 'GBP'
        db.session.commit()
        v = _mk_vehicle(user.id)
        vid = v.id

    resp = client.post('/api/fuel', headers=auth_headers(user.id), json={
        'vehicle_id': vid, 'liters': 50, 'total_cost': 350,
        'currency': 'RON', 'fuel_type': 'diesel',
    })
    assert resp.status_code == 201, resp.get_data(as_text=True)
    assert resp.get_json()['entry']['currency'] == 'RON'

    stats = client.get(f'/api/vehicles/{vid}/stats',
                       headers=auth_headers(user.id)).get_json()
    # 350 RON -> EUR (/5.0) -> GBP (*0.86)
    assert round(stats['fuel_costs'], 2) == round(350 / 5.0 * 0.86, 2)
    assert stats['display_currency'] == 'GBP'
    assert stats['fx_applied'] is True


def test_fuel_edit_updates_currency(app, client, user, auth_headers):
    """Editing an entry's currency round-trips through the PUT handler."""
    with app.app_context():
        u = db.session.get(User, user.id)
        u.currency = 'GBP'
        db.session.commit()
        v = _mk_vehicle(user.id)
        vid = v.id

    created = client.post('/api/fuel', headers=auth_headers(user.id), json={
        'vehicle_id': vid, 'liters': 30, 'total_cost': 45, 'fuel_type': 'petrol',
    }).get_json()['entry']
    assert created['currency'] == 'GBP'

    resp = client.put(f"/api/fuel/{created['id']}", headers=auth_headers(user.id),
                      json={'currency': 'USD'})
    assert resp.status_code == 200
    assert resp.get_json()['entry']['currency'] == 'USD'


def test_service_create_defaults_to_user_currency(app, client, user, auth_headers):
    """Non-fuel entries (previously silent Entry default 'EUR') also default to
    the user's currency now."""
    with app.app_context():
        u = db.session.get(User, user.id)
        u.currency = 'RON'
        db.session.commit()
        v = _mk_vehicle(user.id)
        vid = v.id

    resp = client.post('/api/services', headers=auth_headers(user.id), json={
        'vehicle_id': vid, 'service_types': ['oil_change'], 'total_cost': 200,
        'date': utc_today().isoformat(),
    })
    assert resp.status_code == 201, resp.get_data(as_text=True)
    assert resp.get_json()['entry']['currency'] == 'RON'


@pytest.mark.parametrize('rate', [None, True, 0, -1, float('nan'), float('inf'), 1e-99, 1e99, 'bad'])
def test_invalid_foreign_rates_never_enter_subtotal(rate):
    excluded = {}
    total, converted, fx = currency_svc.sum_to_display(
        [('GBP', 10), ('JPY', 4000), ('jpy', 1000), (None, 5), ('USD', 0)],
        'gbp', {'GBP': .86, 'JPY': rate}, unconverted=excluded)
    assert (total, converted, fx) == (10, False, True)
    assert excluded == {'JPY': 5000, 'UNKNOWN': 5}


def test_fuel_totals_round_each_foreign_fill_like_ledger(app, client, user, auth_headers):
    user.currency = 'GBP'
    car = _mk_vehicle(user.id)
    for _ in range(2):
        db.session.add(FuelEntry(vehicle_id=car.id, user_id=user.id, date=utc_today(),
                                 currency='EUR', amount=10.03, total_price=None))
    db.session.commit()
    headers = auth_headers(user.id)
    stats = client.get('/api/fuel/stats', headers=headers).json
    ledger = client.get('/api/vehicles/summary', headers=headers).json
    # Two lots of 8.6258 must become two lots of 8.63.
    assert stats['total_cost'] == ledger['totals']['fuel'] == 17.26
