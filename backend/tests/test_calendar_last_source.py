"""FIX-017: the last calendar destination can be removed, and removing is not pausing."""
from app import db
from app.models import CalendarOutbox, User
from tests.test_calendar_outbox import configure, service_entry

SETTINGS_URL = '/api/calendar/settings'
DISCONNECT_ALL = {'enabled': False, 'sources': []}


def source(index):
    return {'id': f'source-{index}', 'name': f'Calendar {index}', 'provider': 'caldav',
            'url': f'https://calendar-{index}.example.invalid/dav', 'username': 'fixture', 'password': '',
            'calendar_id': 'main', 'enabled': True}


def stored(client, auth):
    answer = client.get(SETTINGS_URL, headers=auth).json
    return [item['id'] for item in answer['sources']], answer['enabled'], answer['configured']


def statuses():
    db.session.expire_all()
    return sorted(row.status for row in CalendarOutbox.query)


def test_two_then_one_then_none_and_a_new_source_afterwards(app, client, user, auth_headers):
    auth = auth_headers(user.id)
    configure(user, count=2)
    user.calendar_enabled = True
    db.session.commit()
    service_entry(user)
    assert statuses() == ['pending', 'pending']

    one_left = client.post(SETTINGS_URL, headers=auth, json={'enabled': True, 'sources': [source(0)]})
    assert one_left.status_code == 200, one_left.json
    assert stored(client, auth) == (['source-0'], True, True)
    assert statuses() == ['cancelled', 'pending']

    none_left = client.post(SETTINGS_URL, headers=auth, json=DISCONNECT_ALL)
    assert none_left.status_code == 200, none_left.json
    assert (none_left.json['sources'], none_left.json['enabled'], none_left.json['configured']) == ([], False, False)
    # Reloading shows the same: nothing stored, sync off, no leftover address or login.
    assert stored(client, auth) == ([], False, False)
    reloaded = client.get(SETTINGS_URL, headers=auth).json
    assert not reloaded['url'] and not reloaded['username'] and not reloaded['calendar_id']
    assert statuses() == ['cancelled', 'cancelled']
    # Repeating the request, as a retry after a lost answer would, changes nothing.
    assert client.post(SETTINGS_URL, headers=auth, json=DISCONNECT_ALL).status_code == 200
    assert stored(client, auth) == ([], False, False)

    added = client.post(SETTINGS_URL, headers=auth, json={'enabled': True, 'sources': [
        {**source(7), 'password': 'fixture-secret'}]})
    assert added.status_code == 200, added.json
    assert stored(client, auth) == (['source-7'], True, True)


def test_pausing_keeps_the_destination_and_its_waiting_changes(app, client, user, auth_headers):
    auth = auth_headers(user.id)
    configure(user)
    user.calendar_enabled = True
    db.session.commit()
    service_entry(user)

    paused = client.post(SETTINGS_URL, headers=auth, json={'enabled': False, 'sources': [source(0)]})
    assert paused.status_code == 200, paused.json
    assert stored(client, auth) == (['source-0'], False, True)
    assert statuses() == ['pending']
    assert db.session.get(User, user.id).calendar_url
