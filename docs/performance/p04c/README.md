# P04-C · Fuel measurement status

**Keep the P04-B windowed read.** The slowest warm p95 was **142 ms** against a **300 ms** target. Storing the status reduced that to 31 ms, but a distant-history edit took an extra 532 ms, and an older writer could leave a missing status that the current repair command would miss. The experiment stays in tests. There is no application change, schema migration or backfill to deploy.

[Roadmap](../../../PERFORMANCE_AND_FEATURE_ROADMAP.md#p04-c--decide-whether-to-persist-measurement-status) · [Ordered samples](samples.csv) · [Benchmark](../../../backend/tests/benchmark_fuel_status.py) · [Prototype](../../../backend/tests/fuel_status_prototype.py)

## Reading 20 of 10,000 fills

The [B01 fixtures](../../../backend/tests/performance_garages.py) use one vehicle each. Frequent history has a full tank on the first fill and every other fill starting with the second. Distant history has full tanks only at the first and last fills. The request is the first page of `GET /api/fuel` filtered to that vehicle. All times are milliseconds.

| Full tanks | Clients | Window median | Window p95 | Stored median | Stored p95 | p95 saved |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Frequent | 1 | 13.398 | 15.592 | 9.364 | 10.365 | 5.227 |
| Frequent | 2 | 19.887 | 22.466 | 11.913 | 17.406 | 5.060 |
| Distant | 1 | 73.204 | 83.648 | 8.993 | 12.321 | 71.327 |
| Distant | 2 | 120.817 | 141.991 | 19.000 | 30.775 | 111.216 |

Each request used six SQL statements including one status query. Both versions returned 10,622 bytes for frequent history and 10,619 for distant history. Driver rows include all statements. The plan times below come from a separate single-client replay of the status query with `EXPLAIN (ANALYZE, BUFFERS)` and exclude Python processing.

| Full tanks | Status rows, window → stored | Driver rows, window → stored | Status SQL execution, ms |
| --- | ---: | ---: | ---: |
| Frequent | 21 → 20 | 44 → 43 | 0.194 → 0.106 |
| Distant | 10,000 → 20 | 10,023 → 43 | 14.216 → 0.115 |

With frequent full tanks a backward index lookup finds a nearby starting point. With distant tanks the plan scanned 10,000 fills, rejected 9,998 partials in the anchor search and made 10,000 fuel lookups in the walk. The candidate reads the 20 requested statuses by key, retaining both entry and vehicle ownership checks. This removes substantial work for sparse history, even though the current route meets its target.

## Editing and rebuilding

Each edit changed the last odometer to zero or restored its original reading. This alternates between a regression and a measured fill. The writers alternated order across six pairs each. We excluded the first pair per writer, leaving ten timed `PUT /api/fuel/<id>` calls per writer and fixture. Each candidate edit changed exactly one stored status. The full rebuilds below each ran once on unchanged history and include commit. They show the cost of checking already correct rows.

| Full tanks | Median edit ms, window → stored | Edit SQL | Full rebuild ms, window → stored | Rebuild SQL | Initial status backfill ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Frequent | 14.783 → 15.556 | 17 → 18 | 1,183.199 → 1,465.650 | 42 → 82 | 1,701.082 |
| Distant | 1,660.359 → 2,191.898 | 56 → 96 | 1,490.481 → 1,953.993 | 42 → 82 | 1,671.091 |

The [production recalculator](../../../backend/app/services/fuel_efficiency.py) walks the affected intervals for the old and new positions. The test writer records results from that same walk in the caller's transaction. It skips the preceding full tank used to seed each interval and checks up to 256 statuses per statement. It writes only differences. A distant edit still needs 40 extra statements and took about 32% longer. **The existing 1.66 s distant edit remains a cost** even with P04-B.

The experimental table uses a fuel-entry primary key with cascading deletion and a 32-character status field. Each initial backfill used 83 statements. On each fresh PostgreSQL fixture after backfill, the table used 475,136 bytes and its index used 245,760 bytes. Total extra storage was **720,896 bytes (704 KiB) per 10,000 fills**, about 72 bytes per fill. P04-B needs no status storage. This estimate excludes WAL, replicas and subsequent growth. A different schema or batching strategy would need its own measurement.

## Correctness and recovery

The [P04-A reference](../../../backend/tests/fuel_status_reference.py) reads every fill in date and ID order per vehicle. It uses the same measurement rules as production and now includes fuel type so an unresolved electric entry resets the chain. This checks window selection and storage independently of pagination. The [efficiency-chain tests](../../../backend/tests/test_fuel_efficiency_chain.py) also check the calculation against expected values.

- The benchmark compared all 10,000 statuses per fixture on backfill, after each candidate edit and after rebuilding. Both readers returned identical decoded responses on pages 1 and 251, the latest individual fill and page 3 of filtered 2026 fuel expenses. Checks included revisions, requested IDs and status values.
- [Mutation tests](../../../backend/tests/test_fuel_status_prototype.py) cover all nine statuses, empty requests, mixed owners, tied dates, backdated edits, both affected intervals, deleting an anchor, splitting and merging a chain, electric review and undo. A failed move and a rebuild stopped after the first flushed batch both rolled back. Retrying restored parity. Tests also compare raw keys so a join cannot hide orphaned statuses.
- [Import tests](../../../backend/tests/test_fuel_status_imports.py) exercise CSV preview, an interrupted bulk import, retry and duplicate replay. Personal ZIP merge and replace tests inject failure before commit, check rollback, retry and replay. Restored rows derive their statuses from the source data. The portable backup contains no stored status.
- **Prototype limitation reproduced on both databases.** A simulated older writer inserted a partial fill without its status row. Distance and efficiency were correctly empty. The existing [unit rebuild command](../../../backend/app/services/unit_rebuild.py) completed preview and apply without filling the gap. The windowed reader still returned `partial`. A dedicated candidate rebuild restored parity. The production application has no such auxiliary table to maintain.

## Reproduce and interpret

Use the [B02 setup](../../API_BASELINES.md#reproduce-the-run) with the locked Python environment active and the local PostgreSQL 16 Alpine image. From the repository root run

```bash
RATELIMIT_ENABLED=false bash scripts/benchmark-api.sh --fuel-status
```

The [runner](../../../scripts/benchmark-api.sh) uses an isolated disposable PostgreSQL instance. It prints a host directory with logs, revision, image ID and `results/<profile>/`. The four reader JSON files per fixture contain phase summaries, warm samples and query plans. `costs.json` records the environment, edit samples, SQL counts, backfill, rebuilds and space. The ordinary B02 command remains available without the flag.

Measured on the working tree based on `c16b976` through F05-H, Linux, Intel i7-10750H with 12 logical CPUs, PostgreSQL 16.16, Python 3.12.16, Flask 3.1.3, SQLAlchemy 2.1.9 and psycopg2-binary 2.9.13. Both strategies used the same seeded data (20260615, reference date 2026-06-15) and analysed database. The side table was present during both read runs. The windowed writer skipped table maintenance.

The B02 harness times authenticated Flask requests, including response generation with identity encoding, on the same machine. It excludes network and browser time. Each cell starts with a separate cold wave and four warm-up waves, then 100 measured requests, either sequential or in 50 concurrent pairs. The windowed reader ran first with one client and second with two. The p95 is the 95th ordered warm sample. All 800 warm requests and all preliminary waves succeeded. These lab timings do not establish the frequency of distant fills or the production read-to-write ratio.

Revisit this decision if repeated representative measurements exceed the read target. A production candidate would need a repair path for missing and stale statuses, a fallback during mixed-version upgrades, and proof that overlapping edits and imports cannot leave inconsistent windows. The experiment used one writer at a time. A future migration would also need deletion and full-system backup/restore coverage, including rebuilding from older snapshots before enabling stored reads. Only personal ZIP restores were exercised here. The current release retains the existing API, schema, backups, privacy and offline behaviour. No rollback action is required.
