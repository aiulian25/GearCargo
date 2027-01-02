"""FIX-045: an edit that says nothing about the schedule leaves the schedule alone."""
from datetime import date

import pytest

from app import db
from app.models import Reminder, Vehicle

DUE = date(2028, 2, 29)
SCHEDULES = [('daily', 1, date(2028, 3, 1)), ('weekly', 2, date(2028, 3, 14)), ('monthly', 1, date(2028, 3, 29))]


def scheduled_reminder(client, user, auth_headers, pattern, every):
    vehicle = Vehicle(user_id=user.id, name='Daily', make='Acme', model='Road', current_mileage=1000, distance_unit='km')
    db.session.add(vehicle)
    db.session.commit()
    created = client.post('/api/reminders', headers=auth_headers(user.id), json={
        'vehicle_id': vehicle.id, 'title': 'Winter check', 'due_date': DUE.isoformat(), 'notify_days_before': 3,
        'is_recurring': True, 'recurrence_pattern': pattern, 'recurrence_interval': every})
    assert created.status_code == 201, created.get_json()
    return created.get_json()['reminder']['id']


def successors(reminder_id):
    return Reminder.query.filter_by(completed_from_id=reminder_id).all()


@pytest.mark.parametrize('pattern, every, next_due', SCHEDULES)
def test_a_lead_time_edit_keeps_the_schedule_and_the_next_occurrence(client, user, auth_headers, pattern, every, next_due):
    reminder_id = scheduled_reminder(client, user, auth_headers, pattern, every)

    edited = client.put(f'/api/reminders/{reminder_id}', headers=auth_headers(user.id), json={'notify_days_before': 7})

    assert edited.status_code == 200, edited.get_json()
    read = client.get(f'/api/reminders/{reminder_id}', headers=auth_headers(user.id)).get_json()
    read = read.get('reminder', read)
    assert (read['recurring'], read['frequency'], read['frequency_value'], read['notify_days_before']) == (True, pattern, every, 7)
    completed = client.post(f'/api/reminders/{reminder_id}/complete', headers=auth_headers(user.id), json={})
    assert completed.status_code == 200, completed.get_json()
    assert [successor.due_date for successor in successors(reminder_id)] == [next_due]


def test_an_empty_repeat_choice_still_stops_the_schedule(client, user, auth_headers):
    reminder_id = scheduled_reminder(client, user, auth_headers, 'daily', 1)

    stopped = client.put(f'/api/reminders/{reminder_id}', headers=auth_headers(user.id), json={'repeat_interval': ''})

    assert stopped.status_code == 200
    assert db.session.get(Reminder, reminder_id).recurring is False
    client.post(f'/api/reminders/{reminder_id}/complete', headers=auth_headers(user.id), json={})
    assert successors(reminder_id) == []


def test_a_later_edit_does_not_start_a_stopped_schedule_again(client, user, auth_headers):
    reminder_id = scheduled_reminder(client, user, auth_headers, 'daily', 1)
    client.put(f'/api/reminders/{reminder_id}', headers=auth_headers(user.id), json={'repeat_interval': ''})

    client.put(f'/api/reminders/{reminder_id}', headers=auth_headers(user.id), json={'notify_days_before': 1})

    reminder = db.session.get(Reminder, reminder_id)
    assert (reminder.recurring, reminder.frequency) == (False, None)
