"""Tests for F30 — health scores persist on the Vehicle row after a Health view."""

from datetime import timedelta

from sqlalchemy import update

from app import db
from app.models import Vehicle, ServiceEntry, FuelEntry
from app.utils.timeutils import utc_today

TODAY = utc_today()


def _mk_vehicle_with_history(app, user):
    with app.app_context():
        v = Vehicle(user_id=user.id, name='Superb', make='Skoda', model='Superb',
                    year=2020, current_mileage=60000)
        db.session.add(v)
        db.session.commit()
        db.session.add(ServiceEntry(user_id=user.id, vehicle_id=v.id, amount=120,
                                    date=TODAY - timedelta(days=90),
                                    service_type='oil_change', odometer=58000))
        db.session.add(FuelEntry(user_id=user.id, vehicle_id=v.id, amount=80,
                                 total_price=80, liters=45, odometer=59000,
                                 date=TODAY - timedelta(days=30), fuel_type='diesel'))
        db.session.commit()
        return v.id


def test_health_view_persists_scores(app, client, user, auth_headers):
    vid = _mk_vehicle_with_history(app, user)

    # Before any Health view the cache is empty.
    before = client.get(f'/api/vehicles/{vid}', headers=auth_headers(user.id)).get_json()
    assert before['health_score'] is None
    assert before['stats']['maintenance_score'] is None

    health = client.get(f'/api/vehicles/{vid}/health', headers=auth_headers(user.id))
    assert health.status_code == 200
    payload = health.get_json()
    assert isinstance(payload['overall_score'], int)

    after = client.get(f'/api/vehicles/{vid}', headers=auth_headers(user.id)).get_json()
    assert after['health_score'] == payload['overall_score']
    assert after['health_computed_at'] is not None
    assert isinstance(after['stats']['maintenance_score'], int)

    with app.app_context():
        v = db.session.get(Vehicle, vid)
        assert v.health_score == payload['overall_score']
        assert v.health_computed_at is not None


def test_health_read_survives_persist_failure(app, client, user, auth_headers, monkeypatch):
    vid = _mk_vehicle_with_history(app, user)

    # Detect the attempted write in this transaction regardless of whether
    # it went through the ORM or a conditional UPDATE. Leave sign-in alone.
    real_commit = db.session.commit
    cache_write = False

    def _boom():
        nonlocal cache_write
        db.session.flush()
        if db.session.scalar(db.select(Vehicle.health_computed_at).where(Vehicle.id == vid)) is not None:
            cache_write = True
            raise RuntimeError('simulated commit failure')
        return real_commit()

    headers = auth_headers(user.id)
    with monkeypatch.context() as patch:
        patch.setattr(db.session, 'commit', _boom)
        resp = client.get(f'/api/vehicles/{vid}/health', headers=headers)
    assert cache_write
    assert resp.status_code == 200          # read unaffected by the write failure
    assert isinstance(resp.get_json()['overall_score'], int)

    with app.app_context():
        assert db.session.get(Vehicle, vid).health_score is None  # nothing stored


def test_stale_health_calculation_cannot_repopulate_cache_after_template_save(
        app, client, user, auth_headers, monkeypatch):
    import app.routes.vehicles as routes

    vid = _mk_vehicle_with_history(app, user)
    intervals = routes._effective_intervals

    def change_schedule_while_reading(vehicle):
        original = intervals(vehicle)
        with db.engine.begin() as connection:
            connection.execute(update(Vehicle.__table__).where(Vehicle.id == vid).values(
                maintenance_intervals={'oil_change': 'disabled'}, revision=Vehicle.revision + 1,
                health_score=None, health_computed_at=None,
            ))
        return original

    headers = auth_headers(user.id)
    with monkeypatch.context() as patch:
        patch.setattr(routes, '_effective_intervals', change_schedule_while_reading)
        result = client.get(f'/api/vehicles/{vid}/health', headers=headers)
    assert result.status_code == 200
    with app.app_context():
        current = db.session.get(Vehicle, vid)
        assert current.maintenance_intervals == {'oil_change': 'disabled'}
        assert current.health_score is None and current.health_computed_at is None
    updated = client.get(f'/api/vehicles/{vid}/health', headers=headers).json
    assert 'oil_change' not in updated['components']
