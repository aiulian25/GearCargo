# GearCargo browser baseline (B03)

This is the reference for [B03 in the performance roadmap](../PERFORMANCE_AND_FEATURE_ROADMAP.md#b03--capture-mobile-and-desktop-journeys). It measures the production frontend and its own installed service worker against the [B01 garages](PERFORMANCE_GARAGES.md). Use the [B02 measurements](API_BASELINES.md) for PostgreSQL query counts and isolated API latency.

## What to address first

- **Dashboard photos (P03)** — On the ten-car mobile profile the first vehicle link was available in 1.20 s, but the dashboard took 10.75 s to finish. All ten photos downloaded on every clean and returning ten-car run, adding 14,174,101 bytes per visit. At the configured download rate those files alone need at least 9.45 s. The returning mobile median was still 10.54 s. Compare thumbnail work against both the byte totals and control availability.
- **Offline photos** — All 12 offline restarts showed cached vehicle details, badges, due items and recent transactions without network access. The one-car photo appeared in five of six restarts. The ten-car garage showed zero or one photo on each restart. A plausible explanation is that later vehicle list reads can issue [new signed media URLs](../backend/app/utils/__init__.py) while the [private cache](../frontend/src/swPrivateCache.js) looks up the full request. These measurements establish the symptom only.
- **Startup (P05)** — The ten-car mobile median for service worker installation was 16.38 s, overlapping dashboard loading. Chromium stored 117 precache entries. Initial worker traffic accounted for another 111 network requests and 2,904,862 encoded bytes. The browser may already hold some files from the page load. Do not add installation time to dashboard time.
- **Checklists and receipts (P02 and P06)** — For the ten-car clean mobile session, the checklist made 12 requests and took 1.01 s to complete. Selecting a 1 MiB receipt and waiting for upload took 2.88 s. After Save, the local acknowledgement took 33.2 ms, while the vehicle controls returned after 634.8 ms. These timings describe distinct parts of the same workflow.
- **Timing variability** — The small garage ran first. Its clean mobile dashboard time ranged from 1.30 to 2.88 s. The larger garage showed a faster first link in these trials. Avoid drawing a causal conclusion about garage size from startup times alone. The request counts, photo bytes and repeated long waits for the ten-car photo set are more stable.

## Reproduce

Use Linux, Python 3.12 with the pinned [backend](../backend/requirements.txt) and [test](../backend/requirements-dev.txt) packages, Node 22 and the [frontend lock](../frontend/package-lock.json) installed with `npm ci`. Use a separate Playwright 1.62.1 installation with its matching full Chromium. The runner uses the [existing browser fixture conventions](OFFLINE_RECOVERY.md#validation). From the repository root, with the backend virtual environment active, run

```bash
# Set these to absolute paths if Playwright is installed outside the checkout.
export PLAYWRIGHT_MODULE=/path/to/node_modules/playwright/index.mjs
export GC_CHROMIUM=/path/to/chrome-linux64/chrome
bash scripts/benchmark-browser.sh
```

[The runner](../scripts/benchmark-browser.sh) prints a unique results directory under `/tmp`. Set `PYTHON` to select a specific interpreter. The default is three repetitions per case. Set `B03_REPEATS` to increase this number. The summary requires at least two. The runner builds into its own temporary directory with release metadata from the current checkout, leaving the developer's existing build alone. It uses [a private SQLite fixture](../backend/tests/browser_performance_fixture.py) on a Unix socket and a [loopback-only server](../frontend/browser-tests/performanceServer.mjs). No Docker services are required.

The output includes the build log, separate fixture and journey logs, and a directory for each garage with `settings.json`, `samples.jsonl` and a screenshot for every sample. Each trace has same-origin page request paths and network events with path, method, destination, status, relative start and end times, and encoded request and response body sizes. Query strings, headers, credentials and response bodies are omitted. Keep the result directory outside the container or copy it before temporary storage is cleared. Browser profiles, databases, temporary attachments and sockets are removed after use.

To validate saved results again, run `node frontend/browser-tests/performanceSummary.mjs /path/to/results`. The [summary generator](../frontend/browser-tests/performanceSummary.mjs) checks sample coverage, network totals, worker activation, local acknowledgements, offline traffic, expected errors and screenshot presence before writing `summary.md`. Run the [summary tests](../frontend/browser-tests/performanceSummary.test.mjs) with `node frontend/browser-tests/performanceSummary.test.mjs`.

### Dashboard layout stability (R01-CLS)

Run `R01_CLS_ONLY=1 bash scripts/benchmark-browser.sh` in the same environment.
The [stability check](../frontend/browser-tests/dashboardStability.mjs) holds
the vehicle and price responses separately, then delivers history with three
trends. It checks both arrival orders, a price outage, a keyboard retry and
the first vehicle link. The small fixture covers 320, 360, 390, 768 and 1,440
CSS pixels in Spanish, Romanian and English. The log records the price panel
height, garage heading position and grid position at each step. Screenshots
are in the run's `small` directory.

The check requires unchanged positions even after keyboard input, when
Chromium can exclude shifts from CLS. Use the full three-trial run above
to measure the 75th percentile across clean, returning, offline and outage
visits on both garages.

### Delayed receipt saves (P06-A)

Use the same environment as above. To include a comparison build, set `GC_PREVIOUS_BUILD` to the absolute path of its built frontend directory, including the service worker.

```bash
P06_TIMING_ONLY=1 P06_REPEATS=3 bash scripts/benchmark-browser.sh
```

[The timing check](../frontend/browser-tests/receiptTiming.mjs) runs on the ten-car mobile fixture. It alternates the order of the builds between repetitions. Each case starts with a fresh browser context, a restored garage and an active worker. It selects a PDF by extension with no MIME type to keep the original bytes local through Save. It checks the parent and matching Blob in IndexedDB at form close. In online cases the proxy holds each committed fuel response for five seconds, longer than the worker's three-second request timeout. The backlog case starts Save while an older write is already waiting on that response. The offline case disconnects after the form has loaded.

`large/timings.jsonl` records the Save click to worker acknowledgement and form removal in milliseconds for each build, repetition and case. Compare empty, backlog and offline at 1 MiB and report the 10 MiB online boundary separately. Use the ordinary B03 runs for the complete upload and link times. Delaying replies can cause retries and does not measure time to final attachment.

## Test conditions

- **Release** — GearCargo 1.14.0, base revision `c16b976d6b8c69cd6e72839d8861076f162558b3`, with the B01 fixture and B03 test code in the working tree. Node 22.23.2, Vite 7.3.8, Playwright 1.62.1, Chromium 151.0.7922.34, Python 3.12.16 and SQLite 3.54.1. The host ran Linux 7.0.0-56-generic on an Intel Core i7-10750H with 12 logical CPUs and 64,650,668 KiB of memory.
- **Data** — Seed `20260615` and fixed business date 15 June 2026. Small has one car and 100 entries. Large has ten cars and 10,000 entries. Both include photos, existing receipts, insurance, an archived car and an unrelated owner. The fixture disables Redis, scheduled jobs, OCR processing and external price lookups. It still stores real uploaded files, changes fuel notes and links the receipt to the intended fill. The proxy supplies fixed price data or an intentional HTTP 503. External hosts are blocked in Chromium, so web fonts and some icon glyphs can look different.
- **Devices** — Desktop uses a 1440 × 900 viewport, scale 1 and unthrottled loopback. Mobile uses a 390 × 844 viewport, scale 2, touch input and 4× page CPU slowdown. The proxy adds 40 ms per request and limits aggregate downloads to 1,500,000 bytes/s and uploads to 500,000 bytes/s across page and worker traffic. It delays whole bodies, a simplification of network streaming. Both profiles use English (UK), UTC and headless full Chromium.
- **Sessions** — For each device and garage, run three serial trials without discarded warm-ups. Each trial starts with a fresh browser profile, a restored database snapshot and an authenticated cookie set outside timing. After the clean journey, close Chromium entirely and relaunch the same profile online for the returning journey, retaining the first edit and receipt. Then close the proxy, restart Chromium offline with the same profile and open the dashboard. Finally run a clean profile on a restored snapshot with the optional price lookup unavailable. Each outage must show the price error and a usable garage.
- **Offline** — The runner requires an offline browser, a service-worker navigation response, the expected cached account content and zero proxy traffic. Chromium can replace the initial blank renderer on navigation, so the runner reapplies offline status at document commit. Photo counts are recorded independently. No fallback HTML or data is injected into the app.

## Timing and request boundaries

The [browser driver](../frontend/browser-tests/performance.mjs) uses navigation start for the dashboard, the actual DOM click for taps and the start of file selection for the upload. Usability and final content are observed by [the journey checks](../frontend/browser-tests/performanceJourneys.mjs). They are application-specific milestones. Automation and polling introduce some delay. A dashboard can be usable while installation is still running. Later actions start after the page and worker have settled.

Since [P03-B](../PERFORMANCE_AND_FEATURE_ROADMAP.md#p03-b--replace-both-dashboard-policy-downloads), each new dashboard sample records `coreReads` in `samples.jsonl`. The driver requires one page request each for the garage, insurance badges, recent transactions and due items. It also checks the four GETs at the proxy online and zero proxy traffic offline. Duplicate requests and either full policy list fail the run. Startup and optional fuel-price requests remain in the traces. The tables below preserve the original five-read dashboard, and saved B03 runs still work with the summary generator.

Since [P03-D](../PERFORMANCE_AND_FEATURE_ROADMAP.md#p03-d--serve-appropriately-sized-images-on-each-screen), the fixture generates both thumbnail sizes before measurement. Use this same fixture and driver for both builds. The original measurements below waited for every photo in the garage. New runs wait for the first photo, all visible photos and any other eager images online. A later card can remain unloaded only if its image is lazy and outside the viewport. A browser may fetch nearby offscreen images before the user scrolls.

For runs with `lazyPhotos` in `settings.json`, the summary also reports decoded, deferred and unavailable photos after pending requests settle, plus the vehicle image bytes included in dashboard traffic. The corresponding sample fields are `photos`, `deferredPhotos` and `unavailablePhotos`. Only an offscreen image without a request counts as deferred. An unavailable image is a failure online. Offline the icon can take its place. Measure scrolling separately to distinguish initial transfer from the cost of seeing all ten photos.

Since [P02-C](../PERFORMANCE_AND_FEATURE_ROADMAP.md#p02-c--replace-the-sequential-per-vehicle-loop), the driver records `coreReads` for Checklists too. Both garages must request seasonal progress and grouped recommendations exactly once each in the page and at the proxy. Any vehicle list or per-car statistics read fails the run. The original measurements below predate the grouped read and the insurance alerts.

| Action | Usable milestone | Final milestone |
| --- | --- | --- |
| Dashboard | First vehicle link with heading | Expected vehicle names, insurance badges, first and visible images, due list and five recent transactions. Online images in view must decode. |
| Vehicle | Add fuel link | Correct car, photo, nonzero fuel cost and ten visible activity rows |
| Timeline | Edit link for the latest fuel record | At least 50 edit links on page one |
| Edit fuel | Litres input | Station, notes, litres, mileage and cost populated |
| Save fuel | Add fuel link after navigation | Vehicle content complete, then notes verified in the database |
| Checklists | First recommendation link or seasonal control | Four seasonal sections, today's service for every car, then the insurance expiries for the next 60 days (one small, eight large) |
| Select receipt | 1 MiB file shown | Upload response contains the new attachment ID |
| Save receipt | Add fuel link after navigation | Vehicle content complete. The driver separately waits for the attachment link response and verifies the notes, one new link and exact stored file size. |

The receipt test observes the worker's successful `SAVE_RECEIPT_EXPENSE` reply on its real message channel. The file upload starts at selection, before the user presses Save. Reopening the populated form for this test and reading the fixture state are outside the measured steps.

Since [P06-A](../PERFORMANCE_AND_FEATURE_ROADMAP.md#p06-a--acknowledge-the-committed-local-transaction), runs with `receiptTimings` in `settings.json` report three times from the Save click. The worker acknowledges durable storage (`ackMs`) before the fuel form leaves the DOM (`closedMs`). The proxy records when it finishes sending the successful link response for that exact attachment (`linkMs`). The link may finish after the vehicle screen loads. The driver waits up to ten seconds for it outside the UI timers and includes replay requests in the Save totals. The original measurements below include only the acknowledgement and vehicle page timings.

Since [P06-B](../PERFORMANCE_AND_FEATURE_ROADMAP.md#p06-b--show-receipt-progress-and-recovery-across-forms), the browser also checks for the **Synced** indicator after a successful link. The Save request totals include any reads that refresh the open vehicle's mileage, statistics and recent activity after the server confirms the fuel edit. Earlier runs could display the vehicle before that edit was visible.

The driver samples Chromium's `Performance.getMetrics` counter `ScriptDuration` from just before dispatch to final content. This includes page execution and test probes, excludes worker execution and may include scrolling before clicks. It also records `ServiceWorker.workerVersionUpdated` transitions and counts actual Workbox precache entries. The proxy counts encoded body bytes without HTTP headers, TLS or packet overhead. Text assets use gzip. The proxy separates the worker script and destination-less static precache requests from page traffic. Page request paths include cache hits and must not be added to proxy counts. Screenshots and settling waits follow the timed milestones. Compare runs with the same settings and machine. Three observations provide a range for planning and cannot establish a field p95 or Core Web Vitals.

## Browser measurements

216 samples in Chrome/151.0.7922.34, with 3 observations per case. Cells show the median (minimum–maximum) or a single value when all observations agree. Times are in milliseconds. JavaScript covers main-thread script execution through final content. Requests and encoded body bytes count network traffic at the local proxy. Worker traffic is reported separately.

### Small garage on desktop

| Session | Action | Usable ms | Final ms | JS ms | Requests | Down bytes | Up bytes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| clean | Dashboard | 295.6 (276.2–296.4) | 318.5 (304.2–336.2) | 126.1 (111.5–136.3) | 25 | 738,998 (738,997–738,999) | 0 |
| clean | Vehicle | 110.9 (105.8–136.1) | 115.2 (113.3–139.7) | 21.3 (20.5–23.9) | 4 | 49,124 (49,124–49,125) | 0 |
| clean | Timeline | 106.6 (97.7–113.6) | 113.6 (103–119.4) | 27.7 (26–38.5) | 2 | 3,374 (3,374–3,375) | 0 |
| clean | Edit fuel | 69.8 (67.2–103.5) | 74.5 (71.4–108.8) | 16.3 (16.1–23.4) | 2 | 1,095 (1,095–1,096) | 0 |
| clean | Save fuel | 130.2 (114–132.8) | 143.1 (129.2–144.4) | 13.8 (12–14.9) | 6 | 49,870 (49,870–49,871) | 42 |
| clean | Checklists | 65.4 (65.4–65.9) | 82.4 (82.1–82.5) | 9.2 (8.8–9.5) | 3 | 1,584 (1,584–1,585) | 0 |
| clean | Select receipt | 157.6 (148.2–158.1) | 279.5 (272–283.4) | 8.8 (8.2–9) | 2 | 529 (528–530) | 1,048,854 |
| clean | Save receipt | 195.5 (195.4–214.3) | 212.5 (197.7–218.6) | 10.9 (10.4–16) | 12 | 51,287 (51,286–51,290) | 76 |
| returning | Dashboard | 321 (289.5–402.9) | 348 (315.9–436.8) | 120.8 (105.8–130) | 12 (11–12) | 50,411 (5,227–50,415) | 0 |
| returning | Vehicle | 118.5 (109.1–124.1) | 121.4 (113–127.2) | 20 (19.8–21.7) | 3 (3–4) | 3,959 (3,956–49,146) | 0 |
| returning | Timeline | 96.8 (92.1–100.2) | 102.4 (98.1–105.7) | 25.7 (22.1–25.9) | 2 | 3,396 (3,396–3,397) | 0 |
| returning | Edit fuel | 80.2 (67.9–80.3) | 83.3 (72.1–83.8) | 17.4 (16.4–17.5) | 2 | 1,242 (1,240–1,243) | 0 |
| returning | Save fuel | 129.7 (112.9–145.8) | 133.6 (115.1–160.6) | 13.3 (11.1–14.9) | 6 | 50,013 (50,012–50,014) | 42 |
| returning | Checklists | 66.5 (66.1–84.6) | 99 (98.7–99.1) | 10.8 (9.5–10.9) | 3 | 1,584 | 0 |
| returning | Select receipt | 143.2 (128.4–145.4) | 263.3 (252–294.5) | 12 (9.1–12.4) | 2 | 528 (526–528) | 1,048,854 |
| returning | Save receipt | 200.4 (198.7–202.9) | 213 (211.9–213) | 11.9 (11.8–12.7) | 12 | 51,424 (51,422–51,429) | 76 |

### Small garage on mobile

| Session | Action | Usable ms | Final ms | JS ms | Requests | Down bytes | Up bytes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| clean | Dashboard | 1,966.4 (1,203.6–2,530.7) | 2,175.3 (1,300.8–2,877.8) | 854 (468.9–1,004) | 25 | 738,997 (738,996–738,998) | 0 |
| clean | Vehicle | 419.7 (234–649.8) | 459.9 (286.8–730.3) | 155.5 (79.3–220.2) | 4 | 49,125 (49,123–49,126) | 0 |
| clean | Timeline | 424.6 (296.4–579.4) | 468.9 (322.2–641.5) | 185.7 (131.7–233.3) | 2 | 3,376 (3,375–3,376) | 0 |
| clean | Edit fuel | 372.6 (234.3–532.6) | 391.9 (247.7–563.4) | 125.6 (70.7–183) | 2 | 1,097 (1,093–1,097) | 0 |
| clean | Save fuel | 500.2 (350.3–673.1) | 564 (422.8–760.9) | 112.3 (50.7–116.9) | 6 | 49,871 (49,870–49,873) | 42 |
| clean | Checklists | 264.1 (181.5–367.6) | 364.2 (249.5–535.8) | 68.4 (35–100.1) | 3 | 1,584 (1,584–1,585) | 0 |
| clean | Select receipt | 749.7 (460.5–1,039.8) | 3,226.5 (2,839.5–3,663.1) | 55.1 (36.1–63.2) | 2 | 529 (528–531) | 1,048,854 |
| clean | Save receipt | 809.5 (709.4–1,325.8) | 880.4 (776.2–1,397.5) | 89.3 (57.3–159.5) | 12 | 51,285 (51,283–51,291) | 76 |
| returning | Dashboard | 1,127.7 (896.8–1,806.8) | 1,192.3 (998.6–1,975.2) | 471.6 (389.2–791.7) | 12 | 50,413 (50,412–50,414) | 0 |
| returning | Vehicle | 233.2 (220.6–659.8) | 288 (246.1–725.1) | 81.8 (79.3–187.6) | 4 (3–4) | 49,144 (3,958–49,146) | 0 |
| returning | Timeline | 336.2 (252.2–509) | 355.4 (277.2–555.7) | 147.1 (90.5–196) | 2 | 3,395 (3,395–3,397) | 0 |
| returning | Edit fuel | 292.4 (228.5–384.7) | 304.1 (240–417.9) | 96.5 (65.3–103.7) | 2 | 1,241 (1,240–1,242) | 0 |
| returning | Save fuel | 341.3 (310.1–644.9) | 422.6 (390.8–743.3) | 55 (48–122.4) | 6 | 50,013 (50,011–50,014) | 42 |
| returning | Checklists | 186.1 (184.1–362) | 273.5 (269.5–501.5) | 42.6 (40.4–88.5) | 3 | 1,584 (1,584–1,586) | 0 |
| returning | Select receipt | 478.9 (458.8–956.3) | 2,872.1 (2,833.1–3,597.3) | 49.3 (33.7–50.3) | 2 | 530 (529–531) | 1,048,854 |
| returning | Save receipt | 630.3 (624.2–1,208.5) | 709.7 (693–1,301.5) | 43.7 (43.3–114.5) | 12 | 51,430 (51,427–51,430) | 76 |

### Large garage on desktop

| Session | Action | Usable ms | Final ms | JS ms | Requests | Down bytes | Up bytes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| clean | Dashboard | 287.3 (281.8–312.6) | 415.2 (375–432.1) | 125.1 (119.5–129.2) | 34 | 14,868,962 (14,868,958–14,868,965) | 0 |
| clean | Vehicle | 104.8 (102.5–107.5) | 108.4 (106.6–111.2) | 17.9 (17.7–18) | 4 | 49,231 (49,227–49,231) | 0 |
| clean | Timeline | 87.5 (87.3–99.4) | 92.3 (91.3–104.1) | 23.1 (21.9–23.5) | 2 | 3,455 (3,452–3,455) | 0 |
| clean | Edit fuel | 83.1 (66.2–87.9) | 86.7 (68.8–96.8) | 15.4 (15.1–17.1) | 2 | 1,107 (1,104–1,107) | 0 |
| clean | Save fuel | 118.6 (116.5–128.7) | 128.5 (128–130.7) | 10.5 (10.2–10.8) | 6 | 49,975 (49,972–49,975) | 42 |
| clean | Checklists | 399.2 (382.9–399.4) | 414.9 (387–415.1) | 12.7 (12.2–13.3) | 12 | 7,626 (7,617–7,629) | 0 |
| clean | Select receipt | 143.7 (131.5–183.1) | 264 (262.6–306.3) | 8.5 (8.4–9.6) | 2 | 531 (530–531) | 1,048,854 |
| clean | Save receipt | 197.3 (195–200.2) | 213 (197.4–213.2) | 10.7 (10.4–11.4) | 12 | 51,392 (51,388–51,392) | 77 |
| returning | Dashboard | 280.5 (278–304.1) | 455.3 (450.9–466.6) | 109.6 (106.8–117) | 21 | 14,180,382 (14,180,378–14,180,382) | 0 |
| returning | Vehicle | 106.5 (103.7–110.8) | 110.1 (106.1–112.8) | 17.3 (17.1–19.4) | 3 (3–4) | 4,053 (4,052–49,239) | 0 |
| returning | Timeline | 89.4 (86.5–92.9) | 93.9 (91.2–97.7) | 20.9 (20.5–26.3) | 2 | 3,461 (3,460–3,463) | 0 |
| returning | Edit fuel | 79.6 (66.6–99.4) | 82.3 (68.9–107) | 15.4 (14.9–16.1) | 2 | 1,253 (1,250–1,254) | 0 |
| returning | Save fuel | 129 (109–148.1) | 146.1 (111.5–165.2) | 12.6 (10.9–15.9) | 6 (5–6) | 50,112 (4,931–50,117) | 42 |
| returning | Checklists | 383.9 (383–401.2) | 398.5 (397.7–403) | 12.7 (11.5–13.7) | 12 | 7,626 (7,622–7,636) | 0 |
| returning | Select receipt | 145.1 (134.1–151.2) | 268.8 (247.7–286.4) | 9.2 (8.6–11.3) | 2 | 530 (528–530) | 1,048,854 |
| returning | Save receipt | 196.1 (195.2–200.3) | 212.3 (211.9–213.1) | 11.3 (11–12.2) | 12 | 51,532 (51,530–51,533) | 77 |

### Large garage on mobile

| Session | Action | Usable ms | Final ms | JS ms | Requests | Down bytes | Up bytes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| clean | Dashboard | 1,195.2 (1,162.8–1,272.6) | 10,754.3 (10,716.9–10,786.2) | 632.4 (610.6–767) | 34 | 14,868,960 (14,868,957–14,868,971) | 0 |
| clean | Vehicle | 240.8 (228.7–274.4) | 302.1 (284–331.7) | 78.8 (74.9–86.4) | 4 | 49,230 | 0 |
| clean | Timeline | 209.6 (208.5–241.9) | 228.9 (228.3–266.7) | 83.2 (78.5–95.7) | 2 | 3,454 | 0 |
| clean | Edit fuel | 234.1 (217.6–359.4) | 244.9 (227.8–374.2) | 69.3 (60.8–77.1) | 2 | 1,106 (1,106–1,108) | 0 |
| clean | Save fuel | 317.7 (312.4–353.2) | 392.4 (390–424) | 51.9 (45.2–53.8) | 6 | 49,975 (49,972–49,975) | 42 |
| clean | Checklists | 936.2 (907.5–955.8) | 1,014.7 (989–1,050.2) | 52.9 (49.5–56.8) | 12 | 7,619 (7,616–7,625) | 0 |
| clean | Select receipt | 505.3 (493.5–542.7) | 2,884.7 (2,880.9–2,920.3) | 35.3 (30.7–49.3) | 2 | 530 (528–530) | 1,048,854 |
| clean | Save receipt | 634.8 (631.1–676.3) | 710.1 (708.3–757.2) | 47.6 (45.2–52.2) | 12 | 51,389 (51,384–51,392) | 77 |
| returning | Dashboard | 980.2 (883.1–1,001.3) | 10,539.5 (10,429.2–10,563.9) | 592.3 (526.4–642.5) | 21 | 14,180,379 (14,180,370–14,180,390) | 0 |
| returning | Vehicle | 227.6 (223.6–278.8) | 284.7 (281–329.9) | 76.7 (73.3–95.3) | 4 | 49,239 (49,236–49,240) | 0 |
| returning | Timeline | 220.8 (210.7–240) | 240.4 (232.2–261.8) | 83.7 (83.6–98) | 2 | 3,463 (3,461–3,463) | 0 |
| returning | Edit fuel | 228.3 (216.3–230.5) | 236.1 (230.3–240.4) | 64.5 (61.4–66.3) | 2 | 1,253 (1,251–1,253) | 0 |
| returning | Save fuel | 322.5 (315.1–423.9) | 392.7 (391.7–491.8) | 45.1 (44.3–47.6) | 6 | 50,117 (50,116–50,117) | 42 |
| returning | Checklists | 936.9 (934.6–976.6) | 998.9 (997.3–1,067) | 59.4 (50.9–59.9) | 12 | 7,626 (7,611–7,627) | 0 |
| returning | Select receipt | 516.2 (496.2–521.5) | 2,889.6 (2,878.4–2,897.8) | 33.3 (30.6–35.2) | 2 | 529 (529–530) | 1,048,854 |
| returning | Save receipt | 663.3 (646.1–668.7) | 742.3 (722–743) | 46.8 (46.7–50.3) | 12 | 51,531 (51,531–51,534) | 77 |

### Durable local receipt acknowledgement

| Garage / device | Session | Save to acknowledgement ms |
| --- | --- | --- |
| small / desktop | clean | 32.7 (32.2–36.6) |
| small / desktop | returning | 25.5 (24.6–27) |
| small / mobile | clean | 71 (36.8–75.6) |
| small / mobile | returning | 39.9 (34.1–100.5) |
| large / desktop | clean | 24.9 (24.9–25) |
| large / desktop | returning | 25.6 (25.3–26.1) |
| large / mobile | clean | 33.2 (30.2–34.1) |
| large / mobile | returning | 30.5 (29.4–37.9) |

### Service worker installation and update checks

Install measures the time from installing to activated. Activation measures from dashboard navigation to activation. Worker traffic includes all measured steps in each session because the browser may check for updates after startup.

| Garage / device | Session | Install ms | Activation ms | Precached files | Requests | Down bytes | Up bytes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| small / desktop | clean | 648.2 (566.1–665.8) | 829.4 (734–851.6) | 117 | 111 | 2,904,862 | 0 |
| small / desktop | returning | — | — | 117 | 0 (0–1) | 0 (0–48,994) | 0 |
| small / desktop | outage | 543.9 (540.3–576.5) | 730.2 (710.8–742) | 117 | 111 | 2,904,862 | 0 |
| small / mobile | clean | 8,083.3 (7,042.2–8,782.9) | 9,283.8 (7,870.6–10,144.7) | 117 | 111 | 2,904,862 | 0 |
| small / mobile | returning | — | — | 117 | 1 | 48,994 | 0 |
| small / mobile | outage | 7,085.3 (7,036.5–8,380.3) | 7,855.6 (7,802.6–10,398.4) | 117 | 111 | 2,904,862 | 0 |
| large / desktop | clean | 598.2 (575.8–602.9) | 757.5 (734.4–782.1) | 117 | 111 | 2,904,862 | 0 |
| large / desktop | returning | — | — | 117 | 0 (0–1) | 0 (0–48,994) | 0 |
| large / desktop | outage | 604.6 (574.1–606.7) | 762.8 (735.6–775.1) | 117 | 111 | 2,904,862 | 0 |
| large / mobile | clean | 16,380 (16,368.4–16,421.9) | 17,189.8 (17,145.6–17,270.9) | 117 | 111 | 2,904,862 | 0 |
| large / mobile | returning | — | — | 117 | 1 | 48,994 | 0 |
| large / mobile | outage | 16,401.1 (16,363.7–16,433.8) | 17,171.6 (17,158.8–17,244) | 117 | 111 | 2,904,862 | 0 |

### Dashboard with unavailable prices or an offline restart

Outage runs return HTTP 503 for fuel prices. Offline runs reopen the saved browser profile with the server stopped. Photos count successfully loaded vehicle images out of one or ten.

| Garage / device | Session | Usable ms | Final ms | JS ms | Requests | Down bytes | Up bytes | Photos |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| small / desktop | outage | 280.5 (266.6–296) | 308.1 (306.6–322) | 115.3 (110.3–116.7) | 24 | 738,882 (738,882–738,884) | 0 | 1 |
| small / desktop | offline | 236.7 (223.6–247.5) | 253.1 (237.7–263.5) | 100.8 (99.5–102.5) | 0 | 0 | 0 | 1 |
| small / mobile | outage | 1,163.5 (1,131.3–2,840) | 1,271.1 (1,215–3,050.4) | 418.4 (396.3–1,177.6) | 24 | 738,882 (738,882–738,883) | 0 | 1 |
| small / mobile | offline | 754 (723.9–1,442.8) | 827 (790.7–1,592.6) | 441.5 (428.2–734.4) | 0 | 0 | 0 | 1 (0–1) |
| large / desktop | outage | 271.9 (271.3–294) | 402.9 (382.8–455) | 122.7 (120–125.9) | 33 | 14,868,858 (14,868,846–14,868,861) | 0 | 10 |
| large / desktop | offline | 225.4 (208.4–239.2) | 254.9 (250.7–258) | 96.9 (94.1–103.2) | 0 | 0 | 0 | 1 |
| large / mobile | outage | 1,183.3 (1,155.8–1,202) | 10,720.9 (10,718.2–10,741.9) | 610.8 (585.2–640.7) | 33 | 14,868,856 (14,868,840–14,868,865) | 0 | 10 |
| large / mobile | offline | 707.7 (673.5–774) | 831.8 (777.9–885.5) | 446.2 (419.7–468.6) | 0 | 0 | 0 | 0 (0–1) |
