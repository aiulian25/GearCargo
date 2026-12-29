"""FIX-010: the daily digest includes everything inside the chosen window, not only the next 14 days.

Severity (urgent up to 7 days, warning up to 14, otherwise info) orders the
items and picks the heading. It no longer decides what is left out.
"""
from datetime import timedelta

import pytest

from app import db
from app.models import InsurancePolicy, Reminder, Vehicle
from app.services import send_daily_email_alerts
from app.utils.timeutils import utc_today

OFFSETS = (0, 7, 8, 14, 15, 20, 30, 31)


@pytest.fixture
def digests(app, monkeypatch):
    app.config['MAIL_ENABLED'] = True
    sent = []
    monkeypatch.setattr('app.services.email_service.EmailService.send_alert_notification',
                        staticmethod(lambda user, alerts, alert_type='reminder': sent.append((alerts, alert_type)) or True))
    return sent


def vehicle_of(user, **fields):
    row = Vehicle(user_id=user.id, name='Digest car', **fields)
    db.session.add(row)
    db.session.commit()
    return row


def reminder_in(user, vehicle, days, **fields):
    row = Reminder(**{'user_id': user.id, 'vehicle_id': vehicle.id, 'title': f'Reminder day {days}',
                      'due_date': utc_today() + timedelta(days=days), 'notify_email': True, **fields})
    db.session.add(row)
    db.session.commit()
    return row


def policy_in(user, vehicle, days):
    today = utc_today()
    row = InsurancePolicy(user_id=user.id, vehicle_id=vehicle.id, provider='Insurer', premium=100,
                          start_date=today - timedelta(days=300), end_date=today + timedelta(days=days))
    db.session.add(row)
    db.session.commit()
    return row


def run(app):
    send_daily_email_alerts(app)
    db.session.expire_all()


def titles(digest):
    return [alert['title'] for alert in digest[0]]


@pytest.mark.parametrize('window', [7, 14, 30])
def test_every_item_inside_the_window_is_sent_and_the_next_day_is_not(app, user, digests, window):
    user.alert_days_before = window
    vehicle = vehicle_of(user)
    for days in OFFSETS:
        reminder_in(user, vehicle, days)

    run(app)

    assert len(digests) == 1
    assert sorted(titles(digests[0])) == sorted(f'Reminder day {days}' for days in OFFSETS if days <= window)
    # Most pressing first.
    severities = [alert['severity'] for alert in digests[0][0]]
    assert severities == sorted(severities, key=['urgent', 'warning', 'info'].index)


def test_a_day_with_only_later_items_still_sends_them(app, user, digests):
    user.alert_days_before = 30
    vehicle = vehicle_of(user)
    for days in (15, 30, 31):
        reminder_in(user, vehicle, days)
    run(app)
    assert [(titles(digest), digest[1]) for digest in digests] == [(['Reminder day 15', 'Reminder day 30'], 'reminder')]
    assert {alert['severity'] for alert in digests[0][0]} == {'info'}


def test_nothing_inside_the_window_sends_nothing(app, user, digests):
    user.alert_days_before = 14
    reminder_in(user, vehicle_of(user), 15)
    run(app)
    assert digests == []


def test_the_heading_follows_the_most_pressing_items_across_categories(app, user, digests):
    user.alert_days_before = 30
    vehicle = vehicle_of(user)
    policy_in(user, vehicle, 25)       # info
    reminder_in(user, vehicle, 3)      # urgent
    run(app)
    alerts, heading = digests[0]
    assert heading == 'reminder' and len(alerts) == 2
    assert [alert['severity'] for alert in alerts] == ['urgent', 'info']

    # With nothing pressing, the usual order of categories decides.
    digests.clear()
    Reminder.query.delete()
    db.session.commit()
    reminder_in(user, vehicle, 20)
    run(app)
    assert digests[0][1] == 'insurance' and len(digests[0][0]) == 2


@pytest.mark.parametrize('preference', [
    {'daily_alerts_enabled': False}, {'notifications_enabled': False}, {'alerts_paused': True}, {'is_active': False},
    {'email_reminder_alerts': False},
])
def test_an_opted_out_account_or_category_gets_nothing(app, user, digests, preference):
    user.alert_days_before = 30
    for name, value in preference.items():
        setattr(user, name, value)
    reminder_in(user, vehicle_of(user), 20)
    run(app)
    assert digests == []


def test_archived_snoozed_completed_and_unselected_reminders_stay_out(app, user, digests):
    from datetime import datetime, timezone
    user.alert_days_before = 30
    vehicle, parked = vehicle_of(user), vehicle_of(user, archived=True)
    reminder_in(user, vehicle, 20)
    reminder_in(user, parked, 21)
    reminder_in(user, vehicle, 22, snoozed_until=datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(days=2))
    reminder_in(user, vehicle, 23, completed=True)
    reminder_in(user, vehicle, 24, notify_email=False)
    run(app)
    assert [titles(digest) for digest in digests] == [['Reminder day 20']]


def test_the_real_email_carries_the_later_items(app, user, monkeypatch):
    app.config['MAIL_ENABLED'] = True
    user.alert_days_before = 30
    vehicle = vehicle_of(user)
    reminder_in(user, vehicle, 3)
    reminder_in(user, vehicle, 25)
    composed = []
    monkeypatch.setattr('app.services.email_service.EmailService._send_user_email',
                        staticmethod(lambda user, kind, **message: composed.append(message) or True))

    run(app)

    assert len(composed) == 1
    body = composed[0]['content_html']
    assert 'Reminder day 3' in body and 'Reminder day 25' in body
    assert body.index('Reminder day 3') < body.index('Reminder day 25')
    assert composed[0]['subject'] == 'Upcoming Reminders'
