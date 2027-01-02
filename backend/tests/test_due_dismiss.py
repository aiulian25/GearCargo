"""Tests for F40 — dismissing items from the "Coming up" feed."""

from datetime import timedelta

from app import db
from app.models import User, Vehicle, Reminder, TaxEntry, DueDismissal
from app.utils.timeutils import utc_today

TODAY = utc_today()


def _mk_vehicle(user_id, name='Golf'):
    v = Vehicle(user_id=user_id, name=name, make='VW', model='Golf')
    db.session.add(v)
    db.session.commit()
    db.session.refresh(v)
    return v


def _mk_due_tax(user_id, vehicle_id, next_due):
    tx = TaxEntry(
        user_id=user_id, vehicle_id=vehicle_id, date=TODAY, amount=15,
        tax_type='road_tax', title='Road Tax', status='paid',
        recurring=True, recurrence_type='monthly', next_due_date=next_due,
    )
    db.session.add(tx)
    db.session.commit()
    db.session.refresh(tx)
    return tx


def _due_items(client, user, auth_headers):
    return client.get('/api/due', headers=auth_headers(user.id)).get_json()['items']


def test_requires_auth(client):
    assert client.post('/api/due/dismiss', json={'kind': 'tax', 'ref_id': 1}).status_code == 401


def test_dismiss_hides_item_and_undismiss_restores(app, client, user, auth_headers):
    with app.app_context():
        v = _mk_vehicle(user.id)
        tx = _mk_due_tax(user.id, v.id, next_due=TODAY + timedelta(days=5))
        tx_id = tx.id

    assert any(it['kind'] == 'tax' for it in _due_items(client, user, auth_headers))

    resp = client.post('/api/due/dismiss', json={'kind': 'tax', 'ref_id': tx_id},
                       headers=auth_headers(user.id))
    assert resp.status_code == 200
    assert not any(it['kind'] == 'tax' for it in _due_items(client, user, auth_headers))

    resp = client.post('/api/due/undismiss', json={'kind': 'tax', 'ref_id': tx_id},
                       headers=auth_headers(user.id))
    assert resp.status_code == 200
    assert any(it['kind'] == 'tax' for it in _due_items(client, user, auth_headers))


def test_dismissal_is_occurrence_scoped(app, client, user, auth_headers):
    """A NEW occurrence (advanced due date) resurfaces after a dismissal."""
    with app.app_context():
        v = _mk_vehicle(user.id)
        tx = _mk_due_tax(user.id, v.id, next_due=TODAY + timedelta(days=5))
        tx_id = tx.id

    client.post('/api/due/dismiss', json={'kind': 'tax', 'ref_id': tx_id},
                headers=auth_headers(user.id))
    assert not any(it['kind'] == 'tax' for it in _due_items(client, user, auth_headers))

    # The recurring series advances to its next occurrence…
    with app.app_context():
        tx = db.session.get(TaxEntry, tx_id)
        tx.next_due_date = TODAY + timedelta(days=12)
        db.session.commit()

    # …and reappears despite the earlier dismissal.
    assert any(it['kind'] == 'tax' for it in _due_items(client, user, auth_headers))


def test_dismiss_reminder_uses_native_flag(app, client, user, auth_headers):
    with app.app_context():
        v = _mk_vehicle(user.id)
        r = Reminder(user_id=user.id, vehicle_id=v.id, title='MOT',
                     due_date=TODAY + timedelta(days=3), reminder_type='inspection')
        db.session.add(r)
        db.session.commit()
        r_id = r.id

    resp = client.post('/api/due/dismiss', json={'kind': 'reminder', 'ref_id': r_id},
                       headers=auth_headers(user.id))
    assert resp.status_code == 200

    with app.app_context():
        assert db.session.get(Reminder, r_id).dismissed is True
        # No dismissal row — reminders use their own flag.
        assert DueDismissal.query.filter_by(kind='reminder', ref_id=r_id).count() == 0
    assert _due_items(client, user, auth_headers) == []

    # Undo flips the flag back.
    client.post('/api/due/undismiss', json={'kind': 'reminder', 'ref_id': r_id},
                headers=auth_headers(user.id))
    with app.app_context():
        assert db.session.get(Reminder, r_id).dismissed is False


def test_ownership_enforced(app, client, user, auth_headers):
    with app.app_context():
        other = User(email='other2@example.com', username='other2', is_active=True)
        other.set_password('Str0ng!Passw0rd')
        db.session.add(other)
        db.session.commit()
        ov = _mk_vehicle(other.id, 'Theirs')
        tx = _mk_due_tax(other.id, ov.id, next_due=TODAY + timedelta(days=5))
        tx_id = tx.id

    resp = client.post('/api/due/dismiss', json={'kind': 'tax', 'ref_id': tx_id},
                       headers=auth_headers(user.id))
    assert resp.status_code == 404
    with app.app_context():
        assert DueDismissal.query.count() == 0  # nothing stored


def test_invalid_kind_rejected(client, user, auth_headers):
    resp = client.post('/api/due/dismiss', json={'kind': 'user', 'ref_id': 1},
                       headers=auth_headers(user.id))
    assert resp.status_code == 400
    resp = client.post('/api/due/dismiss', json={'kind': 'tax', 'ref_id': 'abc'},
                       headers=auth_headers(user.id))
    assert resp.status_code == 400


def test_dismiss_is_idempotent(app, client, user, auth_headers):
    with app.app_context():
        v = _mk_vehicle(user.id)
        tx = _mk_due_tax(user.id, v.id, next_due=TODAY + timedelta(days=5))
        tx_id = tx.id

    for _ in range(2):
        assert client.post('/api/due/dismiss', json={'kind': 'tax', 'ref_id': tx_id},
                           headers=auth_headers(user.id)).status_code == 200
    with app.app_context():
        assert DueDismissal.query.filter_by(kind='tax', ref_id=tx_id).count() == 1


# FIX-175: a dismissal and its Undo apply to the occurrence that was on screen.
import pytest


@pytest.fixture
def tax(app, client, user, auth_headers):
    """A tax due in two days, with helpers to move it, act on it and read what is stored."""
    with app.app_context():
        tax_id = _mk_due_tax(user.id, _mk_vehicle(user.id).id, next_due=TODAY + timedelta(days=2)).id
    headers = auth_headers(user.id)

    def day(offset):
        return (TODAY + timedelta(days=offset)).isoformat()

    def move_to(offset):
        with app.app_context():
            db.session.get(TaxEntry, tax_id).next_due_date = TODAY + timedelta(days=offset)
            db.session.commit()

    def act(action, **occurrence):
        return client.post(f'/api/due/{action}', headers=headers, json={'kind': 'tax', 'ref_id': tax_id, **occurrence})

    def stored_offsets():
        with app.app_context():
            return sorted((row.due_date - TODAY).days for row in DueDismissal.query.filter_by(ref_id=tax_id))

    def is_listed():
        return any(item['kind'] == 'tax' for item in client.get('/api/due?days=60', headers=headers).get_json()['items'])

    return day, move_to, act, stored_offsets, is_listed


def test_a_dismissal_of_a_date_the_item_no_longer_has_is_refused(tax):
    day, move_to, act, stored_offsets, is_listed = tax
    move_to(5)

    stale = act('dismiss', due_date=day(2))

    assert (stale.status_code, stale.get_json()['code'], stale.get_json()['due_date']) == (409, 'DUE_ITEM_CHANGED', day(5))
    assert stored_offsets() == [] and is_listed()

    current = act('dismiss', due_date=day(5))
    assert (current.status_code, current.get_json()['due_date']) == (200, day(5))
    assert stored_offsets() == [5] and not is_listed()


def test_undo_restores_the_occurrence_it_names_and_leaves_an_earlier_dismissal(tax):
    day, move_to, act, stored_offsets, is_listed = tax
    move_to(5)
    act('dismiss', due_date=day(5))
    move_to(9)
    act('dismiss', due_date=day(9))
    assert stored_offsets() == [5, 9]

    assert act('undismiss', due_date=day(9)).status_code == 200

    assert stored_offsets() == [5] and is_listed()
    move_to(5)
    assert not is_listed()


def test_a_repeated_dismissal_stores_one_row(tax):
    day, _, act, stored_offsets, _ = tax

    assert [act('dismiss', due_date=day(2)).status_code for _ in range(3)] == [200, 200, 200]

    assert stored_offsets() == [2]


def test_a_client_that_names_no_occurrence_still_works_as_before(tax):
    day, move_to, act, stored_offsets, is_listed = tax
    move_to(5)
    assert act('dismiss').status_code == 200
    move_to(9)
    assert act('dismiss').status_code == 200
    assert stored_offsets() == [5, 9]

    assert act('undismiss').status_code == 200

    assert stored_offsets() == [] and is_listed()


def test_a_date_that_is_not_a_date_is_refused(tax):
    _, _, act, stored_offsets, _ = tax

    assert act('dismiss', due_date='soon').status_code == 400
    assert stored_offsets() == []


def test_a_reminder_is_held_to_its_shown_date_too(app, client, user, auth_headers):
    with app.app_context():
        reminder = Reminder(user_id=user.id, vehicle_id=_mk_vehicle(user.id).id, title='MOT', due_date=TODAY + timedelta(days=3))
        db.session.add(reminder)
        db.session.commit()
        reminder_id = reminder.id
    headers = auth_headers(user.id)
    body = {'kind': 'reminder', 'ref_id': reminder_id}

    stale = client.post('/api/due/dismiss', headers=headers, json={**body, 'due_date': (TODAY + timedelta(days=1)).isoformat()})
    shown = client.post('/api/due/dismiss', headers=headers, json={**body, 'due_date': (TODAY + timedelta(days=3)).isoformat()})

    assert (stale.status_code, shown.status_code) == (409, 200)
    with app.app_context():
        assert db.session.get(Reminder, reminder_id).dismissed is True
