"""FIX-256: the calendar a source names is found by its ID across the whole list, never by another calendar's name."""
from types import SimpleNamespace

import pytest

from app.services import calendar_service
from app.services.calendar_service import CALENDAR_AMBIGUOUS, CALENDAR_UNAVAILABLE, CalendarService, select_calendar

MAIN = SimpleNamespace(id='main', name='Work')
NAMED_LIKE_MAIN = SimpleNamespace(id='other', name='main')


@pytest.mark.parametrize('calendars', [[NAMED_LIKE_MAIN, MAIN], [MAIN, NAMED_LIKE_MAIN]])
def test_the_selected_id_wins_over_a_name_in_either_order(calendars):
    assert select_calendar(calendars, 'main') == (MAIN, None)


def test_a_renamed_calendar_is_still_found_by_its_id():
    renamed = SimpleNamespace(id='main', name='Garage')
    assert select_calendar([NAMED_LIKE_MAIN, renamed], 'main') == (renamed, None)


def test_a_source_saved_by_name_finds_the_one_calendar_with_that_name():
    assert select_calendar([MAIN, NAMED_LIKE_MAIN], 'Work') == (MAIN, None)


def test_a_name_two_calendars_share_is_refused():
    twins = [SimpleNamespace(id='first', name='Car'), SimpleNamespace(id='second', name='Car')]
    assert select_calendar(twins, 'Car') == (None, CALENDAR_AMBIGUOUS)


def test_a_missing_calendar_is_refused():
    assert select_calendar([MAIN], 'deleted-calendar') == (None, CALENDAR_UNAVAILABLE)


def test_a_calendar_without_an_id_is_matched_by_its_address():
    by_address = SimpleNamespace(url='https://calendar.example.invalid/dav/main/')
    assert select_calendar([by_address], 'https://calendar.example.invalid/dav/main/') == (by_address, None)


@pytest.fixture
def provider(monkeypatch):
    """A provider whose principal lists the calendars given; nothing leaves the process."""
    listed = []
    principal = SimpleNamespace(calendars=lambda: list(listed), make_calendar=lambda name: pytest.fail('Created a calendar'))
    monkeypatch.setattr(calendar_service, 'connection_address', lambda url: ('192.0.2.1', None))
    monkeypatch.setattr(calendar_service, 'pin_to_address', lambda *args: None)
    monkeypatch.setattr(calendar_service.caldav, 'DAVClient', lambda **kwargs: SimpleNamespace(session=None, principal=lambda: principal))
    return listed


def service_for(calendar_id):
    source = dict(id='source-1', provider='caldav', url='https://calendar.example.invalid/dav', username='fixture',
                  password='', calendar_id=calendar_id, enabled=True)
    return CalendarService(SimpleNamespace(), source)


@pytest.mark.parametrize('order', [[NAMED_LIKE_MAIN, MAIN], [MAIN, NAMED_LIKE_MAIN]])
def test_connecting_writes_to_the_selected_calendar_in_either_order(provider, order):
    provider.extend(order)
    service = service_for('main')

    connected, _ = service.connect()

    assert connected and service.calendar is MAIN


@pytest.mark.parametrize(('calendars', 'refusal'), [
    ([SimpleNamespace(id='first', name='Car'), SimpleNamespace(id='second', name='Car')], CALENDAR_AMBIGUOUS),
    ([MAIN], CALENDAR_UNAVAILABLE),
])
def test_connecting_refuses_before_any_write(provider, calendars, refusal):
    provider.extend(calendars)
    service = service_for('Car' if refusal == CALENDAR_AMBIGUOUS else 'deleted-calendar')

    assert service.connect() == (False, refusal)
    assert service.calendar is None
