"""R01 SQL ceilings for the shipped B02 reads, independent of machine speed."""
import json

import pytest

from app import db
from tests.benchmark_api import _isolate_redis, request_once, scenarios, sql_meter, valid_data
from tests.performance_garages import performance_garage


# Per GET, beyond the shared account and session lookups. A cheaper request
# must not give another endpoint room to hide a per-vehicle or per-entry query.
EXTRA_SQL = {
    'garage': 1,
    'insurance_badges': 1,
    'recent': 8,
    'due': 14,
    'vehicle': 4,
    'vehicle_header': 1,
    'stats': 6,
    'recent_activity': 2,
    'timeline50': 11,
    'checklist_recommendations': 5,
    'fuel': 4,
    'stations': 2,
}


@pytest.mark.parametrize('performance_garage', ['small', 'large'], indirect=True)
def test_release_read_query_budgets(app, auth_headers, performance_garage):
    garage = performance_garage
    cases = scenarios(garage)
    headers = auth_headers(garage.owner_id)
    with app.app_context():
        engine = db.engine

    def count(name):
        ((read,),) = cases[name]
        _, counts, data, error = request_once(app, read, headers, measure)
        assert error is None, (name, error)
        assert valid_data(read, json.loads(data), garage), name
        return counts.sql

    with sql_meter(engine) as measure:
        # Seasonal checklists use only preferences from the authenticated user.
        shared = count('seasonal')
        assert 0 < shared <= 2
        for name, budget in EXTRA_SQL.items():
            assert count(name) <= shared + budget, name
