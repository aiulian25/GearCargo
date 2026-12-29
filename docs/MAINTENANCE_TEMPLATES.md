# Maintenance intervals and powertrain examples

**Check your vehicle manufacturer’s schedule.** The distances in GearCargo are
editable examples. They do not account for a particular model, service
conditions or time-based requirements.

## Preview and apply a template

1. Set the vehicle's distance unit. On **Add Vehicle**, open **More details**.
   On **Edit Vehicle**, scroll to **Maintenance intervals**.
2. Expand **Maintenance intervals → Choose a template** and select Petrol,
   Diesel, Hybrid or Electric. This choice leaves the fuel type alone.
3. Review all eleven parts. The preview includes unsaved changes. Tick a
   row to use its proposed setting or clear it to keep the current setting.
   **Keep my custom intervals and exclusions** protects existing choices by
   default. Clear it to select all differing overrides, then adjust individual
   rows. Changing the template starts a fresh preview.
4. Choose **Apply to form** to stage the selected changes. You can still
   change any distance or exclusion. **Cancel** or Escape closes the preview
   without changing the form. **Reset all intervals** removes every staged
   and saved override from the form, including exclusions.
5. Select **Save** to confirm. An online template save opens **Vehicle Health**
   with the recalculated wear for that vehicle. A concurrent vehicle edit
   requires reloading and reviewing the changes before saving again.

| Preview | What happens on applying |
| --- | --- |
| Add | Store the example as an explicit distance, even when it matches the default. |
| Disable | Mark the part **Not applicable**. |
| Replace | Change a custom distance or re-enable a part with the proposed distance. |
| Keep | Leave the current setting in place. An identical setting needs no change. |

For example, applying Electric while keeping a custom brake interval of
21,500 miles preserves that interval. If oil already has an explicit
distance, select its row to disable it. Reopening the picker protects
previously applied values and later adjustments alike. The apply button
stays disabled when no changes are selected.

The picker is unavailable for archived vehicles and vehicles with an
unknown distance unit. Numeric intervals lock the unit to prevent accidental
relabelling. For a new vehicle, reset the draft before changing units.
No template creates, changes or cancels a reminder.

## Preview upcoming reminders

Open **Vehicle Health → Preview upcoming reminders** and choose a maintenance
item. The preview starts with a saved distance if one exists. Disabled
items stay hidden. The example distances shown elsewhere on Vehicle Health
are never selected automatically.

- Check the last service shown. You can enter a different starting date or
  odometer reading, including zero. If the record has no reading, the app
  leaves it blank. It never substitutes the current odometer or a reading
  from an older service.
- Enter the interval in whole months, a distance in the vehicle's unit,
  or both. Check the vehicle
  manual for the right interval. Clear either interval to use just the other.
  A missing distance unit still allows a date calculation.
- **Next service due** shows the calculation for each valid interval.
  With both set, the first threshold reached determines when to service
  the vehicle. An overdue result stays visible. The preview never advances
  past a missed service on its own.
- Review **Possible matches** before planning more work. A shared part,
  date or mileage can flag an existing booking, service follow-up or
  reminder. The reasons appear together under each item. Two different
  jobs can share a date, and a custom title may be unrecognised.
- Switch between parts to compare drafts. **Reset this item** restores
  the selected part's original inputs. Closing the panel or leaving the
  vehicle clears unsaved drafts. Editing the preview has no effect on
  existing reminders, calendar events or the vehicle's intervals.

For example, 12 months after 29 February 2024 is 28 February 2025.
A service at 12,400 miles with a 7,600-mile interval is due at 20,000
miles. Editing the date leaves that mileage calculation intact. Adding
two months to 31 January goes directly to 31 March.

Offline, a previously opened preview may be available through the
[private browser cache](PRIVATE_BROWSER_DATA.md). It shows the date of
the saved snapshot and uses that day for its calculations. Reopen online
to refresh after a change. With no usable copy, reconnect and select
**Retry**. A failed read leaves the rest of Vehicle Health available.

### Save or update a reminder

1. Open the preview online. Review **Possible matches**, then choose email,
   push, both or neither. With a date, you can request 0–365 days of advance
   notice. Account notification settings still apply. A mileage-only reminder
   uses the vehicle's recorded odometer and has no calendar event.
2. Select **Save reminder** for the current part. **View reminder** opens it
   in Reminders. Closing the panel leaves saved items in place. If a connection
   drops before confirmation, retry with the same values. If the save succeeded
   but the preview could not refresh, reopen the panel online.
3. To revise the same occurrence, review its inputs and select **Update reminder**.
   A changed vehicle interval is proposed for distance-based reminders when
   you reopen the panel. A date-only reminder keeps the distance blank.
   Reapplying a template alone never reschedules work. An update preserves
   snooze and resets delivery only if the due date or mileage changes.
4. Log the next service or choose **Mark Done** for the part. A newer matching
   service closes the managed reminder. A future booking counts only when
   its service day arrives. Open the preview again to schedule the next
   occurrence. Review the new starting point, interval and carried-forward
   notification choices before saving. Nothing renews automatically.

If you edit a selected item separately in **Reminders**, manage it there
from then on. A later service will not complete it automatically. Deleting
the source service keeps the reminder as a protected manual choice.
Completion and dismissal close that occurrence. With no service record,
enter a different starting date or odometer reading for the next one.
Deleting a reminder linked to a service follow-up retains a dismissal
so the scheduler cannot recreate it. Archiving pauses reminders and
prevents scheduling. Restore the vehicle to resume.

A matching service follow-up with the same thresholds is covered by one
reminder. Existing reminders, future work for the same part and conflicting
follow-ups require review. A shared date alone is fine. If someone has
changed a record since the preview opened, reopen it and check the new
values. Cached previews are read-only and saves are never queued offline.

## Edit an existing vehicle

Open **Edit Vehicle → Maintenance intervals**. Choose an option for each part
and select **Save** when ready.

| Choice | Result |
| --- | --- |
| Leave the field blank | Use the example shown in the vehicle’s distance unit. |
| Enter a whole number from 1 to 500,000 | Use that exact distance. A custom value in miles stays in miles. |
| Select **Not applicable** | Clear the entry and exclude the part from wear, component scoring and suggested maintenance. |
| Clear **Not applicable** | Restore the default for this part or enter a new distance before saving. |
| Choose **Reset all intervals** | Stage removal of every custom distance and exclusion. Save to confirm. |

Changing the fuel type alone never selects a schedule. A vehicle with no
saved intervals keeps the same defaults as before. Archived vehicles keep
their intervals and must be restored before you can change them.

Existing service records, scheduled work and manual reminders are independent
of these estimates. For example, excluding oil changes and spark plugs leaves
brake wear and an existing brake reminder intact. Review any separate reminders
you no longer need. This change creates no reminders.

**Vehicle Health** shows the enabled parts and their distances. Changing the
intervals clears the cached overall score until the next health read. With
every component excluded, the component score reads **Not applicable**.
If the distance unit is unknown, wear is unavailable. In both cases, only
maintenance history and eco-driving contribute to the overall score, keeping
their relative weights of 35 and 30.

When the unit is missing, the editor hides distance fields. Select the
correct unit if the vehicle has no distance history. A vehicle with recorded
distances stays locked to protect existing readings. You can deliberately
reset its intervals without choosing a unit. Exclusions alone carry no distance.

Offline, a previously loaded editor can use its saved vehicle details.
The picker needs a previously loaded catalogue for the requested unit in
the open form or the account's private browser cache. If it is unavailable,
reconnect and choose **Retry**. Closing the picker preserves the draft.
Changes go through the existing [revision-checked queue](MUTATION_RETRIES.md).
Wait for sync and open Vehicle Health online to see the confirmed values.
A conflicting revision requires review.

## Version 1 catalogue

The [server catalogue](../backend/app/services/maintenance.py) supplies four
independent sets of examples. The first version uses the existing distances
for all applicable parts. Petrol and hybrid share an example that assumes a
petrol engine. The electric example treats transmission fluid as optional
and starts with it excluded. The battery example is for the auxiliary battery.
Review the actual vehicle before choosing any exclusions.

| Component | km | miles | Excluded in |
| --- | ---: | ---: | --- |
| Oil change | 10,000 | 6,000 | Electric |
| Engine air filter | 20,000 | 12,500 | Electric |
| Cabin filter | 25,000 | 15,500 | — |
| Brake pads | 50,000 | 31,000 | — |
| Brake fluid | 40,000 | 25,000 | — |
| Transmission fluid | 60,000 | 37,500 | Electric |
| Coolant | 50,000 | 31,000 | — |
| Spark plugs | 40,000 | 25,000 | Diesel, electric |
| Timing belt | 100,000 | 62,000 | Electric |
| Tyres | 50,000 | 31,000 | — |
| Battery | 50,000 | 31,000 | — |

Only example distances are converted. Kilometres retain the listed values.
For miles, divide by 1.609344 and round to the nearest 500 miles, with ties
rounded up and a minimum of 500.

## API and persistence

Signed-in clients can read `GET /api/vehicles/maintenance-templates?distance_unit=km`.
The [route](../backend/app/routes/vehicles.py) accepts `km`, `mi` or `miles`
and rejects missing or unknown units. It returns `version`, the canonical
`distance_unit`, an example `notice` and `templates` keyed by `petrol`,
`diesel`, `hybrid` and `electric`. Each map includes all eleven keys. A
caller can edit a copy without changing the catalogue. The
[picker](../frontend/src/components/vehicles/MaintenanceTemplatePicker.jsx)
requests the catalogue only when opened and reuses it within the current
form and unit. It rejects incompatible versions, units, incomplete maps and
invalid distances. A failed read leaves the vehicle and draft untouched.

Vehicle creation and updates accept `maintenance_intervals` in the vehicle’s
unit. Here is an example of the maintenance portion of a vehicle update.

```json
{
  "maintenance_intervals": {
    "oil_change": "disabled",
    "spark_plugs": "disabled",
    "brake_pads": 31001
  }
}
```

- Omitting the field keeps the entire saved map. Supplying a map replaces it.
  Include any earlier overrides you want to keep. Missing component keys
  inherit their defaults. An empty map or top-level `null` clears all choices.
- Each entry accepts a positive whole distance or the exact string
  `"disabled"`. Unknown components, fractions, booleans, zero, negative
  distances, values above 500,000 and per-component `null` fail the whole
  update. The API normalises valid whole-number form strings. Portable
  backups must store distances as numbers.
- The full vehicle read advertises `maintenance_template_version: 1`.
  This identifies supported examples and exclusions. No template selection
  or version is written automatically. Only saved choices persist.
- New vehicles include selected intervals in the create request. Existing
  vehicles send one update with the displayed revision and all selected
  changes. The server checks mileage before flushing the combined edit.
  Health reads update the cached score only if the revision used in the
  calculation is still current. Reading Health leaves the revision and
  last edit time unchanged.

### Reminder preview data

Opening the panel requests `GET /api/vehicles/<id>/maintenance-preview`
once. The [read](../backend/app/services/maintenance_preview.py) is scoped
to the signed-in owner and the selected vehicle. An inaccessible vehicle
returns 404 and an archived one returns 409. The response includes the
vehicle revision, server day in UTC, unit, current reading, enabled items,
their confirmed distances and the most recent applicable service per item.

History is read in batches of 128 rows, newest date first, with the higher
ID breaking ties. Date and odometer always come from the same record.
Future bookings cannot supply a starting point. The preview uses specific
service types, including multi-select entries, and recognised part titles
for legacy entries and **Mark Done**. A general inspection, a repair note
or an unspecified brake service cannot confirm a particular replacement.
Review imported entries whose service type was inferred.

The server returns at most 100 scheduled items, prioritising selected
reminders, service bookings and follow-ups, then open standalone reminders. The panel warns
when the list is partial. A strictly later service of the same primary
type supersedes an earlier follow-up, as in the
[scheduler](../backend/app/services/__init__.py). A same-day entry or a
secondary type can provide a newer reading while a prior obligation is
still live. A linked reminder replaces the service's next-due fields in
the list. Completed and dismissed reminders stay out, including their
original follow-ups. No scheduler job runs when opening the panel.

[Calculations and matching](../frontend/src/utils/maintenancePreview.js)
run locally on each edit. Use a start date from 1900 through the snapshot
day and 1–600 whole months. The day is clamped to the last day of the
target month. Distances accept 1–500,000 whole units and the sum with
the odometer must fit within 2,147,483,647. Missing or invalid inputs
flag the affected field and leave the other valid result available.

The preview advertises `maintenance_version: 1` and includes source and
reminder revisions. [Saving a selection](../backend/app/services/maintenance_reminders.py)
uses `POST /api/reminders/maintenance`, the [mutation protocol](MUTATION_RETRIES.md)
and one vehicle lock shared with service writes and the scheduler. The
server recalculates thresholds and checks the complete schedule, including
work beyond the display limit. Each occurrence identifies the owner, vehicle,
part and source service or manual starting point. Separate parts can share
one service. At most one selection consumes the service's next-due fields.
The original service fields stay intact. A repeated request with the same
operation ID returns its original receipt. A successful save refreshes the
preview so the next edit uses current revisions.

## Upgrade and recovery

Keep a pre-upgrade system backup. Run the
[migration](../backend/migrations/versions/f03d_maintenance_reminders.py)
and deploy the API and scheduler before enabling the updated client.
The migration records the part, optional service link and calculation inputs.
Only a selected reminder with a mileage threshold may omit its date.
Existing reminders stay unchanged. A server with the earlier preview
supports calculations only. An incompatible read offers a retry.
The rest of the health screen works independently of the preview.

Downgrade is available before any selections have been saved. Once they exist,
the migration refuses to discard them. Preserve a copy of the current data
and restore the pre-upgrade snapshot with its matching release for rollback.
Changes after that snapshot need separate reconciliation. Personal backups
in [format 4.9](USER_BACKUPS.md#selected-maintenance-reminders) need a compatible reader.
Deleting a vehicle permanently or removing its owner removes the selections.

The existing vehicle JSON travels with [personal backups](USER_BACKUPS.md#maintenance-intervals)
and is removed with the vehicle or its owner. Numeric-only intervals continue
to work. The new editor hides exclusion controls with an older server.
If the server predates the catalogue, Add Vehicle can still save an
ordinary vehicle after closing the unavailable picker. Rolling the client
back to F03-A preserves the saved settings and manual interval controls.
Refresh previously opened editors before changing a vehicle with exclusions.
An older editor may send a blank exclusion as a nested null. The server
rejects that save and keeps the earlier settings.

An older release can ignore disabled values in health calculations and
reject backups that contain them. Re-enabling a part restores its default
unless you enter a custom value.

## Verification

Use a disposable database. From `backend/`, run
`python -m pytest -q tests/test_maintenance_intervals.py tests/test_health_persists.py tests/test_backup_maintenance.py tests/test_unit_semantics.py tests/test_mutation_retries.py`.
From `frontend/`, run `npm test -- maintenanceTemplates maintenanceIntervals maintenanceHealth addVehicleDisclosure editVehiclePhoto`.
With the [B03 setup](BROWSER_BASELINES.md#reproduce), run
`F03_INTERVALS_ONLY=1 scripts/benchmark-browser.sh` from the repository root.
The [browser test](../frontend/browser-tests/maintenanceIntervals.mjs) uses
synthetic vehicles, keyboard input and touch emulation in English, Romanian
and Spanish. It checks all example distances against the server and verifies
that an offline reset and an exclusion each sync once. Run
`F03_TEMPLATES_ONLY=1 scripts/benchmark-browser.sh` for the
[template checks](../frontend/browser-tests/maintenanceTemplates.mjs).
These exercise both forms, keyboard focus, cancellation, selective changes,
reapplication, archive and restore, concurrent editing, offline retry and
replay, and the resulting Vehicle Health screen.

For reminder previews, run
`python -m pytest -q tests/test_maintenance_preview.py tests/test_due_services.py`
on disposable SQLite and PostgreSQL databases. From `frontend/`, run
`npm test -- maintenanceProposal maintenancePreview privateStorageLifecycle`.
Run `F03_PREVIEW_ONLY=1 scripts/benchmark-browser.sh` from the root for
the [browser checks](../frontend/browser-tests/maintenancePreview.mjs).
They compare service and reminder records before and after editing, test
keyboard and touch controls and cover both first-use offline failure and
reopening a cached preview.

For selected reminders, run
`python -m pytest -q tests/test_maintenance_reminders.py tests/test_backup_maintenance_reminders.py tests/test_mileage_reminders.py tests/test_reminder_delivery_contract.py tests/test_due_services.py tests/test_due_dismiss.py`
on both disposable databases. From `frontend/`, run
`npm test -- maintenanceSchedule reminderDelivery mutationTransport`.
Run `F03_REMINDERS_ONLY=1 scripts/benchmark-browser.sh` from the root for
the [scheduling journeys](../frontend/browser-tests/maintenanceReminders.mjs).
These include a lost response after commit, changing an interval, recording
a service, a manual edit, going offline, completion and archive during editing.

## F03-A measurements

The comparison used production builds from the same checkout before and
after F03-A. Chromium 151 opened the B03 small garage in fresh profiles for
five alternating pairs per viewport. The desktop was 1440 × 900. The emulated
390 × 844 phone used 4× CPU slowdown, 40 ms latency, 1.5 MB/s down and
0.5 MB/s up. Readiness included the vehicle name and loaded photo. Expansion
measured the time from pressing Enter to the oil field appearing.

| Median across five visits | F02-E | F03-A |
| --- | ---: | ---: |
| Desktop ready | 299.5 ms | 305.4 ms |
| Phone ready | 1,507.2 ms | 1,556.8 ms |
| Desktop expansion | 22.4 ms | 27.5 ms |
| Phone expansion | 57.4 ms | 68.0 ms |
| Desktop page, encoded bytes | 605,287 | 606,281 |
| Phone page, encoded bytes | 639,952 | 640,945 |
| Worker installation, encoded bytes | 1,369,474 | 1,369,979 |

All 20 visits matched the original form values and 11 interval placeholders.
Each visit made 20 page requests including four API reads. Worker installation
made 101 more requests. Precache grew from 3,323.51 to 3,327.70 KiB.
An earlier build fetched the fuel calculator to convert distances, adding
one page request. Keeping the conversion local removed that request. The
final median load and expansion times were higher in both viewports.
Individual timings varied, so these samples describe this fixture only.

The separate local SQLite comparison used B01 garages with one vehicle and
100 expense records or ten vehicles and 10,000 records. Each endpoint had
three warmups and 15 timed reads of the first vehicle per build. The stored
settings and health results matched. Comparison omitted the added capability
flag, generated identifiers for edits, creation timestamps and signed photo
fields. The full vehicle response grew by 32–33 bytes at the median.

| Read | F02-E median | F03-A median | SQL statements in both |
| --- | ---: | ---: | ---: |
| Small vehicle | 4.51 ms | 4.08 ms | 6 |
| Large garage vehicle | 4.40 ms | 4.94 ms | 6 |
| Small health | 23.06 ms | 25.00 ms | 39 |
| Large garage health | 114.51 ms | 107.30 ms | 189 |

## F03-B measurements

The F03-A and F03-B production builds used the same B03 small garage,
Chromium 151 and [desktop and phone settings](#f03-a-measurements).
Five alternating pairs per page and viewport gave 40 fresh visits. Add
was ready when the empty name and petrol selection appeared. Edit waited
for the saved name and loaded photo. All original field values and the
eleven Edit placeholders matched. The timings varied across visits.

| Median | F03-A | F03-B |
| --- | ---: | ---: |
| Desktop Add ready | 255.4 ms | 246.1 ms |
| Emulated phone Add ready | 1,186.7 ms | 1,187.6 ms |
| Desktop Edit ready | 306.6 ms | 255.1 ms |
| Emulated phone Edit ready | 1,488.2 ms | 1,596.5 ms |
| Desktop Edit, Enter to oil field | 24.6 ms | 25.7 ms |
| Emulated phone Edit, Enter to oil field | 74.4 ms | 93.8 ms |
| Add page, encoded bytes | 598,715 | 603,050 |
| Desktop Edit page, encoded bytes | 606,279 | 609,385 |
| Emulated phone Edit page, encoded bytes | 640,946 | 644,036 |

Both pages loaded one additional shared script (3,622 encoded bytes).
Add went from 17 to 18 page requests with three API reads. Edit went from
20 to 21 with four API reads. The worker installation used 102 requests
on Add (1,372,459 to 1,372,065 bytes) and 101 on Edit (1,369,979 to
1,370,829 bytes). Precache grew from 3,327.70 to 3,338.55 KiB.

Opening the picker separately fetched one catalogue per form and unit.
Reopening it reused the loaded response. Applying to the form made no
write. Saving online issued one vehicle create or update, then opened the
health page with one health calculation and its usual separate warranty
read. A first offline attempt without a catalogue needed a retry online.

The [B01 comparison](#f03-a-measurements) used local SQLite with the same
small and large garages, three warmups and 15 measured reads per build
and endpoint. Normalised vehicle data, component results and SQL counts
matched. Vehicle and health reads measured slightly slower in this sample.

| Read | F03-A median | F03-B median | SQL statements in both |
| --- | ---: | ---: | ---: |
| Small vehicle | 4.59 ms | 5.81 ms | 6 |
| Large garage vehicle | 4.81 ms | 4.95 ms | 6 |
| Small health | 22.18 ms | 23.18 ms | 39 |
| Large garage health | 106.48 ms | 111.84 ms | 189 |

## F03-C measurements

Chromium 151 opened Vehicle Health in 20 fresh profiles, five alternating
F03-B and F03-C pairs per viewport with the same production settings and
[B03 desktop and emulated phone profiles](#f03-a-measurements). The small
garage had an explicit oil interval of 7,600 km and excluded spark plugs.
Every health response and displayed score matched. Readiness required
both the page heading and the overall health panel. Opening time ran from
pressing Enter to the visible item selector.

| Median | F03-B | F03-C |
| --- | ---: | ---: |
| Desktop ready | 327.4 ms | 272.3 ms |
| Emulated phone ready | 1,224.7 ms | 1,303.1 ms |
| Desktop open | Unavailable | 83.9 ms |
| Emulated phone open | Unavailable | 206.1 ms |
| Page transfer | 594,789 bytes | 598,504 bytes |
| Worker installation | 1,381,528 bytes | 1,383,075 bytes |

The emulated phone median rose by 78.4 ms. Individual times varied and
the ranges overlapped. Both builds made 17 page requests, including five
API reads totalling 1,913 encoded bytes. Both had 105 worker installation
requests. Precache grew from 3,338.55 to 3,355.05 KiB. Opening the panel
added one 353-byte API response. Changes within the panel used no requests.

The local SQLite comparison used the B01 small and large garages. An
initial run overlapping browser tests showed a large health slowdown
(18.14 to 42.25 ms small, 107.78 to 291.03 ms large). Two subsequent
batches in reversed order still varied widely, with pooled medians of
26.50 to 33.44 ms small and 108.90 to 151.40 ms large. To check this
more closely, two isolated copies alternated individual health requests,
reversing the order each pair. The table uses 30 measured reads per
build and garage after four warmups. Results and SQL counts matched
across all health reads. These timings describe this machine only.

| Health read | F03-B median | F03-C median | SQL statements | Response bytes |
| --- | ---: | ---: | ---: | ---: |
| Small | 21.53 ms | 22.99 ms | 39 | 3,698 |
| Large | 107.11 ms | 107.88 ms | 189 | 5,163 |

The new preview read used five SQL statements in both garages. Across
two batches of 15 reads after three warmups each, median time was
7.34 ms small and 7.90 ms large. The small responses were 992–993 bytes
and large responses 998–1,000 bytes before compression. A direct comparison
across freshly seeded databases initially failed on the randomly assigned
vehicle revision. After validating that field separately, all other data
and the size excluding revision digits matched. The revision was stable
within each fixture.

## F03-D measurements

The F03-C and F03-D production builds used the same dependencies and B03
small garage. Chromium 151 opened Car 01 in five alternating cold pairs
per [desktop and emulated phone profile](#f03-a-measurements). The oil
interval was 7,600 and spark plugs were excluded. Health data, score text
and the existing preview fields matched in all 20 visits.

| Median | F03-C | F03-D |
| --- | ---: | ---: |
| Desktop ready | 297.9 ms | 293.6 ms |
| Emulated phone ready | 1,142.9 ms | 1,285.6 ms |
| Desktop open | 38.9 ms | 49.6 ms |
| Emulated phone open | 169.3 ms | 202.7 ms |
| Desktop save and refresh | Unavailable | 63.9 ms |
| Emulated phone save and refresh | Unavailable | 286.6 ms |
| Page transfer | 598,504 bytes | 601,152 bytes |
| Worker installation | 1,383,075 bytes | 1,383,981 bytes |
| Preview response | 355 bytes | 417 bytes |

Phone readiness rose by 142.7 ms. The ranges overlapped at 1,105.9–1,280.1 ms
before and 1,179.0–1,507.5 ms after. Opening the panel took longer on both
profiles. These small samples describe a single machine. Initial page traffic
stayed at 17 requests including five API reads totalling 1,913 encoded bytes.
The worker made 105 requests in both builds. Precache grew from 3,355.05 to
3,367.17 KiB. Opening added one read. Saving a date-only battery reminder
from 31 January 2026 with a 24-month interval made three requests including
CSRF, the write and a refreshed preview. Their combined median response
size was 1,143 encoded bytes. Save time includes the visible confirmation.

The B01 SQLite comparison used one vehicle with 100 expense records and
ten vehicles with 10,000 records. Three warmups followed by 15 measured
reads per endpoint gave these medians and uncompressed response sizes.
The preview adds one query for selections regardless of the garage size.

| Read | F03-C | F03-D | SQL before → after | Bytes before → after |
| --- | ---: | ---: | ---: | ---: |
| Small health | 19.95 ms | 23.08 ms | 39 → 39 | 3,698 → 3,698 |
| Large health | 105.98 ms | 126.32 ms | 189 → 189 | 5,163 → 5,163 |
| Small preview | 3.49 ms | 5.31 ms | 5 → 6 | 993 → 1,606 |
| Large preview | 6.00 ms | 5.87 ms | 5 → 6 | 1,000 → 1,613 |

Health results matched exactly. Existing preview fields matched after checking
the randomly generated revisions separately. To investigate the higher health
times, a second run alternated the two builds and reversed the order each
pair. Across 30 measured reads after four warmups, medians changed from
25.69 to 26.62 ms small and 135.14 to 127.96 ms large. SQL and response
sizes stayed the same. The initial large slowdown did not repeat.

A separate daily service job comparison ran 14 days after the B01 fixture
date with one additional dated battery reminder per vehicle. The first
three passes included initial creation of due service reminders. The next
15 passes measured steady state. With ordinary battery reminders, small
and large medians rose from 2.71 and 6.97 ms to 3.93 and 7.59 ms. SQL
counts rose from five to eight including the SQLite write reservation.
With the battery reminders marked as selected, the same job took 6.62 ms
and 48.84 ms, with ten and 28 statements respectively. Checking active
selections adds two reads per vehicle in this fixture. The job holds
vehicle locks until commit, so larger fleets with long service histories
can see more contention. All three runs produced identical reminder
titles, service links, dates and completion states for the same vehicles.
The small garage kept two rows and the large garage kept 20.
