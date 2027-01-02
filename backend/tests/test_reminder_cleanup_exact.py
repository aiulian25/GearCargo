"""FIX-206: the one-time cleanup dismisses only reminders that are the same in every choice."""
from datetime import date

import pytest

from app import db
from app.models import Attachment, Reminder, ServiceEntry, Vehicle
from app.services import dedupe_duplicate_reminders

DUE = date(2028, 2, 29)
BASE = dict(title='Winter check', due_date=DUE, reminder_type='custom', description='Tires', recurring=True,
            frequency='monthly', frequency_value=1, notify_email=False, notify_push=False, calendar_sync=False)
DIFFERENCES = [
    {'description': 'Oil'}, {'frequency': 'weekly'}, {'frequency_value': 2}, {'recurring': False, 'frequency': None},
    {'reminder_type': 'inspection'}, {'notify_email': True}, {'notify_push': True}, {'calendar_sync': True},
    {'notify_days_before': 1}, {'repeat_mileage': 5000, 'due_mileage': 15000}, {'priority': 'high'},
]


@pytest.fixture
def vehicle(user):
    vehicle = Vehicle(user_id=user.id, name='Daily', make='Acme', model='Road', current_mileage=1000, distance_unit='km')
    db.session.add(vehicle)
    db.session.commit()
    return vehicle


def reminder(vehicle, **changes):
    row = Reminder(user_id=vehicle.user_id, vehicle_id=vehicle.id, **{**BASE, **changes})
    db.session.add(row)
    db.session.commit()
    return row


def dismissed_ids(app):
    dedupe_duplicate_reminders(app)
    db.session.expire_all()
    return {row.id for row in Reminder.query.filter_by(dismissed=True)}


@pytest.mark.parametrize('difference', DIFFERENCES)
def test_a_reminder_that_differs_in_any_choice_is_kept(app, vehicle, difference):
    reminder(vehicle)
    reminder(vehicle, **difference)

    assert dismissed_ids(app) == set()


def test_the_weekly_inspection_with_email_survives_beside_a_genuine_duplicate(app, vehicle):
    first = reminder(vehicle)
    copy = reminder(vehicle, title=' winter CHECK ')
    weekly = reminder(vehicle, reminder_type='inspection', frequency='weekly', description='Oil', notify_email=True)

    assert dismissed_ids(app) == {copy.id}
    assert dismissed_ids(app) == {copy.id}
    assert (first.dismissed, weekly.dismissed) == (False, False)


def test_a_linked_copy_is_kept(app, vehicle):
    reminder(vehicle)
    service = ServiceEntry(user_id=vehicle.user_id, vehicle_id=vehicle.id, date=DUE, service_type='oil_change')
    db.session.add(service)
    db.session.commit()
    reminder(vehicle, source_service_id=service.id)
    reminder(vehicle, external_calendar_id='event-1')
    successor = reminder(vehicle)
    successor.completed_from_id = Reminder.query.first().id
    with_document = reminder(vehicle)
    db.session.add(Attachment(user_id=vehicle.user_id, vehicle_id=vehicle.id, reminder_id=with_document.id,
                              filename='a.pdf', original_filename='a.pdf', filepath='a.pdf',
                              file_type='application/pdf', file_size=1))
    db.session.commit()

    assert dismissed_ids(app) == set()
