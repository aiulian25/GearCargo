"""FIX-273: a report period that has not started is refused, and a link saved for one reports nothing yet."""
from datetime import date, timedelta

import pytest

from app import db
from app.models import ReportShare, Vehicle
from app.routes import reports
from app.utils.timeutils import utc_naive_now


@pytest.fixture
def today(monkeypatch):
    """Moves the report route, the report service and the ledger to the given day, at noon UTC."""
    from datetime import datetime, timezone
    from app.services import expense_ledger, expense_views, pdf_report_service
    from app.utils import timeutils

    def at(day):
        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return cls(day.year, day.month, day.day, 12, tzinfo=timezone.utc if tz else None)
        monkeypatch.setattr(pdf_report_service, 'datetime', Clock)
        for module in (reports, pdf_report_service, expense_ledger, expense_views, timeutils):
            if hasattr(module, 'utc_today'):
                monkeypatch.setattr(module, 'utc_today', lambda: day)
    return at


@pytest.fixture
def car(user):
    vehicle = Vehicle(user_id=user.id, name='Report car')
    db.session.add(vehicle); db.session.commit()
    return vehicle


def requests(client, auth_headers, user, car, body):
    payload = {'vehicle_ids': [car.id], **body}
    return {
        'preview': client.post('/api/reports/preview', headers=auth_headers(user.id), json=payload),
        'download': client.post('/api/reports/generate', headers=auth_headers(user.id), json=payload),
        'share': client.post('/api/reports/shares', headers=auth_headers(user.id), json=payload),
    }


@pytest.mark.parametrize(('day', 'body'), [
    (date(2027, 1, 2), {'period': 'custom', 'year': 2027, 'month': 3}),
    (date(2027, 1, 2), {'period': 'custom', 'year': 2027, 'month': 2}),
    (date(2026, 12, 31), {'period': 'custom', 'year': 2027, 'month': 1}),
    (date(2027, 1, 2), {'period': 'year', 'year': 2028}),
])
def test_a_period_that_has_not_started_is_refused_everywhere(client, user, auth_headers, car, today, day, body):
    today(day)

    answers = requests(client, auth_headers, user, car, body)

    assert {name: answer.status_code for name, answer in answers.items()} == {'preview': 400, 'download': 400, 'share': 400}
    assert all(answer.get_json()['message_key'] == 'reports.periodNotStarted' for answer in answers.values())
    assert ReportShare.query.count() == 0


@pytest.mark.parametrize(('day', 'body'), [
    (date(2027, 1, 1), {'period': 'custom', 'year': 2027, 'month': 1}),
    (date(2027, 1, 2), {'period': 'custom', 'year': 2026, 'month': 12}),
    (date(2028, 2, 29), {'period': 'custom', 'year': 2028, 'month': 2}),
    (date(2027, 1, 2), {'period': 'year', 'year': 2027}),
    (date(2027, 1, 2), {'period': 'custom', 'year': 2026, 'month': 6}),
])
def test_a_started_period_is_accepted_with_its_dates_in_order(client, user, auth_headers, car, today, day, body):
    today(day)

    answer = client.post('/api/reports/preview', headers=auth_headers(user.id), json={'vehicle_ids': [car.id], **body})

    assert answer.status_code == 200, answer.get_json()
    assert answer.get_json()['start_date'] <= answer.get_json()['end_date']


def test_a_link_saved_for_a_period_still_to_come_says_so_until_it_starts(client, user, car, today):
    raw, token_hash, prefix = ReportShare.new_token()
    db.session.add(ReportShare(user_id=user.id, token_hash=token_hash, token_prefix=prefix, vehicle_ids=[car.id],
                               period='custom', year=2027, month=3, expires_at=utc_naive_now() + timedelta(days=90)))
    db.session.commit()

    today(date(2027, 1, 2))
    for path in (f'/api/reports/shared/{raw}', f'/api/reports/shared/{raw}/pdf'):
        answer = client.get(path)
        assert answer.status_code == 409 and answer.get_json()['status'] == 'not_started'

    today(date(2027, 3, 1))
    assert client.get(f'/api/reports/shared/{raw}').status_code == 200


# FIX-281: a private file is named after the period it covers, never after hidden date fields.
@pytest.mark.parametrize(('body', 'period_part'), [
    ({'period': 'last_month', 'year': 2025, 'month': 4}, '_last-month_20261231.pdf'),
    ({'period': 'current_month', 'year': 2025, 'month': 4}, '_current-month_20261231.pdf'),
    ({'period': 'year', 'year': 2025, 'month': 5}, '_year_2025_20261231.pdf'),
    ({'period': 'custom', 'year': 2025, 'month': 4}, '_custom_2025_04_20261231.pdf'),
])
def test_a_private_file_is_named_only_after_the_fields_its_period_uses(client, user, auth_headers, car, today,
                                                                        body, period_part):
    today(date(2026, 12, 31))

    answer = client.post('/api/reports/generate', headers=auth_headers(user.id), json={'vehicle_ids': [car.id], **body})

    assert answer.status_code == 200, answer.get_json()
    disposition = answer.headers['Content-Disposition']
    assert disposition.endswith(period_part) or disposition.endswith(period_part + '"'), disposition
