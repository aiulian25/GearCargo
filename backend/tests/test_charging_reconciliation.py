"""F05-C. Compare the same month boundary through the public expense and history APIs."""
from tests.test_charging import create, garage
from tests.test_financial_surface_reconciliation import fixed_clock
from tests.test_mutation_retries import operation


def test_cross_month_charging_rounds_per_session_and_reconciles_after_deletion(client, garage, fixed_clock):
    auth, car, url = garage
    base = f'/api/vehicles/{car.id}'
    # At GBP 0.80 per EUR, each 0.03 converts to 0.02. Converting the sum would give 0.05.
    feb = create(client, garage, date='2025-02-28', currency='EUR', billed_total='0.03')
    free = create(client, garage, date='2025-02-28', currency='JPY', billed_total=0)
    mar = create(client, garage, date='2025-03-01', currency='EUR', billed_total='0.03')
    bill = create(client, garage, date='2025-03-01', tariff_per_kwh='0.25', fixed_fee='1.50', billed_total='6.20')
    unknown = create(client, garage, date='2025-03-01', fixed_fee='1.50')

    def read(path):
        response = client.get(path, headers=auth)
        assert response.status_code == 200, response.json
        return response.json

    def check(rows, february, total, unpriced):
        year = read(f'{base}/expenses-summary?year=2025')
        stats = read(f'{base}/stats')
        fleet = read('/api/vehicles/summary')
        report = client.post('/api/reports/preview', headers=auth, json={
            'vehicle_ids': [car.id], 'period': 'year', 'year': 2025})
        assert report.status_code == 200, report.json
        for body in (year, stats, fleet, report.json):
            assert body['totals']['charging'] == body['totals']['grand_total'] == total
            assert body['converted'] and body['fx_applied'] and body['unpriced_count'] == unpriced
            assert body['cost_complete'] == (unpriced == 0)
        assert stats['ytd_spent'] == total and stats['costs_this_month'] == 6.22
        assert year['entry_counts']['charging'] == report.json['entry_counts']['charging'] == len(rows)
        assert [(m['month'], m['breakdown']['charging'], m['unpriced_count']) for m in year['monthly']] == [
            ('2025-02', february, 0), ('2025-03', 6.22, unpriced)]
        for month, expected, missing in ((2, february, 0), (3, 6.22, unpriced)):
            ledger = read(f'{base}/expenses-summary?year=2025&month={month}')
            details = read(f'{base}/expense-records?year=2025&month={month}&category=charging')
            assert ledger['totals']['charging'] == details['page_total'] == expected
            assert ledger['unpriced_count'] == details['unpriced_count'] == missing
            assert ledger['cost_complete'] == details['cost_complete'] == (missing == 0)
        timeline = read(f'{base}/timeline?type=charging')
        assert timeline['total'] == len(rows)
        assert {r['id']: (r['date'], r['currency'], r['cost']) for r in timeline['entries']} == {
            r['id']: (r['date'], r['currency'], r['amount']) for r in rows}

    check([feb, free, mar, bill, unknown], 0.02, 6.24, 1)
    for entry in (feb, unknown):
        response = client.delete(f"{url}/{entry['id']}", headers=operation(auth, entry['revision']))
        assert response.status_code == 200
    check([free, mar, bill], 0, 6.22, 0)
