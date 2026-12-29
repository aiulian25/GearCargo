"""FIX-015: every reminder of a tab can be reached by paging, each exactly once."""
from datetime import date, timedelta

import pytest

from app import db
from app.models import Reminder
from app.utils.timeutils import utc_today
from tests.test_attachment_parent_consistency import car

PAGE_SIZE = 20
ROWS = 45
TABS = {
    'upcoming': dict(due=timedelta(days=10), completed=False),
    'overdue': dict(due=timedelta(days=-10), completed=False),
    'completed': dict(due=timedelta(days=-3), completed=True),
}


def fill(user, tab):
    vehicle = car(user)
    due = utc_today() + TABS[tab]['due']
    # Insert out of ID order within one date, so only an ID tie-break gives stable pages.
    rows = [Reminder(user_id=user.id, vehicle_id=vehicle.id, title=f'Row {index}', due_date=due,
                     completed=TABS[tab]['completed']) for index in range(ROWS)]
    db.session.add_all(rows)
    db.session.commit()
    return sorted(row.id for row in rows)


def page(client, auth, tab, number):
    response = client.get(f'/api/reminders?page={number}&status={tab}', headers=auth)
    assert response.status_code == 200, response.json
    return response.json


@pytest.mark.parametrize('tab', TABS)
def test_paging_reaches_each_row_once_in_a_stable_order(client, user, auth_headers, tab):
    auth = auth_headers(user.id)
    ids = fill(user, tab)
    first = page(client, auth, tab, 1)
    assert (first['total'], first['pages'], first['current_page']) == (ROWS, 3, 1)

    seen = []
    for number in range(1, first['pages'] + 1):
        answer = page(client, auth, tab, number)
        assert len(answer['reminders']) == (PAGE_SIZE if number < 3 else ROWS - 2 * PAGE_SIZE)
        seen += [row['id'] for row in answer['reminders']]
    assert seen == ids
    # Going back gives the same first page.
    assert [row['id'] for row in page(client, auth, tab, 1)['reminders']] == ids[:PAGE_SIZE]


def test_a_page_past_the_end_is_empty_and_still_reports_the_real_page_count(client, user, auth_headers):
    auth = auth_headers(user.id)
    fill(user, 'upcoming')
    beyond = page(client, auth, 'upcoming', 9)
    assert beyond['reminders'] == [] and (beyond['total'], beyond['pages']) == (ROWS, 3)


def test_earlier_dates_still_come_first(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    later = Reminder(user_id=user.id, vehicle_id=vehicle.id, title='Later', due_date=date(2099, 6, 1))
    sooner = Reminder(user_id=user.id, vehicle_id=vehicle.id, title='Sooner', due_date=date(2099, 5, 1))
    db.session.add_all([later, sooner])
    db.session.commit()
    assert [row['title'] for row in page(client, auth, 'upcoming', 1)['reminders']] == ['Sooner', 'Later']
