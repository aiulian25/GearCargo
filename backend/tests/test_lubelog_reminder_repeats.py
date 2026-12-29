"""FIX-027: a repeating LubeLogger reminder is imported as a single reminder, and the import says so."""
from datetime import datetime

import pytest

from app.models import Reminder
from app.services.lubelog_import import REMINDER_REPEATS_CODE, import_lubelog_to_gearcargo
from tests.test_lubelog_import import VEHICLE_ONE, _lubelog_zip, _make_user

RULES = {
    'one_off': {'IsRecurring': False, 'ReminderMileageInterval': 'Other', 'ReminderMonthInterval': 'Other'},
    'mileage': {'IsRecurring': True, 'ReminderMileageInterval': 'FiveThousandMiles', 'ReminderMonthInterval': 'Other'},
    'months': {'IsRecurring': True, 'ReminderMileageInterval': 'Other', 'ReminderMonthInterval': 'ThreeMonths'},
    'combined': {'IsRecurring': True, 'ReminderMileageInterval': 'FiveThousandMiles', 'ReminderMonthInterval': 'ThreeMonths'},
}
REPEATING = len(RULES) - 1


def reminder(record_id, rule, vehicle_id=1):
    return {'_id': record_id, 'VehicleId': vehicle_id, 'Description': f'Oil change ({rule})', 'Mileage': 1000,
            'Date': datetime(2027, 3, 1), **RULES[rule]}


def records(rules=tuple(RULES)):
    return [VEHICLE_ONE, *(reminder(index, rule) for index, rule in enumerate(rules, start=20))]


def run(user, documents, **options):
    return import_lubelog_to_gearcargo(user, _lubelog_zip(documents), merge_mode='merge', distance_unit='km',
                                       source_distance_unit='km', **options)


@pytest.fixture(autouse=True)
def application_context(app, monkeypatch):
    monkeypatch.setattr('app.services.task_queue.enqueue_task', lambda *a, **kw: None)
    with app.app_context():
        yield


def warning(result):
    return [item for item in result['imported']['warnings'] if item['code'] == REMINDER_REPEATS_CODE]


def test_the_preview_counts_the_repeating_reminders_it_will_import_as_single_ones():
    preview = run(_make_user(), records(), preview=True)['preview']
    assert preview[REMINDER_REPEATS_CODE] == REPEATING


def test_the_result_says_so_and_no_reminder_repeats():
    user = _make_user()
    result = run(user, records())
    assert result['success'] and result['imported']['reminders'] == len(RULES)
    [notice] = warning(result)
    assert notice['path'] == 'reminders' and str(REPEATING) in notice['message']
    stored = Reminder.query.filter_by(user_id=user.id).all()
    assert len(stored) == len(RULES)
    assert not any(row.recurring or row.repeat_mileage for row in stored)


def test_a_file_with_only_single_reminders_has_no_notice():
    user = _make_user()
    assert REMINDER_REPEATS_CODE not in run(user, records(['one_off']), preview=True)['preview']
    assert warning(run(user, records(['one_off']))) == []


def test_a_repeating_reminder_for_a_missing_vehicle_is_not_counted():
    documents = [VEHICLE_ONE, reminder(20, 'months'), reminder(21, 'months', vehicle_id=9)]
    assert run(_make_user(), documents, preview=True)['preview'][REMINDER_REPEATS_CODE] == 1


def test_importing_the_same_file_again_adds_nothing_and_still_says_so():
    user = _make_user()
    run(user, records())
    again = run(user, records(), preview=True)['preview']
    assert again[REMINDER_REPEATS_CODE] == REPEATING
    run(user, records())
    assert Reminder.query.filter_by(user_id=user.id).count() == len(RULES)


@pytest.mark.parametrize('rule', ['mileage', 'months', 'combined'])
def test_completing_an_imported_reminder_creates_no_successor(client, auth_headers, rule):
    user = _make_user()
    run(user, records([rule]))
    imported = Reminder.query.filter_by(user_id=user.id).one()
    response = client.post(f'/api/reminders/{imported.id}/complete', json={}, headers=auth_headers(user.id))
    assert response.status_code == 200, response.json
    assert Reminder.query.filter_by(user_id=user.id).count() == 1


def test_the_route_carries_the_notice_in_the_preview_and_the_result(client, user, auth_headers):
    auth = auth_headers(user.id)

    def post(**form):
        return client.post('/api/backup/import/lubelog', headers=auth, data={
            'file': (_lubelog_zip(records()), 'lubelog.zip'), 'distance_unit': 'km', 'source_distance_unit': 'km', **form})

    preview = post(preview='true')
    assert preview.status_code == 200, preview.json
    assert preview.json['preview'][REMINDER_REPEATS_CODE] == REPEATING
    applied = post()
    assert applied.status_code == 200, applied.json
    assert [item['code'] for item in applied.json['imported']['warnings']].count(REMINDER_REPEATS_CODE) == 1
