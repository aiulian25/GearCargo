"""An old confirmation must not bridge a removed charging session."""
import pytest

from app import db
from tests.test_charging import create, edit, garage
from tests.test_mutation_retries import operation


def session(client, garage, day, **values):
    return create(client, garage, date=f'2025-04-{day:02d}', measurement_point='charger',
                  **({'history_complete': True} | values))


def read(client, garage, entry):
    auth, _, url = garage
    return client.get(f"{url}/{entry['id']}", headers=auth).json


def test_deleting_top_up_breaks_interval_atomically_and_can_be_reconfirmed(client, garage, monkeypatch):
    auth, _, url = garage
    report = url.removesuffix('charging') + 'expense-records?year=2025&category=charging'

    def rate():
        meter, = client.get(report, headers=auth).json['charging_comparison']['meters']
        return meter['kwh_per_100_km']

    opening = session(client, garage, 1, odometer=1000, electric_odometer=0, end_charge_percent=80)
    closing = session(client, garage, 3, odometer=1200, electric_odometer=200, end_charge_percent=80)
    top_up = session(client, garage, 2, energy_kwh=10)
    later = session(client, garage, 4)
    assert rate() == '15.00' and read(client, garage, closing) == closing
    headers = operation(auth, top_up['revision'])
    item = f"{url}/{top_up['id']}"

    def fail():
        raise RuntimeError('Injected delete failure')

    with monkeypatch.context() as fault:
        fault.setattr(db.session, 'commit', fail)
        with pytest.raises(RuntimeError, match='Injected delete failure'):
            client.delete(item, headers=headers)
    assert rate() == '15.00' and read(client, garage, closing) == closing
    assert client.delete(item, headers=headers).status_code == 200
    changed = read(client, garage, closing)
    assert changed['history_complete'] is None and changed['revision'] == closing['revision'] + 1
    assert read(client, garage, opening) == opening and read(client, garage, later) == later
    assert rate() is None
    stale = client.put(f"{url}/{closing['id']}", headers=operation(auth, closing['revision']),
                       json={'history_complete': True})
    assert stale.status_code == 409 and stale.json['current'] == changed
    restored = edit(client, garage, changed, history_complete=True)
    assert client.delete(item, headers=headers).headers['Idempotent-Replay'] == 'true'
    assert read(client, garage, closing) == restored and rate() == '10.00'


def test_date_correction_keeps_same_neighbours_but_move_invalidates_old_interval(client, garage):
    first = session(client, garage, 1)
    middle = session(client, garage, 2)
    last = session(client, garage, 4)
    changed = edit(client, garage, middle, date='2025-04-03')
    assert changed['history_complete'] is True and read(client, garage, last) == last
    moved = edit(client, garage, changed, date='2025-04-05')
    assert moved['history_complete'] is None
    assert read(client, garage, last)['history_complete'] is None
    assert read(client, garage, first) == first


def test_same_day_confirmation_survives_order_correction_but_not_reordering(client, garage):
    last = session(client, garage, 1, session_order=3)
    first = session(client, garage, 1, session_order=1)
    middle = session(client, garage, 1)
    after = session(client, garage, 2)
    ordered = edit(client, garage, middle, session_order=2)
    assert ordered['history_complete'] is True and read(client, garage, last) == last
    moved = edit(client, garage, ordered, session_order=4, history_complete=True)
    assert moved['history_complete'] is True
    assert read(client, garage, last)['history_complete'] is None
    assert read(client, garage, first) == first and read(client, garage, after) == after


def test_deletion_with_unknown_order_invalidates_all_possible_successors_only(client, garage):
    auth, _, url = garage
    removed = session(client, garage, 1)
    peer = session(client, garage, 1, session_order=2)
    gap = session(client, garage, 1, session_order=1, history_complete=False)
    later = session(client, garage, 2, session_order=2)
    first = session(client, garage, 2, session_order=1)
    response = client.delete(f"{url}/{removed['id']}", headers=operation(auth, removed['revision']))
    assert response.status_code == 200
    for affected in (peer, first):
        assert read(client, garage, affected)['history_complete'] is None
    for untouched in (gap, later):
        assert read(client, garage, untouched) == untouched


# FIX-192: a session cleared from its place and put somewhere else does not keep the old confirmations.
def test_clearing_an_order_and_setting_another_asks_for_confirmation_again(client, garage):
    opening = session(client, garage, 1, session_order=1)
    middle = session(client, garage, 1, session_order=2)
    closing = session(client, garage, 1, session_order=3)
    another_day = session(client, garage, 9)

    cleared = edit(client, garage, middle, session_order=None)

    after_clearing = read(client, garage, closing)
    assert cleared['history_complete'] is None
    assert after_clearing['history_complete'] is None and after_clearing['revision'] == closing['revision'] + 1
    assert read(client, garage, opening) == opening and read(client, garage, another_day) == another_day

    moved = edit(client, garage, cleared, session_order=4)

    assert moved['history_complete'] is None
    assert read(client, garage, closing) == after_clearing and read(client, garage, opening) == opening


def test_moving_directly_and_moving_in_two_steps_leave_the_same_confirmations(client, garage):
    def confirmations(two_steps, day):
        opening = session(client, garage, day, session_order=1)
        middle = session(client, garage, day, session_order=2)
        closing = session(client, garage, day, session_order=3)
        if two_steps:
            middle = edit(client, garage, middle, session_order=None)
        moved = edit(client, garage, middle, session_order=4)
        return [read(client, garage, entry)['history_complete'] for entry in (opening, moved, closing)]

    assert confirmations(two_steps=True, day=11) == confirmations(two_steps=False, day=12) == [True, None, None]


def test_giving_an_order_for_the_first_time_still_keeps_confirmations(client, garage):
    opening = session(client, garage, 1, session_order=1)
    unplaced = session(client, garage, 1)
    closing = session(client, garage, 1, session_order=3)

    placed = edit(client, garage, unplaced, session_order=2)

    assert placed['history_complete'] is True and read(client, garage, closing) == closing
    assert read(client, garage, opening) == opening
