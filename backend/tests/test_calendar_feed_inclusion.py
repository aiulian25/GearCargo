"""FIX-016: the owner chooses which reminders the calendar subscription contains.

A reminder is in the feed when it is chosen (calendar_sync), has a date, is not
completed and its vehicle is not archived. The choice is made on the reminder,
or for all pending ones at once, and follows a repeating reminder.
"""
import re

import pytest

from app import db
from app.models import Reminder, Vehicle
from tests.test_attachment_parent_consistency import car
from tests.test_mutation_retries import operation

FEED_TOKEN_URL = '/api/calendar/feed-token'
STATUS_URL = '/api/calendar/sync-status'
INCLUDE_ALL_URL = '/api/calendar/sync-all'


def create(client, auth, vehicle, title, due='2030-03-01', **fields):
    response = client.post('/api/reminders', headers=operation(auth),
                           json={'title': title, 'vehicle_id': vehicle.id, 'due_date': due, **fields})
    assert response.status_code == 201, response.json
    return response.json['reminder']


def edit(client, auth, reminder, **fields):
    response = client.put(f'/api/reminders/{reminder["id"]}', headers=operation(auth, reminder['revision']), json=fields)
    assert response.status_code == 200, response.json
    return response.json['reminder']


def subscribe(client, auth):
    return client.post(FEED_TOKEN_URL, headers=auth).json['token']


def events(client, token):
    """{reminder id: date} parsed from the subscription a calendar app would fetch."""
    response = client.get(f'/api/calendar/feed/{token}')
    assert response.status_code == 200 and response.mimetype == 'text/calendar'
    text = response.data.decode().replace('\r\n ', '')
    found = {}
    for block in text.split('BEGIN:VEVENT')[1:]:
        uid = int(re.search(r'UID:reminder-(\d+)@gearcargo', block).group(1))
        found[uid] = re.search(r'DTSTART;VALUE=DATE:(\d{8})', block).group(1)
    return found


def status(client, auth):
    answer = client.get(STATUS_URL, headers=auth).json
    return answer['in_subscription'], answer['can_be_added']


def test_a_reminder_enters_and_leaves_the_subscription_by_its_own_choice(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    token = subscribe(client, auth)

    plain = create(client, auth, vehicle, 'Not chosen')
    assert plain['calendar_sync'] is False and events(client, token) == {}

    # The app's forms send calendar_sync; sync_to_calendar is the older name of the same choice.
    chosen = create(client, auth, vehicle, 'Chosen on create', due='2030-04-02', calendar_sync=True)
    assert chosen['calendar_sync'] is True
    assert events(client, token) == {chosen['id']: '20300402'}

    plain = edit(client, auth, plain, calendar_sync=True)
    assert events(client, token) == {chosen['id']: '20300402', plain['id']: '20300301'}

    edit(client, auth, chosen, calendar_sync=False)
    assert events(client, token) == {plain['id']: '20300301'}
    # A later, ordinary reminder does not slip in.
    create(client, auth, vehicle, 'Added afterwards')
    assert events(client, token) == {plain['id']: '20300301'}


def test_the_status_counts_what_is_in_the_feed_and_what_can_be_added(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle, parked = car(user), car(user)
    token = subscribe(client, auth)
    inside = create(client, auth, vehicle, 'Inside', sync_to_calendar=True)
    waiting = [create(client, auth, vehicle, f'Waiting {index}') for index in range(3)]
    done = create(client, auth, vehicle, 'Done', sync_to_calendar=True)
    client.post(f'/api/reminders/{done["id"]}/complete', headers=operation(auth, done['revision']), json={})
    archived = create(client, auth, parked, 'Archived car', sync_to_calendar=True)
    db.session.get(Vehicle, parked.id).archived = True
    db.session.commit()

    assert status(client, auth) == (1, 3)
    assert set(events(client, token)) == {inside['id']}

    added = client.post(INCLUDE_ALL_URL, headers=auth)
    assert added.status_code == 200 and added.json['updated'] == 3
    assert status(client, auth) == (4, 0)
    assert set(events(client, token)) == {inside['id'], *(row['id'] for row in waiting)}
    assert archived['id'] not in events(client, token) and done['id'] not in events(client, token)

    # Nothing left to add: a second press changes no reminder.
    revisions = {row.id: row.revision for row in Reminder.query}
    assert client.post(INCLUDE_ALL_URL, headers=auth).json['updated'] == 0
    db.session.expire_all()
    assert {row.id: row.revision for row in Reminder.query} == revisions


@pytest.mark.parametrize('chosen', [True, False])
def test_the_next_occurrence_of_a_repeating_reminder_keeps_the_choice(client, user, auth_headers, chosen):
    auth = auth_headers(user.id)
    token = subscribe(client, auth)
    first = create(client, auth, car(user), 'Monthly check', due='2030-01-31', repeat_interval='1_month',
                   sync_to_calendar=chosen)
    done = client.post(f'/api/reminders/{first["id"]}/complete', headers=operation(auth, first['revision']), json={})
    assert done.status_code == 200, done.json
    db.session.expire_all()
    following = Reminder.query.filter_by(completed=False).one()
    assert following.calendar_sync is chosen
    assert events(client, token) == ({following.id: '20300228'} if chosen else {})


def test_revoking_the_link_stops_it_and_keeps_the_choices(client, user, auth_headers):
    auth = auth_headers(user.id)
    token = subscribe(client, auth)
    chosen = create(client, auth, car(user), 'Chosen', sync_to_calendar=True)
    assert set(events(client, token)) == {chosen['id']}

    assert client.delete(FEED_TOKEN_URL, headers=auth).status_code == 200
    assert client.get(f'/api/calendar/feed/{token}').status_code == 401
    assert set(events(client, subscribe(client, auth))) == {chosen['id']}


# FIX-258: a workshop visit's own preparation reminder is never a calendar entry of its own.
def preparation_of_a_visit(user, vehicle, *, chosen):
    """The internal reminder a visit keeps for its preparation time, as an earlier bulk inclusion left it."""
    from datetime import date
    internal = Reminder(user_id=user.id, vehicle_id=vehicle.id, title='Prepare for the workshop', due_date=date(2030, 3, 1),
                        reminder_type='workshop_preparation', calendar_sync=chosen, dismissed=False)
    db.session.add(internal)
    db.session.commit()
    return internal.id


def manual_export(client, auth):
    response = client.get('/api/calendar/export', headers=auth)
    assert response.status_code == 200, response.data[:200]
    return {int(uid) for uid in re.findall(r'UID:reminder-(\d+)@gearcargo', response.data.decode())}


def test_a_visits_preparation_is_in_no_count_feed_bulk_inclusion_or_export(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    token = subscribe(client, auth)
    own = create(client, auth, vehicle, 'My own reminder', calendar_sync=True)
    addable = create(client, auth, vehicle, 'Not chosen yet')
    chosen_earlier = preparation_of_a_visit(user, vehicle, chosen=True)
    never_chosen = preparation_of_a_visit(user, vehicle, chosen=False)

    assert status(client, auth) == (1, 1)
    assert set(events(client, token)) == {own['id']}
    assert manual_export(client, auth) == {own['id'], addable['id']}

    included = client.post(INCLUDE_ALL_URL, headers=auth)
    assert included.status_code == 200, included.json

    db.session.remove()
    assert set(events(client, token)) == {own['id'], addable['id']}
    assert status(client, auth) == (2, 0)
    assert db.session.get(Reminder, never_chosen).calendar_sync is False
    assert db.session.get(Reminder, chosen_earlier).calendar_sync is True  # filtered on read, not rewritten
