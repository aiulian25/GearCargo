# Vehicle inspections

## Record a result

1. Open **Checklists**. Under **Vehicle inspection**, choose an active vehicle.
   If two vehicles have the same name, their numbers distinguish them.
2. Choose a checklist and open an item. Select **Passed** or **Needs work**.
   You can add a note of up to 500 characters to **Needs work**.
3. Choose **Save result** before switching items, checklists or vehicles.
   Open a saved item and choose **Update result** to correct it. Selecting
   **Unchecked** clears its outcome. Saving **Passed** or **Unchecked**
   removes the note from that result.

**Account checklists** is the default. Use it to add or remove custom items,
set inspection months and track personal progress. An account tick has no
vehicle attached. The account reset clears progress and keeps custom items.
The separate **Mark Done** action in vehicle recommendations logs service.
Recording an inspection leaves services, tasks, expenses and reminders alone.

## Plan maintenance

1. Save **Needs work** on an item in the current vehicle inspection. Choose
   **Plan maintenance** below the saved finding while online.
2. Review the vehicle, item title and note. The vehicle stays fixed. Edit
   the title (up to 255 characters) and description (up to 2,000) as needed.
   Priority starts at **Medium** and the required due date starts at today
   in your local calendar.
3. Optionally enter an **Estimate** or select **Remind me on the due date**.
4. Choose **Create task** to add the work to the vehicle's tasks. **Not now**
   discards just the draft. You can return to the saved finding later.

Each saved item can have one task per inspection. **Open task** takes you
to the existing task editor from either the current inspection or history.
Opening a completed task leaves it completed. The next inspection read
shows the latest title, priority, due date and completion state. Changes
to the task description and the inspection note stay independent.

Correcting or clearing a result keeps the link. Removing a custom item
or resetting the inspection moves it into history with the link intact.
Deleting a task leaves **Task deleted** on that finding. A retry cannot
recreate it. Start another inspection to record new work on the same item.
If you make the task recurring later, only the original task stays linked.
Planning work creates no service or expense.

## Estimates and reminders

Both options also appear when adding or editing a vehicle task. Leave the
estimate blank for an unknown cost. Enter zero for work you expect to be free.
Use up to ten digits before the decimal point and two after it. The form
accepts a comma or a point as the decimal separator.

The form shows the account currency for a new estimate. Existing estimates
keep their original currency when you change your preferences. To start over
in the new currency, clear the amount, save and reopen the task. Estimates
appear alongside the task in the task list, current finding and history.
They never contribute to spending, even after completion. Record an actual
bill separately in the appropriate expense category.

Reminders start off. Choose a due date and select **Remind me on the due
date**. The [hourly reminder check](SCHEDULER.md#delivery-and-visibility)
uses your account time zone and notification settings. You can receive a
push on subscribed devices and an email if enabled. The task still appears
once in **Coming up**. No separate reminder record is created.

| Change | What happens to the reminder |
| --- | --- |
| Move the due date | The new date starts its own delivery cycle. |
| Clear the date or turn the option off | Pending notifications stop. Adding a date again leaves the option off. |
| Complete the task | Delivery pauses. Reopening on the same date keeps previously delivered channels silent. |
| Delete the task | Pending delivery stops. Linked findings show **Task deleted**. |
| Dismiss it in **Coming up** | The dismissal silences that occurrence. Undo makes unsent channels eligible again. |
| Archive the vehicle | Delivery pauses. An overdue task can notify after restoration. |
| Complete a recurring task | The next occurrence inherits the estimate, currency and reminder choice with its own delivery history. |

## Workshop follow-up

1. On an open task in a saved result, inspection history or the vehicle
   task editor, choose **Plan workshop visit**. The planner checks the
   saved task and vehicle, even if the due list does not yet include the
   work. Review the suggested title, selected work and times before saving.
   The inspection note and estimate stay out of the request.
2. Follow the [workshop steps](WORKSHOP_VISITS.md) to confirm and record
   drop-off. At collection choose **Complete visit**. Select only the work
   finished, then link existing service or repair records or explicitly
   confirm there was no expense. Cancellation leaves the work open.
3. Expand **Related visits** on the task to see the visit status and
   scheduled time. Open a visit by its title. For completed visits, check
   whether this task was finished there. Open any linked expense in its
   original currency or choose **View receipt** to see the saved document.
   The expenses cover the whole visit, including when this particular task
   stayed open. They count once in spending regardless of how many tasks
   or receipts appear. A visit with no remaining links also shows
   **No expenses linked to this visit**.

Related visits load online, ten at a time, only when requested. Retry a
failed read or reopen the section to refresh it. A new request drafted
while connected can enter the existing offline queue if connectivity drops.
The server checks the selected task again on sync. Changes to the task
can require a fresh selection. Confirmation and completion require a
connection. Resetting the inspection preserves access through history.

## Start another inspection

Choose **Reset inspection** and confirm **Start new inspection**. The next
inspection starts unchecked for the selected vehicle and checklist. The last
saved outcome for each recorded item stays in **Inspection history**. To keep
the original finding when rechecking work, start another inspection before
recording the new outcome. Editing a current result replaces its contents.

Removing a custom item moves its saved result into history with the wording
used at the time. Adding the same words again creates a different item.
Reset remains available if the only saved result was removed. Starting a
fresh inspection never creates rows for untouched items.

GearCargo uses UTC to identify the start year of each annual cycle.

| Checklist | Start of cycle |
| --- | --- |
| Winter | October. December 2026 and January 2027 both belong to 2026. |
| Summer | May, even if you open the checklist outside the suggested months. |
| Pre-purchase | January. Start a new inspection to compare multiple visits. |
| State inspection | January by default. Otherwise the earliest selected month, or the start of the selected run across December and January. |

Changing state inspection months cannot reopen an earlier year once a newer
one has results. You can always see the season and inspection number above
the list. **Show older results** loads up to 20 more at a time.

## Connectivity and retries

The picker uses the active vehicles already loaded for recommendations.
If that read fails, retry the recommendations. An older API without support
for inspections continues to show account checklists. Inspections require a
connection. A result already on screen can remain visible while disconnected.
The worker skips both private caches for these reads. Drafts live in the
current editor and saves never enter the offline queue.

The ordinary vehicle task editor uses the existing offline queue. An edit
made there, including switching off a reminder, takes effect on the server
when it syncs. A notification can arrive in the meantime. A cancellation
cannot recall messages already handed to a delivery provider.

After a lost response, retry with the same values. After an acknowledged
save followed by a failed refresh, **Retry** only reads the current results.
A changed vehicle, a newer edit, an item removal or a reset can require
reloading before saving. Archiving keeps results and pauses access through
the picker until the vehicle is restored. Permanent vehicle or account
deletion removes the corresponding results.

## Storage and API

The account endpoint advertises `inspection_version: 1`. Selecting a vehicle
reads `GET /api/checklists/<checklist>/inspections/<vehicle>`. The owner,
vehicle, checklist, season start year and occurrence number identify the
inspection. Within it, the item ID identifies one result. The result keeps
its database ID across corrections. A reset closes every saved row in that
occurrence, including removed custom items. The next occurrence is derived
from the last saved one. Earlier results are ordered by descending result ID.
Pass `history_next` as `before` to read the next page.

The inspection response advertises `task_version: 1`. Every current and
historical item has a `task` field. It is null for an unlinked item. A link
contains `state` (`open`, `completed` or `deleted`), `id`, `title`, `priority`
and `due_date`. Only the state remains populated after deletion. The two
result queries join tasks by ID, account and vehicle without fetching
descriptions. An older inspection API without this version still supports
result edits. The client hides task actions in that case.

Inspection snapshots, individual tasks and vehicle headers advertise
`task_options_version: 1`. With this version the task form accepts
`estimate_amount` (a non-negative decimal), `estimate_currency` (a supported
three-letter code) and `reminder_enabled` (a boolean requiring a date when
true). These options apply to the inspection task POST below and to ordinary
`POST /api/todos` and `PUT /api/todos/<id>` requests. Old clients may omit
them. Clients hide the controls when the corresponding response lacks the
version, including older cached responses.

Open and completed task summaries return the amount as a two-decimal string
with its stored currency, or two nulls, plus the reminder choice. An
amount-only edit retains the stored code. A new amount defaults to the
owner's currency. Clear both fields to remove an estimate. The scheduler's
per-channel state is private and never forms part of a task edit.

- POST to the same path with the displayed vehicle revision, season year,
  occurrence, item ID, result revision (null for the first save), status
  (`unchecked`, `passed` or `failed`) and optional note.
- POST to the same path with `/reset` appended when `can_reset` is true.
  Send the same scope and the IDs and revisions of all visible saved items.
  Another tab's newly added or changed result prevents a stale reset.
- POST to the same path with `/task` appended. Send `vehicle_revision`,
  `season_year`, `occurrence`, `item_id`, `result_id`, `result_revision`,
  `title`, optional `description`, `priority` and `due_date` (YYYY-MM-DD).
  The server checks the current finding and creates the task and link in
  one transaction. It returns 201 on creation. A second submission from
  another tab for the same current failed item returns 200 with the existing
  task and leaves the first writer's choices intact. Reload after a conflict
  such as a reset, a correction before linking or a deleted task.

All three writes use [operation keys](MUTATION_RETRIES.md). The receipt
contains the scope, action and result ID. Task receipts also include
`todo_id` and `created`. An identical retry with the same key replays the
receipt. The app then fetches live results separately. This keeps notes,
task descriptions and history out of receipts.

## Upgrade and recovery

Keep a verified pre-upgrade system backup. Run `flask db upgrade` through
the [inspection migration](../backend/migrations/versions/f04a_inspection_results.py),
[task link migration](../backend/migrations/versions/f04b_inspection_tasks.py)
and [task options migration](../backend/migrations/versions/f04c_task_options.py).
Deploy the API and scheduler before the web client and service worker.
Existing tasks start with no estimate and reminders off. Personal JSON and
ZIP backups include these fields from [format 4.12](USER_BACKUPS.md#task-estimates-and-reminders) onward.

You can roll back the web client independently. The options migration refuses
to drop estimates, enabled reminders or delivery history. The link migration refuses
to downgrade if any link exists, even for a deleted task. The inspection
migration refuses to drop saved results. For a full rollback, preserve the current
data, restore the pre-upgrade snapshot with the matching release and reconcile
later changes separately.

## Verification

Use isolated test databases. The backend test fixture drops its tables.

- From `backend/`, run `python -m pytest -q tests/test_checklists.py tests/test_inspection_tasks.py tests/test_backup_inspections.py tests/test_vehicle_delete_all_relations.py` on SQLite and disposable PostgreSQL.
- For estimates and scheduled delivery, run `python -m pytest -q tests/test_task_options.py tests/test_backup_task_options.py tests/test_recurring_todos.py tests/test_reminder_delivery_contract.py tests/test_scheduler_coordination.py tests/test_appointments.py` on both databases.
- For workshop follow-up, run `python -m pytest -q tests/test_inspection_workshops.py tests/test_appointment_followup.py tests/test_appointments.py` on both databases. From `frontend/`, run `npm test -- src/__tests__/appointments.test.jsx` alongside the inspection checks.
- From `frontend/`, run `npm test -- src/__tests__/vehicleInspections.test.jsx src/__tests__/dirtyFormNavigation.test.jsx src/__tests__/expensePagination.test.jsx src/__tests__/queueIdentity.test.js src/__tests__/checklistsIndependent.test.jsx src/__tests__/privateStorageLifecycle.test.js src/__tests__/mutationTransport.test.js`.
- From the repository root with the browser fixture environment active, run
  `F04_INSPECTIONS_ONLY=1 scripts/benchmark-browser.sh` for results,
  `F04_TASKS_ONLY=1 scripts/benchmark-browser.sh` for linked tasks,
  `F04_TASK_OPTIONS_ONLY=1 scripts/benchmark-browser.sh` for estimates,
  reminders and offline task edits and
  `F04_WORKSHOP_ONLY=1 scripts/benchmark-browser.sh` for workshop follow-up.
  These cover keyboard and touch journeys
  in English, Romanian and Spanish.

## F04-A measurements

These comparisons used the working tree immediately before and after F04-A
on the same host, based on `c16b976` with the earlier roadmap work included.
The [B01 profiles](../backend/tests/performance_garages.py) use one vehicle
and ten vehicles. Each SQLite median includes 45 measured requests across
three runs per version, reversing the order between pairs and discarding
three warmups per endpoint per run. SQL counts include account and session
lookups. Response sizes here are uncompressed.

| Read | Small median, ms | Large median, ms | SQL before → after | Bytes after, small / large |
| --- | ---: | ---: | ---: | ---: |
| Account checklists | 3.01 → 3.12 | 3.29 → 2.40 | 2 → 2 | 2,177 / 2,177 |
| Recommendations | 12.18 → 9.39 | 18.17 → 15.51 | 7 → 7 | 317 / 2,869 |
| One winter inspection, eight unchecked items | 5.03 | 5.27 | 6 on selection | 1,190 / 1,191 |

Account data matched after removing the new 23-byte version field.
Recommendation data and sizes matched exactly. No inspection read runs
until selection. Separate history checks loaded 45 saved results in pages
of 20, 20 and five, each within six queries on SQLite and PostgreSQL.
The first test counted a lookup to refresh the test vehicle after seeding.
Preparing the request URL before measurement removed that fixture query
without relaxing the six-query limit.

An earlier single comparison measured the account read at 2.58 → 3.01 ms
small and 3.31 → 4.03 ms large. On the final alternating runs the larger
slowdown did not repeat. The recommendations code is unchanged. Treat
small differences as local variation.

### Browser comparison

Chromium 151 opened the production builds against the small B03 fixture
for five alternating pairs per layout, 20 fresh visits in total. The desktop
was 1,440 × 900. The 390 × 844 emulated phone used 2× pixel density, 4× CPU
throttling, 40 ms latency and 1.5 MB/s down and 0.5 MB/s up. The four account
cards and two alert texts matched. Both grouped API responses matched
after excluding the version field.

| Action | Desktop median | Emulated phone median |
| --- | ---: | ---: |
| Checklists ready, before → after | 269.4 → 269.2 ms | 1,364.9 → 1,281.6 ms |
| Open winter inspection | 31.5 ms | 122.7 ms |
| Save **Needs work** with note and show refreshed result | 63.9 ms | 242.0 ms |

Desktop ranges overlapped at 225.8–460.4 ms before and 225.8–370.9 ms
after. The phone ranges also overlapped at 1,230.1–1,640.7 ms before and
1,123.9–1,524.1 ms after. A previous build before the removed-item reset
and vehicle label changes measured 280.8 → 287.2 ms on desktop. These
measurements do not establish a repeatable speed improvement.

Page traffic increased from 16 requests and 595,442 encoded bytes to 17
and 599,673 bytes, including a separate 343-byte script for unsaved changes.
Initial API reads stayed at five, including the two grouped reads. API
responses grew from 1,587 to 1,598 encoded bytes. Worker installation
changed from 106 requests and 1,389,365 bytes to 105 and 1,390,127 bytes.

Opening the inspection added one 300-byte read. The first save sent a
159-byte request body. The CSRF token read, save and refresh returned
a combined median of 644 encoded bytes.

## F04-B measurements

The comparison used the F04-A working tree and the F04-B changes on the
same host. The B01 profiles, warmups and alternating runs above gave 45
timed SQLite reads per endpoint, profile and version.

| Read | One vehicle, median ms | Ten vehicles, median ms | SQL before → after |
| --- | ---: | ---: | ---: |
| Account checklists | 2.44 → 2.49 | 2.19 → 2.83 | 2 → 2 |
| Recommendations | 8.27 → 8.85 | 13.65 → 15.37 | 7 → 7 |
| Winter inspection, eight unchecked items | 4.47 → 5.65 | 4.09 → 4.73 | 6 → 6 |

The account and recommendation responses were unchanged. The inspection
grew from 1,190–1,191 to 1,303–1,304 uncompressed bytes with the version
and empty task fields. The vehicle revision varies in length. A separate
[history test](../backend/tests/test_inspection_tasks.py) read one current
link and 26 historical links in pages of 20 and six. Both pages stayed
within six queries on SQLite and PostgreSQL.

Chromium 151 used the same B03 fixture, desktop and throttled phone settings
as F04-A. Five alternating pairs per layout gave 20 fresh visits. The
account cards, alerts and grouped responses matched. All before and after
timing ranges overlapped, so the observed changes may reflect run variation.

| Action | Desktop median | Emulated phone median |
| --- | ---: | ---: |
| Checklists ready | 309.1 → 335.0 ms | 1,730.0 → 1,398.6 ms |
| Open winter inspection | 30.6 → 27.5 ms | 169.1 → 129.1 ms |
| Save **Needs work** and refresh | 85.6 → 58.4 ms | 281.3 → 301.4 ms |
| Open **Plan maintenance** | 15.3 ms | 69.4 ms |
| Create task through refreshed result and confirmation | 62.6 ms | 271.1 ms |

Initial API traffic stayed at five reads and 1,598 encoded bytes. Page
traffic stayed at 17 requests and grew by 1,725 encoded bytes. Worker
installation stayed at 105 requests and grew by 451 bytes. The inspection
read grew from 300 to 306 bytes. Saving a result took three requests with
median responses of 644 → 655.5 bytes combined. Opening the task form made
no requests. Creating the task used a token read, a 255-byte median POST
body and a refresh, with 737.5 median response bytes combined.

## F04-C measurements

The F04-B and F04-C working trees used the same host and dependencies.
The B01 profiles above each had 21 linked tasks on the first vehicle,
one current and 20 historical. Each median represents 45 measured SQLite
GETs per profile and version over three alternating pairs with three warmups
per run. Original response data matched after excluding generated revisions
and the new fields. Revision lengths account for the small byte ranges.

| Read | One vehicle, median ms | Ten vehicles, median ms | SQL before → after | Uncompressed bytes before → after |
| --- | ---: | ---: | ---: | ---: |
| Vehicle header | 2.79 → 3.09 | 3.16 → 3.05 | 3 → 3 | 213–214 → 237–239 |
| First 20 tasks | 4.06 → 3.77 | 3.72 → 4.68 | 4 → 4 | 7,132–7,135 → 9,091–9,098 |
| Current inspection and 20 linked historical items | 6.23 → 6.06 | 5.49 → 6.44 | 6 → 6 | 7,304–7,309 → 8,863–8,868 |

The scheduler read 206 already delivered tasks within five SQL statements
including both ordinary reminder passes on SQLite and PostgreSQL. This
test covers completed deliveries. Eligible deliveries require separate
preference, claim and outcome checks.

Chromium 151 used the same production build procedure and B03 settings as
F04-B. Five alternating pairs per layout gave 20 fresh visits. Timing ranges
overlapped in every comparison. The task comparison used a blank estimate
with notifications off on both versions.

| Action | Desktop median | Emulated phone median |
| --- | ---: | ---: |
| Checklists ready | 401.0 → 324.6 ms | 1,653.6 → 1,546.5 ms |
| Select winter inspection | 33.5 → 47.6 ms | 162.9 → 141.2 ms |
| Save finding through refresh | 80.0 → 70.5 ms | 283.8 → 285.2 ms |
| Open task form | 15.9 → 21.6 ms | 75.9 → 89.7 ms |
| Create task through refresh | 71.1 → 73.5 ms | 319.8 → 281.6 ms |

Initial API reads stayed at five and 1,598 encoded bytes. The page grew
from 17 to 18 requests and from 601,398 to 603,128 encoded bytes. Worker
installation added 918 bytes with 105 requests unchanged. The single
inspection read grew from 308 to 321 bytes. Saving the finding used three
requests and median responses grew from 656 to 665 bytes combined. Opening
the task form made no request. Creating the task still used three requests.
The median POST body grew from 255 to 328 bytes and combined median responses
from 737.5 to 781.5 bytes.

## F04-D measurements

These local comparisons used the F04-C and F04-D working trees, the same
host, dependencies and B01 profiles. SQLite medians cover 45 reads per
version and profile over three alternating pairs, after three warmups per
run. The first vehicle had one current and 20 historical linked tasks.
Responses matched after checking and excluding generated revisions and
the new workshop capability. SQL counts include session and account reads.

| Read | One vehicle, median ms | Ten vehicles, median ms | SQL before → after | Uncompressed bytes before → after |
| --- | ---: | ---: | ---: | ---: |
| Saved vehicle task | 3.33 → 3.46 | 3.44 → 3.49 | 3 → 3 | 449–450 → 470–471 |
| Inspection with linked history | 7.19 → 6.94 | 6.61 → 7.01 | 6 → 6 | 8,862–8,869 → 8,883–8,892 |
| Expand related visits on a task without visits | 3.53 | 4.11 | 4 on demand | 61 |

Each task-originated plan adds one task detail read to the usual workshop
page. Expanding related visits adds one request per page. In a separate
[history test](../backend/tests/test_appointment_followup.py), SQLite and
PostgreSQL returned 22 visits in pages of ten, ten and two. Each visit had
two expenses and four receipts. After checking scope, each page used two
queries, one for visits and one for expenses with receipt names. Opening a
document still incurs the document viewer's own requests.

### Workshop page

Chromium 151 loaded the built workshop page directly in four alternating
desktop pairs per profile. Both versions returned identical checkbox
values, labels and unchecked states for 34 and 334 eligible expenses.
Times below are medians in milliseconds. Combined time adds the two
measured intervals per run and excludes time spent reviewing work.

| Step | One vehicle | Ten vehicles |
| --- | ---: | ---: |
| Open workshop page | 481.3 → 398.5 | 1,007.0 → 582.9 |
| Select Complete visit through expense choices ready | 31.6 → 88.5 | 158.7 → 671.5 |
| Combined | 512.5 → 484.8 | 1,144.0 → 1,288.2 |
| Initial API reads | 8 → 6 | 24 → 6 |
| Initial encoded API bytes | 3,262.5 → 1,433 | 18,899 → 1,435.5 |
| Combined API reads | 8 → 8 | 24 → 24 |
| Combined encoded API bytes | 3,262.5 → 3,252 | 18,899 → 18,899.5 |

Planning alone avoids two or 18 expense pages. Completing a visit fetches
them then, adding a wait at collection. The larger profile took 144.2 ms
longer overall. Combined ranges overlapped on both profiles. A first small
run during other tests measured 748.0 → 823.6 ms to open and 820.9 →
1,027.9 ms combined. The small row above repeats the comparison after
those tests ended. Across both steps, page requests increased by one
(2,066.5 and 2,077.5 more encoded bytes respectively). Worker installation
added one request and 2,780 bytes.

### Inspection page

Five alternating Chromium 151 pairs per layout gave 20 fresh visits to the
small garage with the same B03 desktop and throttled phone settings. The
original checklist text, recommendations, saved result and linked task
matched after excluding the new capability, revisions and timestamps.
All timing ranges overlapped, including the slower phone startup.

| Action | Desktop median | Emulated phone median |
| --- | ---: | ---: |
| Checklists ready | 361.2 → 312.2 ms | 1,322.8 → 1,578.4 ms |
| Select winter inspection | 38.4 → 35.4 ms | 131.7 → 130.4 ms |
| Save finding through refresh | 77.2 → 67.9 ms | 272.8 → 265.5 ms |
| Open task form | 18.6 → 18.8 ms | 77.3 → 77.8 ms |
| Create task through refresh | 77.9 → 60.0 ms | 261.8 → 270.3 ms |

Initial API traffic stayed at five reads and 1,598 encoded bytes. Page
traffic grew from 18 to 21 requests and 603,128 to 606,059 encoded bytes.
Worker installation changed from 105 to 104 requests and 1,391,496 to
1,393,422 bytes. Selecting the inspection used one read (318 → 329 bytes).
Saving a finding and creating a task each used three requests. Median
responses combined for each step grew from 664 to 674 and 781.5 to 792
bytes respectively. Opening the task form made no request. No workshop
history loaded during these steps.
