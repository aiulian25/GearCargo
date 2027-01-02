"""Tests for F6 — honoring InsurancePolicy.auto_renew."""

from datetime import timedelta

from app import db
from app.models import User, Vehicle, InsurancePolicy
from app.services import process_auto_renew_insurance
from app.utils.timeutils import utc_today


def _mk_user(email, username):
    u = User(email=email, username=username, is_active=True)
    u.set_password('Str0ng!Passw0rd')
    db.session.add(u)
    db.session.commit()
    return u


def _mk_vehicle(user_id, name='Focus'):
    v = Vehicle(user_id=user_id, name=name, make='Ford', model='Focus')
    db.session.add(v)
    db.session.commit()
    db.session.refresh(v)
    return v


def _mk_policy(user_id, vehicle_id, start, end, auto_renew=True, status='active',
               premium=500, **kw):
    p = InsurancePolicy(user_id=user_id, vehicle_id=vehicle_id, provider='Aviva',
                        policy_number='POL-1', premium=premium, start_date=start,
                        end_date=end, auto_renew=auto_renew, status=status, **kw)
    db.session.add(p)
    db.session.commit()
    db.session.refresh(p)
    return p


def test_expired_auto_renew_creates_one_successor(app):
    with app.app_context():
        u = _mk_user('r1@example.com', 'ren1')
        v = _mk_vehicle(u.id)
        start = utc_today() - timedelta(days=400)
        end = utc_today() - timedelta(days=35)   # 365-day term, expired
        old = _mk_policy(u.id, v.id, start, end, premium=500)
        old_id = old.id

    process_auto_renew_insurance(app)

    with app.app_context():
        old = db.session.get(InsurancePolicy, old_id)
        assert old.status == 'expired'
        successors = InsurancePolicy.query.filter_by(renewed_from_id=old_id).all()
        assert len(successors) == 1
        s = successors[0]
        assert s.status == 'active' and s.auto_renew is True
        assert s.start_date == old.end_date + timedelta(days=1)
        assert (s.end_date - s.start_date).days == (old.end_date - old.start_date).days
        assert float(s.premium) == 500.0 and s.provider == 'Aviva'


def test_idempotent_no_duplicate_on_second_run(app):
    with app.app_context():
        u = _mk_user('r2@example.com', 'ren2')
        v = _mk_vehicle(u.id)
        old = _mk_policy(u.id, v.id, utc_today() - timedelta(days=400),
                         utc_today() - timedelta(days=35))
        old_id = old.id

    process_auto_renew_insurance(app)
    process_auto_renew_insurance(app)

    with app.app_context():
        assert InsurancePolicy.query.filter_by(renewed_from_id=old_id).count() == 1


def test_non_auto_renew_not_renewed(app):
    with app.app_context():
        u = _mk_user('r3@example.com', 'ren3')
        v = _mk_vehicle(u.id)
        old = _mk_policy(u.id, v.id, utc_today() - timedelta(days=400),
                         utc_today() - timedelta(days=10), auto_renew=False)
        old_id = old.id

    process_auto_renew_insurance(app)

    with app.app_context():
        assert InsurancePolicy.query.filter_by(renewed_from_id=old_id).count() == 0
        # Untouched: still active (we only expire auto_renew ones we process).
        assert db.session.get(InsurancePolicy, old_id).status == 'active'


def test_not_yet_expired_not_renewed(app):
    with app.app_context():
        u = _mk_user('r4@example.com', 'ren4')
        v = _mk_vehicle(u.id)
        old = _mk_policy(u.id, v.id, utc_today() - timedelta(days=30),
                         utc_today() + timedelta(days=335))  # still active
        old_id = old.id

    process_auto_renew_insurance(app)

    with app.app_context():
        assert InsurancePolicy.query.filter_by(renewed_from_id=old_id).count() == 0
        assert db.session.get(InsurancePolicy, old_id).status == 'active'


def test_editing_renewed_policy_clears_confirm_flag(app, client, user, auth_headers):
    """PUT on an auto-renewed policy clears renewed_from_id (user confirmed)."""
    with app.app_context():
        v = _mk_vehicle(user.id)
        old = _mk_policy(user.id, v.id, utc_today() - timedelta(days=400),
                         utc_today() - timedelta(days=35))
        old_id = old.id

    process_auto_renew_insurance(app)
    with app.app_context():
        successor = InsurancePolicy.query.filter_by(renewed_from_id=old_id).first()
        sid = successor.id
        assert successor.renewed_from_id == old_id

    resp = client.put(f'/api/insurance/{sid}', json={'premium': 550},
                      headers=auth_headers(user.id))
    assert resp.status_code == 200
    assert resp.get_json()['policy']['renewed_from_id'] is None


# FIX-051: a policy cannot be deleted while its automatic renewal still awaits confirmation.
import pytest


@pytest.fixture
def context(app):
    with app.app_context():
        yield


def _renewed_policy(app, monkeypatch):
    import app.routes.push as push_mod
    monkeypatch.setattr(push_mod, 'send_push_to_user', lambda *args, **kwargs: 1)
    owner = _mk_user('r9@example.com', 'ren9')
    vehicle = _mk_vehicle(owner.id)
    old = _mk_policy(owner.id, vehicle.id, utc_today() - timedelta(days=400), utc_today() - timedelta(days=35))
    ids = owner.id, old.id
    process_auto_renew_insurance(app)
    db.session.remove()
    return (*ids, InsurancePolicy.query.filter_by(renewed_from_id=ids[1]).one().id)


def _delete(client, auth_headers, owner_id, policy_id, query=''):
    revision = db.session.get(InsurancePolicy, policy_id).revision
    db.session.remove()
    from tests.test_mutation_retries import operation
    return client.delete(f'/api/insurance/{policy_id}{query}', headers=operation(auth_headers(owner_id), revision))


def test_deleting_a_policy_before_its_renewal_is_confirmed_is_refused_and_changes_nothing(app, context, client, auth_headers, monkeypatch):
    owner_id, old_id, renewal_id = _renewed_policy(app, monkeypatch)

    for query in ('', '?documents=delete'):
        refused = _delete(client, auth_headers, owner_id, old_id, query)
        assert refused.status_code == 409, refused.get_json()
        assert (refused.get_json()['code'], refused.get_json()['renewal_id']) == ('RENEWAL_UNCONFIRMED', renewal_id)
        assert refused.get_json()['message_key'] == 'insurance.confirmRenewalBeforeDelete'

    db.session.remove()
    assert db.session.get(InsurancePolicy, old_id) is not None
    assert db.session.get(InsurancePolicy, renewal_id).renewed_from_id == old_id


def test_once_the_renewal_is_confirmed_the_old_policy_can_be_deleted(app, context, client, auth_headers, monkeypatch):
    owner_id, old_id, renewal_id = _renewed_policy(app, monkeypatch)
    revision = db.session.get(InsurancePolicy, renewal_id).revision
    db.session.remove()
    from tests.test_mutation_retries import operation
    confirmed = client.put(f'/api/insurance/{renewal_id}', json={'premium': 550},
                           headers=operation(auth_headers(owner_id), revision))
    assert confirmed.status_code == 200, confirmed.get_json()

    deleted = _delete(client, auth_headers, owner_id, old_id)

    assert deleted.status_code == 200, deleted.get_json()
    db.session.remove()
    assert db.session.get(InsurancePolicy, old_id) is None and db.session.get(InsurancePolicy, renewal_id) is not None
