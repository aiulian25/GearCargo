# R01 performance release verification

**Nine of ten proposed budgets passed in the lab.** Mobile layout stability missed its target. The dashboard moved when the price panel replaced its placeholder in both builds. The release check is complete. The [R01-CLS follow-up](#r01-cls-verification) subsequently passed. No target was relaxed.

The ten-car phone dashboard transferred 93% fewer page bytes on a clean start. The first usable car link still took 405 ms longer. The two results describe different points in the same visit. Review the regressions before approving a rollout.

## What ran

GearCargo 1.14.0 on base `c16b976d6b8c69cd6e72839d8861076f162558b3`. The [API baseline](../../API_BASELINES.md) and [browser baseline](../../BROWSER_BASELINES.md) are the original B02 and B03 runs. R01 used the working tree through P09-B, including the intervening attachment export work. The builds share a base Git ID. The saved B03 entry is `index-BEgVp8bN.js` and the new entry is `index-bmBup4s0.js`. The worker SHA-256 digests start with `f177119a7cbe5e98` and `f29b49864bcb424e` respectively.

- [B01 data](../../PERFORMANCE_GARAGES.md) used seed 20260615, business date 2026-06-15, fixed exchange rates, synthetic receipts, photos, policies, archived and unrelated vehicles. Small has one active car and 100 entries. Large has ten and 10,000. Separate profiles cover 200 mixed entries, ten policies, a 1,001-entry ledger and two histories of 10,000 fills each.
- The same Linux host ran both sets of tests on an Intel i7-10750H with 12 logical CPUs. The [API runner](../../../scripts/benchmark-api.sh) used Python 3.12.16, Flask 3.1.3, SQLAlchemy 2.1.9, psycopg2 2.9.13, pytest 8.4.2 and PostgreSQL 16.16. Both runs used the same local image ID `sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93`. The isolated database used a private socket, temporary storage and no network.
- The [browser runner](../../../scripts/benchmark-browser.sh) used the production PWA, Node 22.23.2, Vite 7.3.8, Playwright 1.62.1 and Chromium 151.0.7922.34. As in B03, the local browser fixture uses disposable SQLite and local price responses. PostgreSQL timings are separate. No live services, physical phones, end-user telemetry or deployment were involved.
- The timed API, browser and paired UI runs ran in sequence before the functional suites. No latency threshold runs in CI. The machine was shared, and results include host variation. Histories and builds were measured at different times. Three browser trials per cell make the most extreme observations particularly sensitive to noise.

## API results

Each pair is **one / two clients**, in ms. The first wave follows disposal of the connection pool and SQL compilation cache. Database and OS caches may be warm. After four additional warm-up waves, the nearest-rank p95 uses 100 observations per case and load, including both clients at the higher load. The 59 cases yielded **11,800 warm samples** with no failed cold, warm-up or timed results. A combined sample may contain multiple GETs. Data checks include owner-visible IDs, ordering, dates, totals, page lengths and field sets.

| Read | Small B02 p95 | Small R01 p95 | Large B02 p95 | Large R01 p95 |
| --- | ---: | ---: | ---: | ---: |
| Vehicle | 5.2 / 8.9 | 6.3 / 8.0 | 6.4 / 9.1 | 8.0 / 16.8 |
| Stats | 18.4 / 45.6 | 10.3 / 16.7 | 36.3 / 44.4 | 25.8 / 40.0 |
| Preview, original 50-entry timeline → 10 projected entries | 33.6 / 61.0 | 3.2 / 6.8 | 50.7 / 74.9 | 5.1 / 14.3 |
| Complete vehicle request group | 57.2 / 125.9 | 17.8 / 40.1 | 81.9 / 361.7 | 86.8 / 67.0 |
| Full 50-entry timeline | 33.6 / 61.0 | 14.2 / 21.4 | 50.7 / 74.9 | 21.6 / 30.4 |
| Garage | 3.0 / 4.1 | 5.4 / 4.8 | 4.7 / 8.0 | 5.7 / 15.5 |
| Active policies | 3.5 / 5.3 | — | 5.1 / 7.7 | — |
| Expiring policies | 4.6 / 5.7 | — | 11.0 / 6.7 | — |
| Grouped insurance badges | — | 3.9 / 4.9 | — | 4.8 / 10.9 |
| Recent transactions | 7.1 / 12.1 | 7.2 / 13.0 | 13.4 / 20.9 | 16.2 / 27.2 |
| Due | 16.3 / 17.6 | 13.1 / 21.3 | 111.3 / 352.4 | 135.4 / 226.4 |
| Complete dashboard request group | 28.2 / 63.3 | 26.6 / 67.7 | 116.1 / 485.8 | 157.8 / 242.7 |
| Complete checklist request group | 29.0 / 37.3 | 11.6 / 24.7 | 319.7 / 1,428.8 | 26.4 / 42.1 |

All individual vehicle reads passed 250 ms. All four dashboard reads passed 300 ms. Dashboard core GETs fell from five to **four**. Clean online dashboard visits also used two price reads, two session reads and one version read. Checklist GETs fell from 3 and 12 to **two** on both sizes. Both the page and the proxy counted these requests. The checklist group on large went from 175 SQL statements and 10,780 rows to 9 and 42. Combined groups measure elapsed time for the actual parallel or sequential calls. They exclude external prices and login.

The standalone 200-entry mixed fixture used **eight entry SELECTs** including count, page and all six subtypes, down from 52. The route used 13 statements including identity, ownership and insurance, down from 57 at 50 entries. Rows returned stayed at 105 and warm p95 went from 85.1 / 77.3 to 21.5 / 24.0 ms. The 10- and 200-row requests also used 13 statements. [Serializer and budget tests](../../../backend/tests/test_list_query_count.py) and [pagination tests](../../../backend/tests/test_timeline_pagination.py) checked tied dates, linked documents, entry order, no duplicates, policies once on mixed page one, independent policy pagination and a policy read failure. The 1,001-entry ledger stats p95 was 26.5 / 34.8 ms.

### Fuel history

| 20 of 10,000 fills | Status rows | Total rows to Python | Peak Python KiB | Warm p95 ms B02 → R01 |
| --- | ---: | ---: | ---: | ---: |
| Frequent full tanks | 10,000 → 21 | 10,023 → 44 | 4,428.0 → 260.5 | 87.5 / 142.1 → 36.8 / 46.6 |
| Only first and last full | 10,000 → 10,000 | 10,023 → 10,023 | 4,427.6 → 4,101.7 | 95.7 / 140.2 → 144.6 / 212.2 |

Both histories passed the 300 ms target. Each version used six SQL statements per request. Returned rows count driver results. The distant case still has to find the first usable full tank and walk the full interval, as shown in [P04-B's plans](../../../PERFORMANCE_AND_FEATURE_ROADMAP.md#p04-b--read-only-the-measurement-window-needed-by-a-page). The timing change alone cannot separate lookup cost from host variation. [P04-C](../p04c/README.md) later profiled that interval and retained P04-B.

Memory was a separate paired test on the R01 route. It alternated the original `c16b976` status reader with the current reader, adapting the original input to vehicle IDs. After one warm-up per reader, collect garbage, start `tracemalloc`, call [request_once](../../../backend/tests/benchmark_api.py) for the first vehicle page, sample peak allocation and stop tracing. The table shows the median of nine requests per reader. Responses matched byte for byte within each fixture. These are Python allocations, excluding database memory and native allocations. B02 did not capture process memory.

## Browser results

Desktop used 1440 × 900 at 1×. Phone used 390 × 844 at 2× with touch, 4× slower page CPU, 40 ms added latency and shared 1.5 MB/s down and 0.5 MB/s up. Each garage and device ran three fresh profiles, three online restarts, three offline restarts with the server stopped and three separate clean launches with a price 503. Each release has 216 action samples. Timings below are medians in ms unless labelled otherwise.

| Garage and device | Clean first car | Clean dashboard complete | Returning first car | Returning complete | Offline first car | Price outage first car |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Small desktop | 296 → 471 | 319 → 492 | 321 → 462 | 348 → 474 | 237 → 406 | 281 → 559 |
| Small phone | 1,966 → 1,362 | 2,175 → 1,398 | 1,128 → 1,132 | 1,192 → 1,150 | 754 → 990 | 1,164 → 1,530 |
| Large desktop | 287 → 481 | 415 → 507 | 281 → 656 | 455 → 679 | 225 → 432 | 272 → 438 |
| Large phone | 1,195 → 1,600 | 10,754 → 1,633 | 980 → 1,619 | 10,540 → 1,747 | 708 → 1,060 | 1,183 → 1,441 |

“Complete” requires the car names, badges, due items, five recent transactions and decoded visible photos. B03 fetched all photos. The new phone view decoded five of ten before scrolling and deferred five. The new desktop decoded all ten. The first car remained usable on all 12 offline restarts with zero proxy requests. Large offline phone visits had five cached photos and five unavailable. An outage displayed the price error and left the core garage available.

| Clean visit | App requests | App body bytes | Worker install ms |
| --- | ---: | ---: | ---: |
| Small desktop | 25 → 26 | 738,998 → 654,331 | 648 → 1,015 |
| Small phone | 25 → 26 | 738,997 → 654,330 | 8,083 → 5,414 |
| Large desktop | 34 → 35 | 14,868,962 → 1,483,361 | 598 → 1,283 |
| Large phone | 34 → 30 | 14,868,960 → 1,023,821 | 16,380 → 5,859 |

Cold dashboard JavaScript transferred **303,273 → 224,423 bytes** in six → eight foreground scripts. Worker install traffic fell from 111 → 95 requests and **2,904,862 → 1,335,833 bytes**, with 117 → 103 unique precache keys. App and worker body sizes are measured separately at the proxy after encoding. The worker downloads lazy chunks for offline use. Returning visits can still check the worker for updates.

### Web Vitals

The [visit observer](../../../frontend/browser-tests/performanceVitals.mjs) collected navigation paint candidates, unexpected layout shifts and Event Timing durations grouped by interaction. CLS uses the largest five-second window with gaps under one second. INP drops one slow interaction per 50 and uses 16 ms as an upper bound for missing fast events. Each interactive B03-style journey had nine interactions. Values are nearest-rank p75 across 24 visits per device for LCP and CLS, and the 12 interactive visits for INP. The original B03 run had no Web Vitals, so it supplies no comparable p75.

| Device | LCP ≤ 2,500 ms | INP ≤ 200 ms | CLS ≤ 0.10 | Clean / returning / offline / outage CLS |
| --- | ---: | ---: | ---: | ---: |
| Desktop | 744 | 56 | 0.0416 | 0.0416 / 0.0416 / 0.0416 / 0.0424 |
| Phone | 1,728 | 80 | **0.1328** | 0.1316 / 0.1306 / 0.1306 / 0.2787 |

**R01-CLS · Completed and verified.** In the original paired runs the phone price wrapper moved from y=201 to 73 and the garage heading from y=249 to 379. The resulting shift alone scored 0.1292. The figures above preserve those original results. The follow-up below uses a new baseline and the same 0.10 target.

### R01-CLS verification

The original release used shorter placeholders for prices and a different layout during loading. Subsequent dashboard customisation work changed the starting point. On the working tree through P04-C, the overall phone p75 already passed. The price outage still moved the garage up 181 CSS pixels when the vehicle list arrived first. This reproduced on all three ten-car phone trials with CLS 0.1365. In the one-car trials the error arrived before the garage became visible.

The [dashboard layout](../../../frontend/src/components/dashboard/DashboardLayout.jsx) keeps independent widgets mounted with consistent spacing. The [price panel and garage](../../../frontend/src/pages/Dashboard.jsx) use responsive minimum sizes and the same grid during loading and display. After a failed price lookup, [Retry and Dismiss](../../../frontend/src/components/ui/ServiceUnavailable.jsx) occupy the reserved space and use inline icons. The first vehicle link is available as soon as the vehicle list arrives. Showing feeds below the garage waits for the row count. Their requests still run in parallel.

**Method.** Same Linux host, browser, tools, seed, throttling and fixtures as R01. Both local production builds used base `c16b976` through P04-C. The dashboard chunk grew from `Dashboard-CMSSgQIq.js` (18.12 kB gzip) to `Dashboard-DBBFcb3p.js` (18.34 kB). [Visit data](cls-visits.csv) covers 48 visits per build. The immediate baseline stopped after the dashboard settled. The final build included all eight online steps and the same offline and outage checks, with 216 timed steps in total. First-car timing ends at the first usable vehicle link in both runs. These are separate lab runs with three trials per garage and phase. Small timing differences can reflect host variation.

| Session | Phone p75 CLS before → after | Phone median first car, ms | Desktop p75 CLS before → after | Desktop median first car, ms |
| --- | ---: | ---: | ---: | ---: |
| Clean | 0.0036 → 0.0013 | 1,306 → 1,189 | 0.0002 → 0.0002 | 319 → 274 |
| Returning | 0.0015 → 0.0012 | 1,241 → 1,064 | 0.0000 → 0.0000 | 314 → 278 |
| Offline | 0.0015 → 0.0012 | 975 → 791 | 0.0002 → 0.0000 | 264 → 240 |
| Price outage | 0.1365 → 0.0000 | 1,406 → 1,313 | 0.0026 → 0.0000 | 301 → 283 |
| All 24 per device | **0.0025 → 0.0012** | **1,252 → 1,142** | **0.0002 → 0.0002** | **301 → 269** |

All final visits met the 0.10 CLS target. The highest phone score was 0.0237 in a ten-car returning visit, after the first vehicle interaction. The highest desktop score was 0.0002. The final phone p75 was 1,488 ms for LCP and 64 ms for INP. Desktop p75 was 356 ms and 32 ms. The online dashboard still made four core reads. All offline restarts used the installed worker with zero proxy traffic.

**First link.** On the ten-car phone the clean median went from 1,253 to 1,315 ms in the first three trials. Six extra pairs alternated which build ran first on the same host, using a fresh profile per visit. The two medians were 1,201.8 → 1,148.4 ms, with a median paired difference of -64.6 ms. Paired first-link measurements in milliseconds (before → after) were 1210.7 → 1133.7 · 1173.4 → 1134.1 · 1191.9 → 1223.9 · 1483.1 → 1357 · 1317.4 → 1156.2 · 1192.8 → 1140.6. These checks measure variation and do not establish a general speedup. The controlled browser test separately proves the link is available while the price response is held.

**Delayed responses.** The [browser regression](../../../frontend/browser-tests/dashboardStability.mjs) checked each response order at 320, 360, 390, 768 and 1,440 CSS pixels, including Spanish, Romanian and English. It held the vehicle list or prices, released all three trends late and exercised a 503 followed by keyboard retry. All ten cases kept the same garage heading and grid positions. On the 390 px phone the panel stayed 282 px tall and the grid started at y=487. The check compares geometry directly because CLS can ignore shifts after a key press.

**Earlier failures.** The [component test](../../../frontend/src/__tests__/dashboardRequests.test.jsx) failed on the original dashboard because the price control was missing during vehicle loading. The first browser draft moved the heading on a narrow Spanish display. A later delayed-history case revealed an 8 px shift on tablets. An intermediate build also moved feed placeholders below a ten-car garage, raising desktop p75 to 0.0871. The final version accommodates the translated update time and two-line trend labels and shows those feeds once the garage size is known.

**Replay and rollback.** Follow the [browser setup](../../BROWSER_BASELINES.md#dashboard-layout-stability-r01-cls). Run `R01_CLS_ONLY=1 bash scripts/benchmark-browser.sh` for the controlled transitions and `B03_REPEATS=3 bash scripts/benchmark-browser.sh` for the full journeys. No changes to APIs, account preferences, offline storage, data access or migrations. Roll back by redeploying the previous complete frontend and matching service worker together. Do not clear site data.

### Actions and search

| Clean visit | Vehicle actions | Populated fuel form | First seasonal control¹ | Final checklist alerts | Current search result¹ |
| --- | ---: | ---: | ---: | ---: | ---: |
| Small desktop | 111 → 131 | 75 → 120 | 98 → 81 | 82 → 82 | 341 → 329 |
| Small phone | 420 → 251 | 392 → 236 | 380 → 208 | 364 → 168 | 386 → 396 |
| Large desktop | 105 → 126 | 87 → 137 | 414 → 49 | 415 → 116 | 344 → 343 |
| Large phone | 241 → 308 | 245 → 258 | 1,214 → 163 | 1,015 → 251 | 403 → 397 |

¹ B03's first checklist milestone accepts either a recommendation or a seasonal control. For the specific seasonal milestone and search, both production clients ran separately against the same restored R01 fixture. One check per layout and build timed the navigation click to the first visible seasonal button. These and the final alert medians come from different visits. The old client displayed services only. R01 verified four seasonal sections, one service alert per car and one or eight insurance alerts. For search, open with Ctrl+K, type `Car 01` 35 ms apart and measure from the final input to the first animation frame with the correct result. Discard one warm-up, then take five samples. Each produced one request and one matching vehicle. The 300 ms debounce is included. The old default included documents and the new quick default omits them. See [P09-B](../../../PERFORMANCE_AND_FEATURE_ROADMAP.md#p09-b--offer-explicit-search-of-large-document-archives) for explicit document searches.

### Receipt save and upgrade

| Device | 1 MiB durable acknowledgement p95 | R01 form closed p95 | R01 server link p95 |
| --- | ---: | ---: | ---: |
| Desktop | 36.6 → 166.5 ms | 228.5 ms | 674.6 ms |
| Phone | 100.5 → 106.4 ms | 197.1 ms | 756.2 ms |

Each device contributed 12 saves across both garages and clean and returning visits. With 12 samples p95 is the maximum. Both passed 300 ms. The proxy timed the successful attachment PUT separately from the local transaction. The original traces lack a click-relative link time. Selection uploads the PNG before Save and cost 2,885 → 3,332 ms on the clean large phone. The Save step grew from 12 to 14–15 requests including replay and confirmation refreshes. Each saved note and exact receipt size was checked against stored state.

The [upgrade runner](../../../frontend/browser-tests/performanceUpgrade.mjs) kept the same origin, account, browser profile and current backend through B03 → R01 → B03. All eight transitions passed across both sizes and layouts. Each client navigated, edited fuel, loaded checklists and saved an online receipt. With a replacement worker installed, the active form saved offline. After activation and a full browser restart, **one pending edit, one 1 MiB receipt and zero paused items** survived. Reconnection produced exactly one edit, one upload and one link. Original bytes matched and all queues were empty. On each first upgrade offline, the old cache lacked badges. The garage showed an unavailable notice and Retry restored insurance online. The check sent the worker activation message directly. It did not exercise the update button or change backend versions.

### Other regressions to watch

- **R01-START** — Desktop first car, install and offline reopen slowed despite fewer bytes. Large phone first car, action readiness and timeline also slowed. The [action traces](browser.csv) show the spread in script time and arrival times. Additional chunks and changed photo loading are observable, but the timing change cannot be attributed to one cause from these runs. Interleave builds on a quiet host and trace main-thread startup and first-card rendering before choosing a fix.
- **R01-READ** — The large one-client dashboard group rose 116.1 → 157.8 ms. Due still returns 1,706 of 1,758 rows. The large one-client vehicle group rose 81.9 → 86.8 ms and small fuel group 14.0 → 19.6 ms. Recheck the [ordered samples](api-traces.csv) and profile due before increasing data volume. [P04-C](../p04c/README.md) covered the distant-anchor read.
- **R01-SAVE** — Check desktop upload and acknowledgement tails on a quiet host with the same PNG. Separate selection, local transaction, background link and confirmation refreshes. Preserve durable acknowledgement even if the network is slow.

## Verification and replay

[CI](../../../.github/workflows/ci.yml) runs the [SQL ceilings](../../../backend/tests/test_performance_release.py) on both engines, the [dashboard](../../../frontend/src/__tests__/dashboardInsurance.test.jsx) and [checklist](../../../frontend/src/__tests__/checklistsIndependent.test.jsx) request assertions for one and ten vehicles, and [production asset checks](../../../frontend/browser-tests/releaseManifest.test.mjs) after the build. They count real API wrapper calls, validate returned data and check offline shell assets, launch images, locales and deferred PDF code. The browser replay separately compares page and network reads.

The focused suites passed 137 tests on SQLite and the same 137 on PostgreSQL, plus two PostgreSQL memory comparisons. The API run passed 13 tests including all seven profiles. The frontend passed 1,106 tests and 16 Node checks. Both production and CI-style builds passed. Lint reported 33 existing warnings and no errors. The existing CSS optimization warning remains. Negative manifest checks rejected a precached splash, missing offline CSS, missing launch link and eager PDF import in temporary copies.

Early comparison runs counted a checklist button as a search result. Upgrade runs also encountered worker registration changes during reload, a stale browser handle and a check that included due links in the recent feed. The corrected checks scoped the result selector, retained the waiting worker, re-read the active controller after reload and isolated the recent list. The complete comparison and both upgrade directions passed after those test corrections. No application code changed. Docker checks found no task containers, networks or volumes after either run. Browser profiles, disposable databases and sockets were removed. Logs were saved on the host.

Use the [B02 setup](../../API_BASELINES.md#reproduce-the-run) and [B03 setup](../../BROWSER_BASELINES.md) with a saved previous release including its worker. Run each separately from the repository root on the same host.

```sh
bash scripts/benchmark-api.sh
B03_REPEATS=3 bash scripts/benchmark-browser.sh
R01_UPGRADE_ONLY=1 GC_PREVIOUS_BUILD=/absolute/path/to/previous/dist bash scripts/benchmark-browser.sh
```

[API measurements](api.csv) include cold-wave medians, warm medians and p95, SQL counts, returned rows and raw JSON bytes for both builds. Compare original request groups with the R01 `_compact` cases. [API traces](api-traces.csv) preserve the warm timings in measurement order for slower groups and both fuel histories. [Browser measurements](browser.csv) cover every timed step and both builds. [Visit traces](visits.csv) preserve paint candidates, shift windows and interaction durations. [Paired observations](comparison.csv) include the extra seasonal, search and layout checks. Blank fields indicate an unmeasured or inapplicable value. The evidence omits bodies, signed media URLs, credentials and browser storage.

## Independent rollback

Deploy compatible reads before consumers. Retain the previous complete shell, worker and hashed assets, and keep the new server reads while installed clients still use them. Rebuild and publish an atomic frontend release for each client rollback. These are source-level options, with no new runtime switches. The round-trip check covered whole clients. It did not deploy every individual permutation.

| Change | Independent fallback and verification |
| --- | --- |
| P01-A / B | Restore the previous preview limit or prior panel loading order independently. Verify action availability and panel failures. |
| P01-C / D | Switch preview back to the ten-row timeline before retiring the projection. Revert subtype batching separately and rerun pagination and serializer parity. |
| P02-A / B / C | Restore the previous loading order independently. For grouped-read rollback, restore the per-car loop first, retain the endpoint for installed clients and check seasonal writes. |
| P03-A / B | Restore the two policy reads before retiring badges. Check expiry dates and uncached offline notices. |
| P03-C / D | Switch image consumers back to originals independently. Stop backfill and follow [thumbnail rollback](../../DELETION_RECOVERY.md#vehicle-thumbnail-backfill). Preserve original files. |
| P04-A / B | Keep the reference tests. Restore full-history status derivation with the original caller contract or an adapter for page entries. Compare exact page and expense statuses. |
| P05-A / B / C | Restore splash precaching, eager translation loading or eager PDF loading separately. Rebuild the worker each time. Verify offline language switching, launch icons and PDF generation. |
| P06-A / B | Roll back the status display independently. To revert acknowledgement scheduling, redeploy the compatible worker and shell together. Preserve operation keys, account binding and receipt stores. Reconnect and verify one link per draft. Never clear site data as a rollback step. |
| P07-A / B / C | Switch individual header callers to full reads, or restore sequential form loading independently. Keep header support until clients have updated. Verify the record revision and units before saving. |
| P08-A / B | Restore the earlier rate reader separately from the three period queries. Verify stale and missing rates, totals, dates and rounding with the original fixtures. |
| P09-A / B | Restore full search as default before retiring quick scope. Keep cancellation and latest-result checks when reverting scope. If reverting request handling, retest reverse-order replies and closing the dialog. |
