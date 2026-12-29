# Repeatable performance test garages (B01)

Use [the fixture](../backend/tests/performance_garages.py) to prepare isolated backend tests for the [performance roadmap](../PERFORMANCE_AND_FEATURE_ROADMAP.md). The [checks](../backend/tests/test_performance_garages.py) exercise the current APIs and compare each fresh database with the same expected values. They measure data correctness. Timing the API and browser belongs to B02 and B03.

## Recreate the data

Use Python 3.12 with the backend requirements and test dependencies from [CI](../.github/workflows/ci.yml). From the repository root, run the following for SQLite. Every test gets a new database, session and media directory.

```bash
cd backend
env -u TEST_DATABASE_URL python -m pytest -v tests/test_performance_garages.py
env -u TEST_DATABASE_URL python -m pytest -v tests/test_performance_garages.py
```

Each run checks every profile against the reference counts, ordering, amounts and insurance status below. To inspect only the larger garage, append `-k 'matches_reference and large'`. To run the same suite on PostgreSQL, use an empty, disposable PostgreSQL 16 database dedicated to this test process. Set `TEST_DATABASE_URL` only for that process using the [CI setup](../.github/workflows/ci.yml) and omit `env -u TEST_DATABASE_URL`. Never use an existing development or production database. The [app fixture](../backend/tests/conftest.py) calls `drop_all()` during teardown. Run serially against a single test database.

## Reference results

All rows and amounts below refer to the primary account's active cars. Recorded costs are in GBP after conversion. Each policy contributes one additional £100 scheduled premium. A badge counts vehicles with a matching policy. A car with several policies has one badge showing its earliest relevant expiry.

| Profile | Cars | Entries | Recorded GBP | Policies | Active / expiring vehicles | Purpose |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `empty` | 0 | 0 | 0.00 | 0 | 0 / 0 | Empty state |
| `small` | 1 | 100 | 3,647.28 | 1 | 1 / 1 | Everyday garage with receipts |
| `large` | 10 | 10,000 | 351,605.29 | 10 | 10 / 6 | 1,000 mixed records per vehicle |
| `timeline` | 1 | 200 | 6,955.28 | 0 | 0 / 0 | Six types and a date tie across pages |
| `policies` | 10 | 0 | 0.00 | 10 | 10 / 6 | Isolated dashboard badges without attachments |
| `ledger` | 1 | 1,001 | 34,854.58 | 4 | 1 / 1 | Overlapping coverage on a single vehicle |
| `fuel_frequent` | 1 | 10,000 | 275,249.10 | 0 | 0 / 0 | First fill and every even-numbered fill are full |
| `fuel_distant` | 1 | 10,000 | 275,249.10 | 0 | 0 / 0 | Only the first and last fills are full |

- **Clock and rates** — The business date is 15 June 2026 at noon UTC. Relevant vehicle, checklist, due, fuel, insurance and expense reads use this clock. One EUR equals 0.80 GBP or 2 USD. Rates are local constants. Authentication, signed link lifetimes and elapsed-time measurements keep real time.
- **Seed and order** — The default seed is `20260615`. Each active vehicle gets its own generator, separate from image generation. Database-assigned IDs follow insertion order in fresh schemas. Within a vehicle compare entries by descending date then descending ID. Mixed histories put up to three entries on a date. Fuel-only histories use distinct dates so their last 20 rows have an unambiguous order.
- **Scope** — All profiles have two independent synthetic accounts. The small and large profiles also include a primary archived vehicle with a £88,888 expense and a second-account vehicle with a £99,999 expense. Neither amount belongs in the table. The large profile alternates kilometre and mile vehicles. Each mixed history includes fuel, service, repair, tax, parking and consumables.
- **Media** — Small and large garages include one 320 × 180 JPEG on the first car and a 1920 × 1080 JPEG on each additional car. Each car has two PNG receipts, linked to its latest fuel fill and latest expense. Recognition text is prefilled. No OCR worker is required. Compare decoded dimensions, file size and parent links. Exclude generated revisions, account export namespaces, session identifiers, signed URLs and temporary absolute paths from snapshot equality.
- **Insurance and fuel** — The ten-policy sample expires in 1, 7, 14, 21, 29, 30, 31, 60, 90 and 180 days. Both fuel profiles have identical dates, amounts, volumes and odometers. For the newest 20 rows, the preceding full fill is ID 9,980 or ID 1 respectively. These synthetic profiles reproduce the data shapes of the review. JSON sizes and timings depend on the actual build and environment.

## Reuse in a backend test

Import the fixture explicitly and select one profile with indirect parametrisation. Omit the decorator to use `small`. Use the existing test sign-in helper. The synthetic users have no login passwords. Keep fixture setup and authentication outside any timed block.

```python
import pytest
from tests.performance_garages import performance_garage


@pytest.mark.parametrize('performance_garage', ['timeline'], indirect=True)
def test_preview(client, auth_headers, performance_garage):
    garage = performance_garage
    headers = auth_headers(garage.owner_id)
    vehicle = garage.vehicle_ids[0]
    response = client.get(f'/api/vehicles/{vehicle}/timeline?per_page=10', headers=headers)
    assert response.status_code == 200
    assert [row['id'] for row in response.json['entries']] == list(range(200, 190, -1))
```

For a different repeatable sample use `seed_garage(app, monkeypatch, tmp_path, 'small', seed=42)` once in a fresh test instead of requesting `performance_garage`. The builder refuses a non-testing app or a database with accounts. Do not combine it with the existing `user` fixture, which inserts an account. The reference amounts above apply only to the default seed.

## Cleanup

The test app removes its tables and disposes its database connections. Pytest restores the scoped clock, FX lookups and media paths after each test. Generated files live under pytest's temporary directory. For immediate cleanup use a new, dedicated `--basetemp` directory per run and remove only that directory after pytest exits. Pytest clears any existing contents at that path. Save logs outside it.

SQLite runs require no Docker resources. For a containerised PostgreSQL run, use a unique name and label, automatic removal, temporary database storage and a cleanup handler covering failures. After the run, stop the task's container, remove any task-created volumes and networks and verify the task's name and label are absent from Docker's container, volume and network lists. Leave unrelated resources alone.
