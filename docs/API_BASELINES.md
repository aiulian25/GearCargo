# GearCargo API and database baseline (B02)

This is the reference for [B02 in the performance roadmap](../PERFORMANCE_AND_FEATURE_ROADMAP.md#b02--record-database-and-api-baselines). The benchmark calls the existing Flask routes on synthetic garages. No application code, schema or client request was changed.

## Where the work goes

- **Recommendations (P02)** — At B02, the one-car checklist needed 3 GETs and 22 SQL statements. The ten-car checklist needed 12 sequential GETs, 175 statements and 10,780 returned rows. With two clients its warm p95 reached 1.43 seconds. [P02-B](../PERFORMANCE_AND_FEATURE_ROADMAP.md#p02-b--fetch-garage-recommendations-in-one-operation) brought the combined API workload to 2 GETs and 9 statements at either size. [P02-C](../PERFORMANCE_AND_FEATURE_ROADMAP.md#p02-c--replace-the-sequential-per-vehicle-loop) switched the browser to the grouped read and added the snapshot date and service reference to the response.
- **Dashboard (P03)** — The original dashboard used 5 core GETs. [P03-B](../PERFORMANCE_AND_FEATURE_ROADMAP.md#p03-b--replace-both-dashboard-policy-downloads) uses 4. The due feed remains a separate cost. It accounted for 1,706 of the 1,766 returned rows in the original large garage run. Its two-client p95 was 352.435 ms, above the proposed 300 ms per endpoint.
- **Timeline (P01)** — With 10,000 mixed entries across ten cars, the first car's 50-entry page used 57 statements and 27,392 bytes. The existing 10-entry option used 17 statements and 5,772 bytes. That is 40 fewer statements and 21,620 fewer bytes. These are complete route totals. The separate target of ten SELECTs covers only entry loading and serialization.
- **Fuel history (P04)** — At B02 both 10,000-fill cases stayed within the proposed 300 ms p95. Each 20-fill page returned 10,023 database rows across six statements. P04-B reduced that to 44 rows with frequent full tanks. [P04-C](performance/p04c/README.md) compared both histories with stored statuses and retained the windowed read. Use `bash scripts/benchmark-api.sh --fuel-status` for that comparison.

## Reproduce the run

Use a Linux checkout, a non-root user with local Docker access and a Python 3.12 virtual environment. Install the [CI dependencies](../.github/workflows/ci.yml) from [the backend lock](../backend/requirements.txt) and [test requirements](../backend/requirements-dev.txt). Have the PostgreSQL 16 Alpine image available locally. From the repository root, with the environment active, run

```bash
bash scripts/benchmark-api.sh
```

Set `PYTHON` to an absolute interpreter path to select a different virtual environment. The [runner](../scripts/benchmark-api.sh) ignores any inherited `TEST_DATABASE_URL`. It starts a new automatically removed database with a private Unix socket, no network, no published ports and a 384 MiB temporary data directory. The [test fixture](../backend/tests/conftest.py) drops tables on teardown. Always use a dedicated disposable database.

The runner prints the output directory under `/tmp`. Copy it to persistent storage if you need the raw data long term. Each line of `results/<profile>.jsonl` contains the paths grouped by stage, load, environment, phase summaries, failure reasons and 100 individual warm observations. Keep `run.log`, `postgres.log`, `revision.txt` and `image.txt` with the results. The exit handler stops the test database and checks its label on containers, volumes and networks, including after failures. The three inventory files should be empty.

For a quick SQLite check without Docker or a full timing run, use

```bash
cd backend
env -u TEST_DATABASE_URL python -m pytest -q tests/test_benchmark_api.py
```

## Reference environment

- **Application** — GearCargo 1.14.0, base revision `c16b976d6b8c69cd6e72839d8861076f162558b3`, with the B01 fixture and B02 benchmark in the working tree.
- **Host** — Linux 7.0.0-56-generic, Intel Core i7-10750H at 2.60 GHz, 12 logical CPUs available and 64,650,668 KiB of host memory.
- **Software** — Python 3.12.16, Flask 3.1.3, SQLAlchemy 2.1.9, psycopg2-binary 2.9.13, pytest 8.4.2 and PostgreSQL 16.16. The benchmark checks the runtime dependency pins, pytest, Python minor version and PostgreSQL major version. It does not use the optional dependency scanner. The local `postgres:16-alpine` image ID was `sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93`. Compare the image ID and versions before replaying because the tag can move.
- **Data** — [B01 profiles and reference values](PERFORMANCE_GARAGES.md), seed `20260615`, business date 15 June 2026 and fixed local exchange rates. Small has 1 car and 100 mixed entries. Large has 10 cars and 10,000 mixed entries. Additional fixtures isolate a 200-entry timeline, 10 policies, a 1,001-entry ledger with 4 policies and two 10,000-fill histories. The empty garage is covered by the B01 correctness suite and has no vehicle to time.

## What a sample measures

The [benchmark](../backend/tests/benchmark_api.py) creates the fixture, updates PostgreSQL planner statistics and prepares two independent sign-ins for the same synthetic account before timing. It runs the cases with one client, then two. A barrier releases each wave together. Each GET has its own Flask request context and ORM session. The test app uses filesystem sessions, database-backed authentication checks, disabled rate limiting and no Redis.

| Combined case | Request order within one sample |
| --- | --- |
| Vehicle page at B02 (`vehicle_page`) | Vehicle detail, stats and 50-entry timeline in parallel for the first car. The 10-entry timeline is an isolated comparison. |
| [Current vehicle page](../frontend/src/pages/vehicles/VehicleDetail.jsx) (`vehicle_page_compact`) | Vehicle detail, stats and the dedicated recent-activity preview in parallel. Added in [P01-C](../PERFORMANCE_AND_FEATURE_ROADMAP.md#p01-c--return-a-compact-recent-activity-preview). |
| Dashboard at B02 (`dashboard`) | Garage list, active policies, policies expiring within 30 days, five recent transactions and due items in parallel. Both dashboard cases exclude optional price lookups. |
| [Current dashboard](../frontend/src/pages/Dashboard.jsx) (`dashboard_compact`) | Garage list, insurance badges, five recent transactions and due items in parallel. |
| [Insurance badges](../backend/app/routes/insurance.py) | `insurance_lists` runs the active and 30-day expiring lists in parallel. Compare with `insurance_badges`, a single grouped read. |
| [Fuel page](../frontend/src/pages/fuel/FuelEntries.jsx) | Garage list, all-vehicle fuel page one and stations in parallel. Dedicated 10,000-fill cases select one car and request its first 20 fills. |
| Recommendations at B02 (`recommendations`) | Garage list, then stats sequentially for every active vehicle, then seasonal checklists. [P02-A](../frontend/src/pages/checklists/Checklists.jsx) moved the seasonal read alongside the garage list. |
| [Grouped recommendations](../backend/app/routes/checklists.py) (`recommendations_compact`) | Seasonal checklists and `GET /api/checklists/recommendations` in parallel. The isolated `checklist_recommendations` case times only the grouped read. The browser still computes priorities and localized labels. |

All component endpoints are also timed in isolation. For vehicle-specific reads the isolated case uses the first active car. For parallel groups, up to five requests per client can overlap. Each sample measures wall time for that client from dispatch to reading the final response body, including scheduling, test-client construction, authentication, database work and serialization. It excludes response validation, file output and fixture setup. It runs in a single Python process with a thread pool. Network, proxy, production worker scheduling, media transfers, browser rendering and offline operation are outside these measurements.

For [P07-A](../PERFORMANCE_AND_FEATURE_ROADMAP.md#p07-a--add-a-lightweight-vehicle-header-response), compare `vehicle` and `vehicle_header` on small and large garages. The latter requests `GET /api/vehicles/{id}?view=header`. Both vehicle page groups still request the full detail. The first car in each fixture already has mileage, so checking the distance lock on the full read requires no extra SQL. These samples measure the three relationship counts saved by the header.

- **Cold** — Before each case at each load, dispose of the SQLAlchemy connection pool and clear the engine's compiled SQL cache. Record one wave separately. PostgreSQL buffers, filesystem caches and the Python process stay live. One wave describes startup overhead and is too small to estimate tail latency.
- **Warm** — Exclude four more warm-up waves, then collect 100 samples per case per load. One client runs 100 waves. Two clients run 50 waves with both clients' observations pooled. The median averages observations 50 and 51 in sorted order. The nearest-rank p95 is observation 95.
- **Work** — Sum SQL statements, result rows and uncompressed JSON body bytes over the GETs in each sample. SQLAlchemy execution events count all route statements, including authentication. Rows are the buffered result counts reported by psycopg2 across queries, including repeated reads. Internal database scans and query-plan work are outside this count. SQLite reports unknown row counts for SELECTs. Body bytes exclude headers and separately fetched files. Generated revisions can change the byte count slightly between fresh databases.
- **Failures** — A failed GET fails its whole sample. The runner checks status, uncompressed JSON, and route-specific values such as vehicle IDs, page lengths and totals. It records errors separately, excludes failed samples from latency summaries and fails the benchmark for any cold, warm-up or measured failure. The [instrumentation tests](../backend/tests/test_benchmark_api.py) compare one batch query with ten individual reads, check overlapping request counts and distinct ORM sessions, and exercise HTTP errors, malformed results and percentile calculations.

### Checklist recommendation contract

The authenticated [recommendation route](../backend/app/routes/checklists.py) returns the UTC calendar date `as_of` and a `vehicles` array in garage order. It includes every active vehicle owned by the caller, even when all signals are absent. A successful empty garage returns an empty array. A database error fails the request so the client can retry without presenting an all-clear.

| Fields | Meaning |
| --- | --- |
| `id`, `name`, `distance_unit` | Vehicle link, display label and stored distance preference. |
| `next_service`, `next_service_days`, `next_service_title` | Earliest date from today onward, using the [same selection as vehicle stats](../backend/app/services/checklist_recommendations.py). An open, undismissed reminder wins a date tie, then a scheduled service, then a next-due pointer. Within a source the lowest ID wins. A missing label stays null for localization. |
| `next_service_ref` | Source and ID (`reminder:7`, `service:7` or `next_due:7`) or null. The checklist distinguishes occurrences by vehicle, reference and date. This field is specific to the grouped response. |
| `avg_consumption`, `fuel_economy_unit` | Distance-weighted consumption from [measured fills](../backend/app/services/fuel_efficiency.py) in L/100 km. As in vehicle stats, a missing or zero average returns null. |
| `tax_due_date`, `insurance_expiry` | Nearest [eligible dates](../backend/app/services/due.py) from tomorrow through day 60 inclusive. An advanced tax date takes precedence over the original bill. Paid and cancelled one-off taxes and inactive policies are excluded. Dismissing an occurrence hides only that date. |

Dates use ISO calendar dates and the server's UTC day. The [checklist page](../frontend/src/pages/checklists/Checklists.jsx) calculates expiry countdowns relative to `as_of`, keeping them consistent with service offsets across time zones and in cached snapshots. The 60-day limit applies only to tax and insurance. There is no dashboard item cap or preference-based cutoff. The previous vehicle list lacked both expiry dates. The page can now show one additional tax and one additional insurance alert per car.

Mark Done logs a general service and refreshes the grouped read only. The page hides the selected occurrence and the newly logged entry for that visit. Logging a service does not complete a reminder. Reopening the page shows the server's selection again. A failed refresh can be retried without repeating the write. Deploy the grouped read before the client. The client accepts older grouped snapshots without `as_of` or `next_service_ref`, falling back to the current UTC date and the service title respectively.

## Reference measurements

The tables preserve the original 39 B02 cases. Since P01-C the runner also measures `recent_activity` for the small, large and timeline garages and `vehicle_page_compact` for small and large. [P01-D](../PERFORMANCE_AND_FEATURE_ROADMAP.md#p01-d--batch-full-timeline-record-loading) adds `timeline200` alongside `timeline10` and `timeline50` on the same 200-entry garage. [P03-A](../PERFORMANCE_AND_FEATURE_ROADMAP.md#p03-a--produce-compact-insurance-badges) adds the paired policy lists and compact badges for the small, large and policies garages. P03-B adds `dashboard_compact` for small and large. P02-B adds two recommendation cases for each of those garages. P07-A adds `vehicle_header` to both, bringing the runner to 59 cases per load.

The final run completed 39 cases at each of two loads. All **7,800 warm samples** passed, covering **13,600 GETs**. The 117 cold and 468 warm-up samples also passed. Each cell for SQL, rows or bytes is the warm median per sample and matched at both loads. Times are in milliseconds. The cold column shows the median of the first wave for one client and then two. The warm columns give median and p95 for each load separately.

### Combined reads

| Profile | Case | GETs | SQL | Rows | JSON bytes | Cold 1 / 2 | Warm 1 median / p95 | Warm 2 median / p95 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `small` | `vehicle_page` | 3 | 80 | 294 | 29,427 | 72.466 / 197.525 | 46.003 / 57.184 | 86.476 / 125.861 |
| `small` | `dashboard` | 5 | 35 | 48 | 3,586 | 53.032 / 81.034 | 22.771 / 28.178 | 53.349 / 63.267 |
| `small` | `fuel_page` | 3 | 13 | 45 | 10,621 | 26.268 / 40.772 | 11.083 / 13.957 | 21.748 / 28.339 |
| `small` | `recommendations` | 3 | 22 | 187 | 4,252 | 52.940 / 54.897 | 21.760 / 28.985 | 30.537 / 37.269 |
| `large` | `vehicle_page` | 3 | 80 | 1,188 | 29,677 | 99.468 / 386.075 | 59.129 / 81.928 | 327.963 / 361.662 |
| `large` | `dashboard` | 5 | 35 | 1,766 | 22,376 | 86.830 / 383.713 | 48.567 / 116.058 | 295.599 / 485.831 |
| `large` | `fuel_page` | 3 | 13 | 1,719 | 25,678 | 40.538 / 210.507 | 26.670 / 31.340 | 151.182 / 171.460 |
| `large` | `recommendations` | 12 | 175 | 10,780 | 23,156 | 311.254 / 1380.428 | 286.046 / 319.705 | 1320.724 / 1428.802 |

### Individual reads on the small and large garages

| Profile | Case | GETs | SQL | Rows | JSON bytes | Cold 1 / 2 | Warm 1 median / p95 | Warm 2 median / p95 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `small` | `vehicle` | 1 | 6 | 6 | 1,086 | 27.419 / 28.047 | 4.216 / 5.159 | 7.549 / 8.870 |
| `small` | `stats` | 1 | 17 | 182 | 1,174 | 35.630 / 114.419 | 16.452 / 18.357 | 23.998 / 45.619 |
| `small` | `timeline50` | 1 | 57 | 106 | 27,167 | 53.202 / 84.768 | 30.136 / 33.621 | 51.385 / 61.038 |
| `small` | `timeline10` | 1 | 17 | 26 | 5,734 | 29.726 / 37.206 | 9.673 / 10.571 | 17.081 / 24.632 |
| `small` | `garage` | 1 | 3 | 3 | 924 | 12.342 / 14.803 | 2.486 / 2.983 | 3.790 / 4.081 |
| `small` | `active` | 1 | 3 | 3 | 605 | 11.928 / 12.775 | 2.484 / 3.541 | 4.321 / 5.259 |
| `small` | `expiring` | 1 | 3 | 3 | 605 | 12.577 / 19.816 | 2.840 / 4.620 | 4.620 / 5.692 |
| `small` | `recent` | 1 | 10 | 15 | 1,014 | 24.908 / 26.544 | 6.301 / 7.142 | 11.308 / 12.134 |
| `small` | `due` | 1 | 16 | 24 | 438 | 38.947 / 43.452 | 10.895 / 16.283 | 14.788 / 17.582 |
| `small` | `fuel` | 1 | 6 | 38 | 9,551 | 20.672 / 23.126 | 5.786 / 7.346 | 8.003 / 10.188 |
| `small` | `stations` | 1 | 4 | 4 | 146 | 15.995 / 17.154 | 4.907 / 7.332 | 5.106 / 5.617 |
| `small` | `seasonal` | 1 | 2 | 2 | 2,154 | 11.181 / 10.071 | 1.975 / 2.749 | 3.252 / 4.138 |
| `large` | `vehicle` | 1 | 6 | 6 | 1,090 | 30.187 / 29.621 | 4.963 / 6.419 | 7.124 / 9.083 |
| `large` | `stats` | 1 | 17 | 1,076 | 1,195 | 51.118 / 62.120 | 27.889 / 36.348 | 40.128 / 44.415 |
| `large` | `timeline50` | 1 | 57 | 106 | 27,392 | 55.235 / 79.380 | 35.125 / 50.674 | 49.925 / 74.934 |
| `large` | `timeline10` | 1 | 17 | 26 | 5,772 | 35.415 / 33.862 | 11.506 / 15.179 | 15.678 / 19.021 |
| `large` | `garage` | 1 | 3 | 12 | 9,052 | 14.447 / 20.146 | 3.507 / 4.659 | 6.037 / 7.964 |
| `large` | `active` | 1 | 3 | 12 | 5,927 | 13.743 / 14.833 | 3.757 / 5.066 | 5.692 / 7.690 |
| `large` | `expiring` | 1 | 3 | 8 | 3,557 | 14.647 / 15.800 | 4.578 / 11.023 | 5.536 / 6.668 |
| `large` | `recent` | 1 | 10 | 28 | 1,037 | 25.392 / 39.414 | 10.632 / 13.440 | 16.155 / 20.930 |
| `large` | `due` | 1 | 16 | 1,706 | 2,803 | 66.587 / 236.896 | 38.761 / 111.264 | 150.984 / 352.435 |
| `large` | `fuel` | 1 | 6 | 1,703 | 16,478 | 37.973 / 146.630 | 21.865 / 27.556 | 110.657 / 131.182 |
| `large` | `stations` | 1 | 4 | 4 | 148 | 20.398 / 69.374 | 8.815 / 11.116 | 28.700 / 35.717 |
| `large` | `seasonal` | 1 | 2 | 2 | 2,154 | 11.871 / 28.888 | 2.157 / 2.941 | 10.012 / 15.222 |

### Dedicated fixtures

| Profile | Case | GETs | SQL | Rows | JSON bytes | Cold 1 / 2 | Warm 1 median / p95 | Warm 2 median / p95 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `timeline` | `timeline50` | 1 | 57 | 105 | 27,115 | 159.169 / 205.320 | 53.989 / 85.062 | 65.682 / 77.313 |
| `timeline` | `timeline10` | 1 | 17 | 25 | 5,536 | 56.016 / 49.109 | 16.878 / 23.721 | 20.130 / 23.301 |
| `policies` | `active` | 1 | 3 | 12 | 5,929 | 21.149 / 16.095 | 3.582 / 3.898 | 5.322 / 5.860 |
| `policies` | `expiring` | 1 | 3 | 8 | 3,557 | 17.514 / 15.163 | 3.595 / 4.564 | 5.725 / 6.300 |
| `ledger` | `stats` | 1 | 17 | 1,089 | 1,195 | 65.999 / 86.322 | 28.836 / 38.986 | 39.778 / 52.120 |
| `fuel_frequent` | `fuel` | 1 | 6 | 10,023 | 10,624 | 204.448 / 144.840 | 76.906 / 87.533 | 127.823 / 142.075 |
| `fuel_distant` | `fuel` | 1 | 6 | 10,023 | 10,621 | 91.832 / 132.270 | 70.791 / 95.670 | 118.376 / 140.214 |

### Repeatability and limits

Both full runs had zero failed samples. The initial runner returned exit code 143 after pytest passed during database shutdown. The runner now starts the disposable database in detached mode. The tables use the full rerun that returned zero after cleanup. All 78 SQL and result-row medians matched between the two runs. JSON medians differed by at most nine bytes. We independently recomputed each warm median and p95 from the raw observations and checked the parallel group totals against their individual endpoints.

Timing varied even with the same data and query counts. For example, the large garage's single-client recommendation p95 went from 823.851 to 319.705 ms. With two clients it went from 1,348.043 to 1,428.802 ms. The dashboard due feed exceeded 300 ms at two clients in both runs (368.736 and 352.435 ms). Retest changes on the same machine under controlled load before attributing timing differences to code. Browser measurements belong to B03.
