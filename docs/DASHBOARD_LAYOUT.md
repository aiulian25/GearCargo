# Dashboard layout preferences

## Customise the dashboard

Choose **Customise dashboard** on Home. Use the switches to show or hide
widgets. Drag a handle, use the move buttons, or focus a handle and press
the up or down arrow key. Moving vehicles in the garage is independent of
moving widgets. The customisation button stays available even with every
widget hidden.

**Preview** shows a read-only view of the draft. Newly enabled widgets show
their title and position until you save. This lets you try a layout without
downloading data or requesting your location. Choose **Back** to edit it
again. **Reset** stages the default order and visibility while preserving
pinned actions and the favourite vehicle. **Save** applies the draft to
this account. **Cancel** discards it. Leaving with unsaved edits prompts
for confirmation.

Offline, Home can reopen with the last confirmed layout from the account’s
private cache. You can edit and preview while offline. Reconnect to save
before leaving the page. Drafts are kept in memory and never queued.
If a save fails, retry or choose **Reload saved layout**. If another edit
has already been saved, the editor blocks the stale save. Review your draft
before reloading, as a successful reload discards it. A failed reload keeps
the draft open.

## Favourite vehicle and quick actions

Open **Home → Customise dashboard → Quick actions**. Select **Favourite vehicle**
or leave **Choose each time** selected. Tick the actions in the order you
want them to appear. The numbers show their positions. Untick an action to
remove it, or tick it again to move it to the end. Preview the result and
choose **Save**. Shortcuts are optional and start empty.

- **Add Fuel**, **Add Service**, **Add Repair**, **Add Parking**, **Add Tax**,
  **Add Insurance** and **Add Consumable** open the existing entry forms.
  Check the vehicle shown before saving. Saving or closing a form opened
  from a shortcut returns to Home.
- With an active favourite, one tap opens the form. With **Choose each time**
  or an unavailable favourite, the second tap selects a vehicle, even when
  there is just one. The picker shows the number plate when available.
  A garage with no active vehicles offers **Add Vehicle**. A failed read
  offers a retry.
- **Scan receipt** opens the receipt picker for the selected vehicle. Take a
  photo or browse for a file. You can cancel without uploading. Only **Save
  receipt** starts the upload. GearCargo rechecks the vehicle first, then
  opens the saved document for review. Review and save the expense separately.
  Sharing a file to GearCargo from another app still uses the OS share target.
- **Offline** entry needs a previously loaded Home and the active vehicle list
  cached for this account. The form uses the last available vehicle details.
  Changes on another device may only become apparent on reconnect. A saved
  offline expense uses the existing sync queue. For a new tax, an uncached
  insurance list means you can save without a policy or reconnect to choose
  one. Direct scanning needs a connection. A file selected for scanning stays
  in memory while the picker is open and never uploads automatically. You
  can also attach a receipt to an expense and save that offline.

## Fleet cost forecast

On **Home**, choose **Customise dashboard**, switch on **Fleet cost forecast**
and choose **Save**. The forecast starts hidden. **Reset** hides it again
when you save. Expand **Monthly breakdown** to see each month's total and
the amounts for tax, parking and insurance.

The [fleet forecast](../backend/app/routes/system.py) covers the current
calendar month in UTC and the following 11 months. It includes only the
signed-in account's active vehicles. Recurring tax and parking amounts
appear in their scheduled months. Active insurance contributes one twelfth
of the annualised premium for each month the policy covers, even if you
pay annually. These are estimates in the account's display currency.
Fuel, one-off repairs and other unscheduled costs are excluded.

- The dashed line shows the sum of monthly budgets set for active vehicles.
  Vehicles without budgets still contribute costs. With no budget set, the
  chart shows the estimates alone. A budget of zero is a set budget, and vehicle
  responses return it as 0. A budget is given when the vehicle is created
  (`monthly_budget`); the ordinary vehicle update leaves it unchanged.
- If a conversion is missing, the breakdown still shows known amounts.
  The affected month has no total. The year total, budget line and all
  over-budget indicators stay hidden until the figures are complete.
- An empty schedule has its own message. If a read fails, choose **Retry**.
  Offline, a previously loaded forecast can reopen from this account's
  private cache. Check the displayed dates and retry after reconnecting
  to update a saved copy.

## Dashboard requests

Home waits for the signed-in profile. Only the confirmed layout controls
which widgets load. Reordering, previewing, cancelling or failing to save
does not start a new widget read. A successful save starts any newly
required reads and cancels work no longer needed. Existing visible widgets
keep their data.

While the vehicle list loads, Home keeps the garage heading, price panel and
their controls in place. The first vehicle link is usable as soon as its data
arrives, even during a price outage. Retry loads the prices again without
refreshing the garage. The forecast can also load independently. Feeds below
the garage appear once the number of vehicle rows is known.

The table counts GET requests on cold loads with the forecast hidden,
no cached prices and no pinned actions. The same counts applied with one
and ten active vehicles. The last column adds
the three startup reads for version, profile and offline identity. Photos are separate
and only appear with the garage. Before F02-C, every row made nine API reads.

| Saved layout | Vehicles | Badges | Due | Recent | Prices | History | Total API reads |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Default | 1 | 1 | 1 | 1 | 1 | 1 | 9 |
| Garage only | 1 | 1 | 0 | 0 | 0 | 0 | 5 |
| Prices hidden | 1 | 1 | 1 | 1 | 0 | 0 | 7 |
| Due hidden | 1 | 1 | 0 | 1 | 1 | 1 | 8 |
| Recent hidden | 1 | 1 | 1 | 0 | 1 | 1 | 8 |
| Both feeds only | 1 | 0 | 1 | 1 | 0 | 0 | 6 |
| Prices only | 0 | 0 | 0 | 0 | 1 | 1 | 5 |
| All hidden | 0 | 0 | 0 | 0 | 0 | 0 | 3 |

- Showing the forecast adds one `GET /api/forecast?months=12` to any row.
  It needs no vehicle list or individual vehicle requests. The forecast
  alone uses four API reads including startup. A confirmed garage deletion
  or sync of a tax, parking or insurance entry refreshes a visible forecast.
  Hiding it cancels a pending read and stops those refreshes.
- Pinned actions use the same vehicle list. With all widgets hidden they add
  one vehicle read (four startup API reads in total), without photos, badges,
  location or feed requests. With no pins and no visible consumer, expanding
  **Quick actions** in the editor loads the list once for the favourite selector.
  The editor retains the list across preview and back.
- The garage and both feeds [share the vehicle list](../frontend/src/hooks/useDashboardData.js).
  The feeds need to know whether any vehicles are active. The due feed is the
  exception once it has loaded: reminders and tasks that belong to no vehicle are
  listed with an empty garage too. A failed first
  read keeps its retry action even with the garage hidden. Hiding the last
  consumer stops retries. A synced receipt that changes mileage while only a
  feed is visible marks the list for refresh when the garage returns.
- Hidden feeds stop listening for receipt updates and cancel pending refreshes.
  Showing a feed again loads its current records once.
- Hiding [fuel prices](../frontend/src/hooks/useFuelPrices.js) stops the daily
  timer, location prompts, price and history reads. A device location lookup
  already started by the browser may finish. The app ignores its late answer.
  Showing prices again uses a matching, unexpired daily copy when available.
  A fresh copy saves both price requests and a new position lookup.

### F02-C measurements

The comparison used the same B03 small fixture, synthetic fuel prices and
production build settings on one host. Chromium 151 opened fresh profiles
at 1440 × 900 and an emulated 390 × 844 with no network throttling. Each
layout had three paired visits per viewport, alternating build order.
The table compares F02-B with F02-C. Bytes are median encoded API response
bodies across both viewports. Times are medians from navigation until the
selected content or empty state was visible, including the first photo and
badges when applicable. A visible garage added a separate 39,014-byte photo
in both builds.

| Layout | API bytes | Desktop ms | Phone ms |
| --- | ---: | ---: | ---: |
| Default | 2,272 → 2,272.5 | 518.6 → 493.3 | 481.7 → 528.0 |
| Garage only | 2,279 → 1,405.5 | 472.4 → 404.6 | 445.3 → 377.6 |
| Prices hidden | 2,276.5 → 2,127 | 415.8 → 477.8 | 508.0 → 603.5 |
| Due hidden | 2,279 → 1,841 | 470.7 → 402.7 | 488.6 → 501.0 |
| Recent hidden | 2,274.5 → 1,989.5 | 483.4 → 433.4 | 571.8 → 507.7 |
| Both feeds only | 2,276.5 → 2,057 | 426.8 → 441.0 | 582.1 → 384.9 |
| Prices only | 2,276.5 → 851 | 392.7 → 361.7 | 487.0 → 417.0 |
| All hidden | 2,275 → 700 | 392.6 → 379.7 | 378.7 → 368.0 |

All 96 visits showed matching widget text between builds. Every layout
with hidden widgets made fewer requests. Timings varied from 286 to
1,072 ms. Five of the 16 viewport and layout combinations took longer
at the median, including both viewports with prices hidden.
Six more pairs per viewport with prices hidden measured 348.1 → 299.5 ms
on desktop and 303.2 → 310.9 ms on the emulated phone. Both runs confirmed
seven API reads instead of nine. The timing samples do not establish a
consistent speed change.

### F02-D measurements

The [shortcut checks](../frontend/browser-tests/dashboardShortcuts.mjs)
count a button activation or tap as one step. Counts start on a loaded
dashboard and exclude initial setup, operating system controls and saving.

| Destination | Active favourite | Choose each time |
| --- | ---: | ---: |
| Vehicle entry form | 1 | 2 |
| Receipt picker | 1 | 2 |
| Camera or file chooser | 2 | 3 |

The previous route through the vehicle details page took two taps for
fuel. To compare it with the new shortcut, Chromium 151 ran five paired
visits per viewport on the same host, alternating build order. Both
production builds used the B03 small fixture, all four widgets, a saved
fuel pin and vehicle 1 as favourite. Each visit started cold. Entry timing
began after Home was ready and the worker installed and ended when the
fuel quantity field and correct vehicle appeared. Desktop was 1440 × 900.
The emulated 390 × 844 phone used 4× CPU slowdown, 40 ms latency and
1.5 MB/s down and 0.5 MB/s up. Values below are medians.

| Measurement | Before | With shortcut |
| --- | ---: | ---: |
| Desktop Home ready | 361.3 ms | 330.3 ms |
| Phone Home ready | 1,697.2 ms | 1,444.6 ms |
| Desktop fuel entry | 252.6 ms | 137.8 ms |
| Phone fuel entry | 995.2 ms | 457.3 ms |
| Requests after leaving Home | 4 API reads and a photo | 1 header read |
| Encoded entry responses, desktop / phone | 40,808 / 40,809 bytes | 212 / 212 bytes |
| Cold Home excluding worker installation | 25 requests, 641,116 bytes | 26 requests, 644,048 bytes |
| Worker installation | 97 requests, 1,359,899 bytes | 98 requests, 1,362,274 bytes |

All 20 visits returned the same vehicle, mileage, date, quantity, total
and unit price. Both dashboards made nine API reads. The extra cold request
loads the shared private navigation helper. Precache grew from 3,299.93 to
3,314.02 KiB. These small samples measure this fixture and browser only.

### F02-E measurements

Chromium 151 made 18 cold visits to B03 small on the same host with the
production builds and viewport settings above. Each viewport had three
rounds with the build order rotated. The four original widgets had
identical text throughout. Readiness includes their content and the
forecast total when enabled. The figures are medians.

| Measurement | F02-D | F02-E hidden (default) | F02-E visible |
| --- | ---: | ---: | ---: |
| Desktop ready | 352.1 ms | 370.3 ms | 352.3 ms |
| Emulated phone ready | 1,690.0 ms | 1,360.8 ms | 1,813.4 ms |
| Home API reads | 9 | 9 | 10 |
| Home requests excluding worker installation | 26 | 26 | 30 |
| Encoded Home bytes, desktop / phone | 644,042 / 644,042 | 644,823 / 644,824 | 648,657 / 648,655 |
| Worker installation requests | 98 | 100 | 97 |
| Encoded worker installation bytes | 1,362,274 | 1,365,454 | 1,361,926 |

With the forecast hidden, Home added 781–782 bytes and made no extra page
requests. Showing it loaded three more scripts and a 306-byte API response.
The worker precache grew from 3,314.02 to 3,323.51 KiB. Relative to F02-D,
the hidden desktop median rose by 18.2 ms and the visible phone median
rose by 123.4 ms. Timings varied across rounds, so these small samples
cannot establish a consistent speed change.

## Profile contract

`GET /api/auth/me` includes `dashboard_layout` at the top level. Registration,
sign-in and `PUT /api/auth/me` return it under `user`. The resolved layout is
available to the account owner. Other users and administrator listings do not
receive it. The existing private settings map in a successful update omits
the raw layout so it cannot expose a second, stale favourite.

To save, send just the changed profile fields. This example puts the garage
first, hides prices and pins two actions. Vehicle 42 must be an active vehicle
in the signed-in account.

```json
{
  "dashboard_layout": {
    "version": 1,
    "widgets": [
      {"id": "garage", "visible": true},
      {"id": "fuel_prices", "visible": false},
      {"id": "due_soon", "visible": true},
      {"id": "recent_transactions", "visible": true},
      {"id": "fleet_forecast", "visible": false}
    ],
    "pinned_actions": ["add_fuel", "scan_receipt"],
    "favourite_vehicle_id": 42
  }
}
```

- Omitting `dashboard_layout` leaves it unchanged. Sending
  `{"dashboard_layout": null}` removes the saved preference and returns the
  defaults. Sending an object replaces the layout. The version describes the
  schema.
- The editor also sends `expected_dashboard_layout` alongside `dashboard_layout`
  on the same PUT. It is the full resolved layout from when the editor opened,
  including the original widget list, pinned actions and favourite. The server
  compares it with the current layout under lock before updating any profile
  fields. A mismatch returns HTTP 409 with `DASHBOARD_LAYOUT_CONFLICT` and
  changes nothing. An invalid comparison object returns HTTP 400. Clients
  that omit this field keep the original last-write-wins behaviour.
- The default order is `fuel_prices`, `garage`, `due_soon`, `recent_transactions`,
  `fleet_forecast`. Only the first four are visible by default. Existing
  conditions for displaying content still apply. Every visibility value
  is a boolean. All panels can be hidden.
  The array determines order, including hidden panels. Missing panels are
  appended in [registry order](../backend/app/services/dashboard_layout.py)
  with their individual defaults. This also upgrades older saved lists.
- `pinned_actions` is an ordered array, initially empty. Allowed IDs are
  `add_fuel`, `scan_receipt`, `add_service`, `add_repair`, `add_parking`,
  `add_tax`, `add_insurance` and `add_consumable`.
- An omitted or null `favourite_vehicle_id` clears the favourite. Otherwise
  supply a positive integer within the database ID range. Archive, soft delete
  and permanent deletion clear a matching favourite in the same transaction.
  Unarchiving does not select it again. Deleting the account removes its layout.
- Invalid versions, extra fields, duplicate or unknown IDs, invalid types and
  unavailable favourites fail with HTTP 400 and `field` set to `dashboard_layout`.
  The update leaves all settings unchanged. A valid profile response resolves
  an unavailable stored favourite to null and preserves other choices.

## Upgrade and recovery

The [user model](../backend/app/models/user.py) already stores JSON preferences.
The optional `dashboard_layout` key requires no database schema change or
backfill. Reads of a missing, unreadable or newer layout use defaults without
rewriting it. The first explicit save stores a full version 1 layout. Unrelated
profile changes should never send the returned account object back as a write.

Deploy the profile and backup readers **and** the conditional save check before
enabling the editor. An F02-A server alone ignores `expected_dashboard_layout`.
If the profile lacks a supported layout, Home uses the default dashboard
and leaves editing disabled. The [private browser cache](PRIVATE_BROWSER_DATA.md)
keeps the last confirmed profile under the current account. A layout save or
reset requires an online response. No new offline queue or storage is introduced.

Deploy the F02-E server first. It appends a hidden forecast when reading an
older layout without changing stored preferences. A new client with a cached
four-widget profile or an earlier server keeps those four controls until it
receives the new profile. Refresh an older client after deployment if it
falls back to defaults and disables editing on seeing the fifth widget.

See [personal restore](USER_BACKUPS.md#dashboard-layout-and-favourite-vehicle)
for vehicle remapping. Keep a pre-upgrade backup for rollback. Earlier
servers can fall back to defaults and reject backups containing the fifth
widget, even when hidden. Retain those backups for a compatible reader.
To deliberately discard all layout preferences including pins and favourite,
send `{"dashboard_layout": null}` on a compatible server and export again.
The editor's **Reset** preserves those preferences and still includes the
fifth widget. No database downgrade is needed.

## Verification

Run `npm test -- src/__tests__/dashboardLayout.test.jsx src/__tests__/mutationTransport.test.js`
from `frontend/`. From `backend/`, run
`python -m pytest -q tests/test_profile_preference_validation.py` with a
disposable test database. From the repository root, use the B03 browser
setup and run `F02_LAYOUT_ONLY=1 scripts/benchmark-browser.sh`. The
[browser checks](../frontend/browser-tests/dashboardLayout.mjs) use two
synthetic accounts, a production build and separate desktop and emulated
phone sessions.

For the request matrix, run `F02_REQUESTS_ONLY=1 scripts/benchmark-browser.sh`
from the repository root with the [B03 setup](BROWSER_BASELINES.md#reproduce).
The [browser test](../frontend/browser-tests/dashboardRequests.mjs) checks
page and proxy traffic separately on desktop and an emulated phone. It also
checks previews, saving one change at a time, deferring location consent
and showing cached prices. Run `npm test -- dashboardRequests fuelPricesVisibility fuelPricesOncePerDay locationConsent receiptRefresh`
from `frontend/` to cover cancellation, timers and receipt sync.

For shortcuts, run `npm test -- dashboardLayout dashboardEntryForms quickScan`
from `frontend/` and `F02_SHORTCUTS_ONLY=1 scripts/benchmark-browser.sh`
from the root with the same B03 setup. The tests use synthetic vehicles,
a file chooser and a disposable database. Phone checks use Chromium touch
emulation. Cancelling the camera returns an empty selection in the test.
The checks do not exercise physical camera hardware.

For the forecast, run `npm test -- fleetForecast financialTotals dashboardRequests privateStorageLifecycle`
from `frontend/` and `python -m pytest -q tests/test_forecast.py tests/test_backup_dashboard_layout.py`
from `backend/` with a disposable database. Run
`F02_FORECAST_ONLY=1 scripts/benchmark-browser.sh` from the root with the
B03 setup. The [browser checks](../frontend/browser-tests/dashboardForecast.mjs)
compare all 12 monthly totals and 36 category amounts in the small and large
garages, exercise saved layouts and retries, and reopen the dashboard offline.
