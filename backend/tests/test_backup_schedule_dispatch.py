"""FIX-007: a scheduled backup runs on the date its "next run" shows.

The prediction clamps a day of the month to the month's length (the 31st in
February is the 28th or 29th). The hourly dispatcher compared the literal day,
so those runs never happened. Both now ask the schedule the same question.
"""
from datetime import datetime, timedelta, timezone

import pytest

import app.services as services
from app import db
from app.models.backup import Backup, BackupSchedule

RUN_HOUR = 3


class FrozenDatetime(datetime):
    frozen = None

    @classmethod
    def now(cls, tz=None):
        return cls.frozen


@pytest.fixture
def clock(monkeypatch):
    monkeypatch.setattr('app.models.backup.datetime', FrozenDatetime)
    monkeypatch.setattr('app.services.datetime', FrozenDatetime)
    monkeypatch.setattr(services, 'send_backup_notification', lambda *args, **kwargs: None)

    def set_time(moment):
        FrozenDatetime.frozen = moment.replace(tzinfo=timezone.utc)
    return set_time


def schedule_for(user, frequency, **fields):
    schedule = BackupSchedule(user_id=user.id, enabled=True, frequency=frequency, hour=RUN_HOUR,
                              notify_on_success=False, **fields)
    db.session.add(schedule)
    db.session.commit()
    return schedule


def backups():
    db.session.expire_all()
    return Backup.query.filter_by(status='completed').count()


def tick(app):
    services.process_scheduled_backups(app)
    return backups()


END_OF_MONTH = [
    # frequency, day of month, "today", the advertised run, the one after it
    pytest.param('monthly', 31, datetime(2026, 1, 31, 10), datetime(2026, 2, 28, RUN_HOUR), datetime(2026, 3, 31, RUN_HOUR), id='31st, February'),
    pytest.param('monthly', 30, datetime(2026, 1, 30, 10), datetime(2026, 2, 28, RUN_HOUR), datetime(2026, 3, 30, RUN_HOUR), id='30th, February'),
    pytest.param('monthly', 29, datetime(2026, 1, 29, 10), datetime(2026, 2, 28, RUN_HOUR), datetime(2026, 3, 29, RUN_HOUR), id='29th, February'),
    pytest.param('monthly', 31, datetime(2028, 1, 31, 10), datetime(2028, 2, 29, RUN_HOUR), datetime(2028, 3, 31, RUN_HOUR), id='31st, leap February'),
    pytest.param('monthly', 29, datetime(2028, 1, 29, 10), datetime(2028, 2, 29, RUN_HOUR), datetime(2028, 3, 29, RUN_HOUR), id='29th, leap February'),
    pytest.param('monthly', 31, datetime(2026, 3, 31, 10), datetime(2026, 4, 30, RUN_HOUR), datetime(2026, 5, 31, RUN_HOUR), id='31st, April'),
    pytest.param('quarterly', 31, datetime(2026, 2, 10, 10), datetime(2026, 4, 30, RUN_HOUR), datetime(2026, 7, 31, RUN_HOUR), id='quarterly 31st, April'),
    pytest.param('quarterly', 31, datetime(2026, 11, 2, 10), datetime(2027, 1, 31, RUN_HOUR), datetime(2027, 4, 30, RUN_HOUR), id='quarterly 31st, January'),
    pytest.param('monthly', 15, datetime(2026, 9, 3, 10), datetime(2026, 9, 15, RUN_HOUR), datetime(2026, 10, 15, RUN_HOUR), id='15th, unchanged'),
]


@pytest.mark.parametrize('frequency, day_of_month, today, advertised, following', END_OF_MONTH)
def test_the_backup_runs_once_on_the_advertised_date(app, user, clock, frequency, day_of_month, today, advertised, following):
    schedule = schedule_for(user, frequency, day_of_month=day_of_month)
    clock(today)
    assert schedule.calculate_next_run() == advertised
    db.session.commit()

    # Not the day before, not another hour of the day.
    clock(advertised - timedelta(days=1))
    assert tick(app) == 0
    clock(advertised - timedelta(hours=1))
    assert tick(app) == 0

    clock(advertised)
    assert tick(app) == 1
    # A second tick in the same hour, and a restart later that day, add nothing.
    assert tick(app) == 1
    clock(advertised + timedelta(minutes=40))
    assert tick(app) == 1

    db.session.expire_all()
    refreshed = BackupSchedule.query.one()
    assert refreshed.last_status == 'completed' and refreshed.next_run_at == following
    clock(following)
    assert tick(app) == 2


def test_a_quarterly_schedule_stays_quiet_outside_quarter_months(app, user, clock):
    schedule_for(user, 'quarterly', day_of_month=31)
    for moment in (datetime(2026, 2, 28, RUN_HOUR), datetime(2026, 3, 31, RUN_HOUR), datetime(2026, 5, 31, RUN_HOUR),
                   datetime(2026, 4, 29, RUN_HOUR)):
        clock(moment)
        assert tick(app) == 0


def test_a_weekly_schedule_runs_on_its_weekday_only(app, user, clock):
    thursday = datetime(2026, 9, 3, 10)
    schedule = schedule_for(user, 'weekly', day_of_week=0)
    clock(thursday)
    monday = schedule.calculate_next_run()
    assert monday == datetime(2026, 9, 7, RUN_HOUR)
    db.session.commit()
    clock(monday - timedelta(days=1))
    assert tick(app) == 0
    clock(monday)
    assert tick(app) == 1 and tick(app) == 1
    clock(monday + timedelta(days=7))
    assert tick(app) == 2


@pytest.mark.parametrize('frequency, day, expected', [
    ('monthly', datetime(2026, 2, 28), True), ('monthly', datetime(2026, 2, 27), False),
    ('monthly', datetime(2028, 2, 28), False), ('monthly', datetime(2028, 2, 29), True),
    ('monthly', datetime(2026, 1, 31), True), ('monthly', datetime(2026, 1, 30), False),
    ('quarterly', datetime(2026, 4, 30), True), ('quarterly', datetime(2026, 6, 30), False),
    ('yearly', datetime(2026, 1, 31), False),
])
def test_is_due_on_answers_for_one_day(frequency, day, expected):
    schedule = BackupSchedule(user_id=1, frequency=frequency, hour=RUN_HOUR, day_of_month=31)
    assert schedule.is_due_on(day.date()) is expected
