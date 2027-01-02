"""FIX-095: a date-only end includes all of that (UTC) day; timestamps and the exclusive end keep their meaning."""
from datetime import datetime

import pytest

from app import db
from app.models import ActivityLog
from tests.test_access_change_ends_sessions import administrator  # noqa: F401  (fixture)

LOGS_URL = '/api/admin/logs'
EVENT = 'fix095_probe'
MOMENTS = (datetime(2026, 3, 29), datetime(2026, 3, 29, 12), datetime(2026, 3, 29, 23, 59, 59, 999999), datetime(2026, 3, 30))


@pytest.fixture()
def four_moments(administrator):  # noqa: F811
    for moment in MOMENTS:
        db.session.add(ActivityLog(user_id=administrator.id, event_type=EVENT, event_category='admin',
                                   description='probe', success=True, created_at=moment))
    db.session.commit()


@pytest.mark.parametrize('bounds, count', [
    ({'start_date': '2026-03-29', 'end_date': '2026-03-29'}, 3),
    ({'start_date': '2026-03-29', 'end_date': '2026-03-30'}, 4),
    ({'start_date': '2026-03-29', 'end_date': '2026-03-29T12:00:00Z'}, 2),
    ({'start_date': '2026-03-29', 'end_date': '2026-03-29T23:59:59.999999Z'}, 3),
    ({'start_date': '2026-03-29T00:00:00Z', 'end_before': '2026-03-30T00:00:00Z'}, 3),
    ({'start_date': '2026-03-29T02:00:00+02:00', 'end_before': '2026-03-30T02:00:00+02:00'}, 3),
])
def test_log_bounds_select_the_expected_moments_on_every_page(client, administrator, auth_headers, four_moments,  # noqa: F811
                                                            bounds, count):
    headers = auth_headers(administrator.id, is_admin=True)
    first = client.get(LOGS_URL, headers=headers, query_string={'event_type': EVENT, 'per_page': 1, **bounds}).get_json()

    assert (first['total'], first['pages']) == (count, count)
    last = client.get(LOGS_URL, headers=headers,
                      query_string={'event_type': EVENT, 'per_page': 1, 'page': count, **bounds}).get_json()
    assert len(last['logs']) == 1
