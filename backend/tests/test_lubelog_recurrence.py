"""FIX-002: a LubeLogger repeat interval GearCargo cannot keep never becomes a monthly schedule."""
from datetime import date, datetime

import pytest

from app.models import TaxEntry
from app.services import process_recurring_tax_entries
from app.services.lubelog_import import (
    ONE_OFF_DECISION, UNSUPPORTED_RECURRENCE_ERROR, import_lubelog_to_gearcargo, map_to_gearcargo)
from tests.test_lubelog_import import VEHICLE_ONE, _lubelog_zip, _make_user

SCHEDULER_TODAY = date(2026, 3, 2)
JANUARY = datetime(2026, 1, 1)
VEHICLE_AND_TAX = 2


def tax(record_id, interval, recurring=True):
    return {'_id': record_id, 'VehicleId': 1, 'Description': 'Vehicle tax', 'Cost': 120.0,
            'IsRecurring': recurring, 'RecurringInterval': interval, 'Date': JANUARY}


def archive(*records):
    return _lubelog_zip([VEHICLE_ONE, *records])


def run(user, records, **options):
    return import_lubelog_to_gearcargo(user, archive(*records), merge_mode='merge', distance_unit='km', **options)


@pytest.fixture(autouse=True)
def application_context(app):
    with app.app_context():
        yield


@pytest.fixture
def scheduler_day(monkeypatch):
    monkeypatch.setattr('app.services.utc_today', lambda: SCHEDULER_TODAY)


@pytest.mark.parametrize('interval', ['TwoMonths', 'EveryFortnight', ''])
def test_unsupported_interval_is_reported_and_needs_a_decision(app, scheduler_day, interval):
    user = _make_user()
    records = [tax(7, interval)]

    preview = run(user, records, preview=True)['preview']
    assert preview['unsupported_recurrence'] == {'count': 1, 'intervals': [interval or 'unknown']}
    assert TaxEntry.query.count() == 0

    # Direct apply, and apply after a preview, both stop without the explicit decision.
    for options in ({}, {'preview_token': preview['preview_token']}):
        refused = run(user, records, **options)
        assert refused == {'error': UNSUPPORTED_RECURRENCE_ERROR, 'unsupported_recurrence': preview['unsupported_recurrence']}
        assert TaxEntry.query.count() == 0
    assert run(user, records, unsupported_recurrence='monthly')['error'] == UNSUPPORTED_RECURRENCE_ERROR

    accepted = run(user, records, preview_token=preview['preview_token'], unsupported_recurrence=ONE_OFF_DECISION)
    assert accepted.get('error') is None and accepted['imported']['tax_entries'] == 1
    entry = TaxEntry.query.one()
    assert (entry.recurring, entry.recurrence_type, entry.next_due_date) == (False, None, None)
    assert entry.date == JANUARY.date() and float(entry.amount) == 120.0

    process_recurring_tax_entries(app)
    assert TaxEntry.query.count() == 1

    # The same file again is an exact repeat, and still posts nothing.
    again = run(user, records, unsupported_recurrence=ONE_OFF_DECISION)
    assert again['imported']['exact_repeats'] == VEHICLE_AND_TAX and TaxEntry.query.count() == 1


@pytest.mark.parametrize('interval, kept, expected_dates', [
    ('OneMonth', 'monthly', [date(2026, 1, 1), date(2026, 2, 1), date(2026, 3, 1)]),
    ('ThreeMonths', 'quarterly', [date(2026, 1, 1)]),
])
def test_supported_interval_keeps_its_schedule_and_posts_once(app, scheduler_day, interval, kept, expected_dates):
    user = _make_user()
    records = [tax(7, interval)]
    preview = run(user, records, preview=True)['preview']
    assert 'unsupported_recurrence' not in preview

    assert run(user, records).get('error') is None
    template = TaxEntry.query.one()
    assert template.recurring and template.recurrence_type == kept

    process_recurring_tax_entries(app)
    assert sorted(row.date for row in TaxEntry.query) == expected_dates
    assert run(user, records)['imported']['exact_repeats'] == VEHICLE_AND_TAX
    process_recurring_tax_entries(app)
    assert sorted(row.date for row in TaxEntry.query) == expected_dates


def test_a_one_off_record_is_untouched_and_needs_no_decision(app):
    user = _make_user()
    records = [tax(7, 'TwoMonths', recurring=False), tax(8, '', recurring=False)]
    assert 'unsupported_recurrence' not in run(user, records, preview=True)['preview']
    assert run(user, records).get('error') is None
    assert {(row.recurring, row.recurrence_type) for row in TaxEntry.query} == {(False, 'monthly')}


def test_mapping_lists_each_unsupported_interval_once(app):
    from app.services.lubelog_import import classify_documents
    mapped = map_to_gearcargo(classify_documents([
        VEHICLE_ONE, tax(7, 'TwoMonths'), tax(8, 'TwoMonths'), tax(9, 'OneYear'), tax(10, 'Weekly')]), {})
    assert mapped['unsupported_recurrence'] == {'count': 3, 'intervals': ['TwoMonths', 'Weekly']}
    assert [(row['recurring'], row['recurrence_type']) for row in mapped['vehicles'][0]['tax_entries']] == [
        (False, None), (False, None), (True, 'annual'), (False, None)]


def test_route_previews_and_refuses_without_the_decision(client, user, auth_headers):
    auth = auth_headers(user.id)

    def post(**form):
        return client.post('/api/backup/import/lubelog', headers=auth, data={
            'file': (archive(tax(7, 'TwoMonths')), 'lubelog.zip'), 'distance_unit': 'km', **form})

    preview = post(preview='true')
    assert preview.status_code == 200, preview.json
    assert preview.json['preview']['unsupported_recurrence'] == {'count': 1, 'intervals': ['TwoMonths']}
    refused = post()
    assert refused.status_code == 400 and refused.json['unsupported_recurrence']['count'] == 1
    assert TaxEntry.query.count() == 0
    accepted = post(unsupported_recurrence=ONE_OFF_DECISION)
    assert accepted.status_code == 200, accepted.json
    assert TaxEntry.query.one().recurring is False


def test_a_schedule_invented_by_an_earlier_release_is_kept_for_review(app, monkeypatch):
    user = _make_user()
    records = [tax(7, 'TwoMonths')]
    with monkeypatch.context() as earlier_release:
        earlier_release.setattr('app.services.lubelog_import._map_recurrence', lambda recurring, interval: (True, 'monthly', None))
        assert run(user, records).get('error') is None
    existing = TaxEntry.query.one()
    assert existing.recurring and existing.recurrence_type == 'monthly'

    preview = run(user, records, preview=True)['preview']
    assert preview['conflicts'] == 1 and preview['unsupported_recurrence']['count'] == 1
    kept = run(user, records, preview_token=preview['preview_token'], conflict_policy='keep_existing',
               unsupported_recurrence=ONE_OFF_DECISION)
    assert kept.get('error') is None, kept
    unchanged = TaxEntry.query.one()
    assert unchanged.id == existing.id and unchanged.recurring and unchanged.recurrence_type == 'monthly'


# FIX-049: the review that replaces a stale one carries the same notices, and needs the decision again.
def test_a_refreshed_review_after_a_conflict_repeats_the_notices(client, user, auth_headers):
    from app.models import Reminder
    from app.services.lubelog_import import REMINDER_REPEATS_CODE
    from tests.test_lubelog_reminder_repeats import reminder
    auth = auth_headers(user.id)
    NOTICES = ('unsupported_recurrence', REMINDER_REPEATS_CODE)

    def post(records, **form):
        return client.post('/api/backup/import/lubelog', headers=auth, data={
            'file': (archive(*records), 'lubelog.zip'), 'distance_unit': 'km', 'source_distance_unit': 'km', **form})

    everything = (tax(7, 'TwoMonths'), reminder(9, 'months'))
    first_review = post(everything, preview='true').json['preview']
    assert all(first_review.get(notice) for notice in NOTICES)
    # Another tab imports the car alone, which changes what this review would do.
    other_tab = post((), preview='true').json['preview']
    assert post((), preview_token=other_tab['preview_token'], conflict_policy='reject').status_code == 200

    stale = post(everything, preview_token=first_review['preview_token'], conflict_policy='reject',
                 unsupported_recurrence=ONE_OFF_DECISION)

    assert (stale.status_code, stale.json['code']) == (409, 'IMPORT_REVIEW_REQUIRED')
    refreshed = stale.json['preview']
    assert {notice: refreshed.get(notice) for notice in NOTICES} == {notice: first_review[notice] for notice in NOTICES}
    assert TaxEntry.query.count() == 0 and Reminder.query.count() == 0

    # As the screen does: a review that reports a conflict is applied keeping what exists.
    policy = 'keep_existing' if refreshed['conflicts'] else 'reject'
    undecided = post(everything, preview_token=refreshed['preview_token'], conflict_policy=policy)
    assert undecided.status_code == 400 and TaxEntry.query.count() == 0

    applied = post(everything, preview_token=refreshed['preview_token'], conflict_policy=policy,
                   unsupported_recurrence=ONE_OFF_DECISION)
    assert applied.status_code == 200, applied.json
    assert TaxEntry.query.one().recurring is False and Reminder.query.count() == 1
