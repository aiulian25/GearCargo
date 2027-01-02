# Portable personal backups (version 4.16)

A personal backup is a copy of vehicle data and portable preferences. It does not
replace an administrator's full database/media snapshot or the separately stored
keys needed for system recovery. Keep a verified system snapshot before destructive
maintenance. JSON/ZIP files are plaintext unless you enable optional backup
passphrase encryption (`.gcb`). See [protection and key recovery](BACKUP_ENCRYPTION.md).

## Included data

The explicit contract is `app/services/backup_schema.py`: `MODELS`, `FIELDS`,
`LINKS`, `EXCLUDED_COLUMNS`, `PREFERENCE_FIELDS` and `PREFERENCE_JSON_KEYS`.
It does not use frontend/display serializers. Its regression test fails when a
mapped column is added without an explicit backup decision.

- Vehicles: specifications, dimensions, units, purchase data, budget, maintenance
  intervals, display/archive state, stored analytics and timestamps.
- Fuel, service, repair, tax, parking and consumable records: all current stored
  fields, including zero/null values, currency, warranty details, recurrence and
  notification flags. Money/decimal quantities are JSON strings to avoid float
  rounding.
- [Charging sessions](#charging-sessions), including meter evidence, tariff, fees and final bill.
- [Legacy electric reviews](#legacy-electric-reviews), including the original fuel evidence and decision history.
- Insurance: policy details, coverage, contacts and document/renewal relationships.
- Reminders: mileage/date, recurrence, completion, dismissal, snooze, translations,
  notification settings/state, service links and selected maintenance inputs. Remote CalDAV
  event IDs, credentials, versions and conflict snapshots are not portable.
- Vehicle inspection results, notes and task links, including prior inspections and removed custom items.
- Tasks, estimates, reminder choices, delivery state and due-feed dismissals.
- Attachments: metadata, OCR text/state, expiry and notification state, VIN text,
  tags, timestamps, vehicle/entry links. Server disk paths are never copied.
- Language, timezone, theme, currency, units, date/country/location preferences,
  notification switches, seasonal-checklist progress/settings, saved dashboard
  layout and [home charging tariff](#home-charging-tariff). Notification-email
  identity, verification and consent stay local.

IDs in the archive are source identities and relationship keys within their namespace. Every restored row belongs to the
signed-in destination account and uses destination database IDs. Tax-to-policy,
policy renewal/document, reminder-to-service, attachment (expense, reminder or to-do) and dismissal
references are remapped. A fresh-account restore retains distinct records even
when their dates and amounts happen to match.
Attachment and insurance-document links must agree with their parent owner and
vehicle. Unambiguous omitted vehicles are derived during import; contradictory
links are rejected before mutation. Export also rejects inconsistent historical
links. See [Attachment parent consistency](ATTACHMENT_CONSISTENCY.md) for the
read-only review report and explicit repair options.

## Files and completeness

ZIP with files includes one member per attachment and each current vehicle photo.
An explicit media inventory records the archive member, source record, byte count
and SHA-256. The JSON data has its own manifest checksum. Missing source files
make a full ZIP export fail rather than silently produce an incomplete backup.
Full version-4 ZIPs with missing/corrupt declared members are rejected before
record import. File paths and MIME types are reconstructed, not trusted from the
source installation. Identical file content can share a destination file, while
same-named files with different content remain distinct.

JSON and ZIP with files disabled are **data-only** backups: attachment metadata,
OCR and links survive, but file downloads are unavailable until files are supplied
by replaying a full ZIP from the same source or through the document workflow. Vehicle photos are omitted. The backup and
restore result explicitly identify this limitation. A restored document with
missing bytes still has its metadata; attempting to download it returns the
existing file-not-found response.

A ZIP backup is made only when an import of this installation would take it back.
The limits of an import (20,000 records, a 16 MiB data document, 600,000 values,
and the archive limits listed in the README) are checked on every backup before
it is stored, sent or counted: Back up now, the scheduled backup and the ZIP
download. A backup beyond a limit fails with the limit named. Nothing is stored
or sent, earlier backups are not rotated away, and the scheduled run reports a
failure, not a success. To keep a copy of the records then, use the CSV exports in
Settings → Data & Backup, or remove records you no longer need and back up again.
The JSON export of the API still returns every record; beyond a limit it carries
the warning `not_restorable`, because an import will refuse that file.

## Account and server data intentionally excluded

Personal restore does not change account identity/profile/avatar history, passwords,
2FA/recovery material, permissions/limits, API keys, sessions, notification-email
consent/verification, push subscriptions, calendar credentials/feed tokens,
external-backup destinations, backup schedules/history, public report capabilities,
security/consent/delivery logs, pending deletion cleanup, server settings or shared fuel-price datasets.
Calendar delivery intents and deletion tombstones are also excluded: their
account, source and record identities belong to the original installation. Full
database backups include them. See [Calendar synchronization](CALENDAR_SYNC.md)
for reconciliation after restore and queue rollback limits.
Scheduled-job cursors and scheduled notification/upload intents are excluded
from personal backups and included in full database backups. Their ownership,
delivery and rollback semantics are described in [Scheduled jobs](SCHEDULER.md).
These are account/security/operational state, not portable vehicle records.
The unused legacy `FuelEntry.receipt_image` path is excluded; current receipt files
and metadata are Attachment records. Vehicle photos use the media inventory;
attachment disk paths and entry discriminators are reconstructed.

Portable preference keys are allowlisted. Unknown future preference keys and
credentials are never automatically exported from the open account JSON field.
On import the allowed preferences overwrite their corresponding destination values;
unrelated account/integration settings remain intact. No external requests are
made by restoration.

## Maintenance intervals

JSON and ZIP backups keep each vehicle’s `maintenance_intervals` and distance
unit together, including for archived vehicles. Custom intervals are whole
numbers from 1 to 500,000 in that unit. A quoted number fails validation.
The value `"disabled"` marks a component as **Not applicable**. An omitted
component inherits its default. Setting the entire map to `null` restores
all defaults. A restore never selects a template from the vehicle’s fuel
type. Legacy intervals with missing units retain that unknown unit.

Replaying an unchanged backup in either **merge** or **replace** mode keeps
subsequent local edits, including resets. Older releases that accept only
numbers reject backups containing disabled components. Keep a pre-upgrade
backup for rollback and restore newer files with a compatible reader.

## Selected maintenance reminders

Format 4.9 includes the selected part, source service when available,
starting date and reading, calendar and distance intervals, and whether
the owner edited the reminder separately. A selected reminder with a
mileage threshold can have no due date. Ordinary reminders still need a date.
Deleting a source service preserves the selection as a manual choice.

JSON and ZIP restores remap service links to the destination vehicle.
Restore checks units and calculated thresholds, preserves manual changes
and rejects duplicate occurrences or multiple open selections for a part.
Older archives remain readable without these fields. A 4.8 reader cannot
restore a 4.9 export. Keep a system snapshot from before the
[upgrade](MAINTENANCE_TEMPLATES.md#upgrade-and-recovery) for rollback.

## Vehicle inspections

Format 4.10 adds `inspection_results` to personal JSON and ZIP backups.
Each saved item carries its checklist, season year, inspection number, item
ID, custom wording if applicable, outcome, optional note and timestamps.
Restore remaps vehicles, checks complete reset groups and rejects duplicate
items. A merge can extend a recognized open inspection. A conflicting
inspection already occupying that number needs review.

Versions through 4.9 retain their original account progress without
inventing vehicle results. Older readers cannot restore 4.10 exports.
Keep a pre-upgrade system snapshot for
[rollback](VEHICLE_INSPECTIONS.md#upgrade-and-recovery).

## Inspection tasks

Format 4.11 includes `todo_id` and the UTC timestamp `task_linked_at` on
every inspection result. Both are null before a task is created. The task
ID references one task on the same vehicle and can belong to only one
result. Deleting the task clears its ID and leaves the timestamp so history
can still show **Task deleted** after a restore.

JSON and ZIP restores remap task and vehicle IDs. Validation rejects missing,
reused or mismatched tasks and link times outside the inspection. Repeating
an import preserves the original links. A later inspection can bring its own
task. A merge cannot add a new task to a result that the destination keeps
or has removed, because that would leave the task unlinked. Restore into a
fresh account to recover that snapshot in full.

Version 4.10 inspections load with both fields empty. GearCargo never guesses
links from matching titles.

## Task estimates and reminders

Format 4.12 adds `estimate_amount`, `estimate_currency`, `reminder_enabled`
and `notification_state` to each task in JSON and ZIP backups. Restoring a
zero estimate preserves the zero and the stored currency. Both fields must
be null when the estimate is absent. Reminder opt-in requires a due date.

Restore validates the delivery state against the task's due date. Accepted
channels stay silent, including after a repeat import. An interrupted
delivery can retry after its claim expires. A local opt-out survives an
unchanged repeat import. Readers through 4.11 cannot restore 4.12 exports.
When restoring older exports, GearCargo leaves estimates absent and task
reminders off.

## Charging sessions

Format 4.13 adds a `charging_entries` list to every vehicle in JSON and ZIP
backups. Each row preserves the session date, vehicle-unit odometer, location
type, site, charger type, energy source and measurement point, charge level,
session order and history completeness. Decimal strings preserve kWh to
three places, tariff to six and fees and money to two. The final bill,
effective amount, currency and cost basis travel together. An unknown price
stays null. A free session keeps its zero. If a charging expense is missing
its session details, export stops so the owner can investigate the missing
record before relying on a backup.

Restore checks the [charging rules](CHARGING.md#cost-and-energy-totals)
before inserting records. It rejects inconsistent costs and values that
would require rounding. Vehicle and receipt links move to destination
IDs. Replaying the same source preserves local edits and distinct sessions
on the same day. JSON retains receipt metadata and ZIP with files also
retains the bytes.

Backups up to 4.12 load without charging sessions. A server with charging
writes disabled can export and preview backups containing sessions. It can
restore unedited historical charging decisions from the review workflow.
If the archive also contains ordinary sessions or sessions edited after
review, the entire import stops before writing records. Restore those
archives with charging writes enabled.

Format 4.15 adds `electric_odometer` to each charging session. This is a
plug-in hybrid’s cumulative electric-only reading in the same unit as
the vehicle odometer. A zero reading is preserved. A missing reading
stays null, including when restoring formats 4.13 and 4.14. Restore
requires a known vehicle distance unit and a total odometer reading at
least as high as the electric reading. A later change to the vehicle’s
fuel type leaves the original evidence intact. Efficiency figures are
recalculated from the restored sessions.

Readers through 4.14 cannot open 4.15 exports. Keep a verified backup
from before the upgrade. Database rollback stops if any session has an
electric odometer reading, including zero.

## Home charging tariff

Personal JSON and ZIP backups include `user.preferences.preferences.home_charging_tariff`
when the owner has set a default. It pairs the price per kWh, including zero,
with its currency. Restore uses this suggestion for future home charging
drafts. Each recorded session keeps its own tariff and bill.

An older archive without the preference leaves the destination default intact.
Export omits an unreadable stored setting. Restore rejects a malformed tariff,
a price requiring rounding beyond six decimal places or an unsupported currency
before writing records. Use a reader that understands this optional preference.
Earlier releases can reject the key even if they support format 4.14.

## Legacy electric reviews

Older fuel purchases labelled electric remain pending until the owner
confirms a quantity in kWh or corrects the fuel type and volume. Restore
keeps the original quantity as recorded, even when the vehicle displays
gallons. An unknown price or currency stays unknown. A recorded zero
remains zero.

Format 4.14 stores an optional `electric_review` on the single fuel or
charging expense in both JSON and ZIP. It includes the original fuel
values, dated decisions and undo events. The source's private receipt path
and revision number stay local. Restore remaps the purchase, its receipt
links and source identities together. Use ZIP with files for the receipts
themselves.

Restore checks the history and compares the evidence against any decision
that can still be undone or confirmed again. A later edit leaves the history
visible and keeps undo unavailable. Replaying the same archive preserves
the local decision. When older and newer backups disagree on the category
of a purchase, the preview flags the conflict. Keeping the existing record
retains one expense and its local history.

Readers through 4.13 cannot open 4.14 exports. Keep a verified pre-upgrade
snapshot for rollback.

## Dashboard layout and favourite vehicle

Personal JSON and ZIP backups include `user.preferences.preferences.dashboard_layout`
when the account has a saved layout. The layout has its own version, currently
`1`, within backup format 4.16. It preserves widget order and visibility, pinned
actions and an optional favourite vehicle. A restore appends newly introduced
widgets with their default visibility. An export skips an unreadable stored
layout and keeps the rest of the backup. A malformed layout in an incoming
archive fails validation before the restore writes account data.

Both **merge** and **replace** use the archive’s vehicle mapping to find the
favourite. This also works when a previous import already created the vehicle.
If the source vehicle is missing or archived, or the mapped vehicle is unavailable,
archived or owned by someone else, the restored layout has no favourite. A
matching number alone cannot select another vehicle. Choosing a favourite does
not reorder the garage.

An older backup without this preference keeps the destination’s existing layout.
Both modes clear an unavailable local favourite before assigning IDs to new
vehicles, so reusing a deleted vehicle’s number cannot silently select a new one.
Restore a saved layout with a GearCargo release that recognises all its widgets.
Earlier readers can reject the additional preference or an unknown widget even
if they support format 4.8. For example, an older four-widget layout gains a
hidden [fleet forecast](DASHBOARD_LAYOUT.md#fleet-cost-forecast) on restore.
An export containing `fleet_forecast` needs a reader that supports it, even
when the forecast is hidden.

## Versions, legacy data and merge behavior

New exports use `version: "4.16"`, `format: "gearcargo-user"`. This version is
separate from the administrator system archive format. Version 1.0 (including
unversioned files) and 2.0 remain readable through an adapter. Unknown versions,
collections or missing required version-4 fields are rejected with a field/path
error instead of an apparently successful partial import. Export version 4 requires
a version-4-capable release to restore; retain old source archives when rolling back.

Older exports omitted consumables and many fields. They cannot be repaired by an
importer. Restore reports missing fields and unmatched references. Missing legacy
currency/distance units are stored as unknown (`NULL`), rather than guessed from
EUR/km defaults. Review those records explicitly; existing display code may still
show a fallback unit. Zero values are not replaced by aliases or defaults. Legacy
unmatched policies are skipped with a count and warning rather than reassigned.
Invalid required records fail validation; todos are no longer silently discarded.

Restoring into a fresh account is the lossless recovery path. Merging now uses
owner-scoped source identities, never date/amount equality. Version 4.2 includes
a source namespace and active source metadata. Preview distinguishes exact
replays, possible duplicates and changed-source conflicts. Explicit keep-existing
decisions preserve destination values; `replace` follows the same non-destructive
rules. See [Import identity and review](IMPORT_PROVENANCE.md) for source labels,
legacy limitations, migration, portable provenance and conflict handling.

Record import and file publication now use a durable recovery journal and one
outer database transaction. Interrupted restores recover the previous state or
retain a verified committed restore; unresolved recovery keeps data access in
maintenance. See [Restore recovery](RESTORE_RECOVERY.md) for storage requirements,
startup recovery, system archives and operator instructions. Checksums detect
accidental corruption, not authenticity or encryption. Existing ZIP size/path
safeguards remain.

## Storage per account

Each account that is not an administrator may keep `USER_STORAGE_LIMIT_MB` (default
10 GB, `0` turns it off) of attachments and stored backups together. A new file that
would go over it is refused with HTTP 413 and code `STORAGE_LIMIT_REACHED`: an
attachment, a stored upload, a scheduled backup, Back up now, an export saved to
storage, the local copy of an external restore, and the files a restore or import
adds. A photo that is converted on upload (HEIC/HEIF) is held to the limit at the
size it is stored at. Nothing is deleted to make room. A full backup holds every attachment, so
keeping ten needs about twelve times the attachments. Administrators see each
account's usage in User Management. A stored upload passes the same checks as a
restore before it is kept.

Files of one account are admitted one at a time: each is checked against the limit
and written while the account's lock is held, so simultaneous uploads and backups
cannot go over it together. A second write waits for the first; other accounts are
not held up. The lock is an empty `storage-<account id>.lock` file in the restore
state folder (`BACKUP_FOLDER/.restore` unless `RESTORE_STATE_FOLDER` is set), which
every web worker, scheduler and queue worker must share — see
[Restore recovery](RESTORE_RECOVERY.md) for what that folder requires. The files
are safe to leave in place; do not delete them while the application is running.

## Schedule settings that are no longer selectable

A scheduled personal backup is always a full archive, saved on the server and
sent to the enabled external destinations. `GET /api/backup/schedule` still
returns three older fields, `backup_type`, `cloud_enabled` and `cloud_provider`.
They are deprecated and read-only in effect: nothing in the scheduler acts on
them, and there is no cloud-provider or incremental backup.

`PUT /api/backup/schedule` accepts each of them only with its stored value or
the supported one (`full`, `false`, `null`). Any other value is refused with
HTTP 400, `field` naming the option, and nothing in the request is saved. A
client that sends back what it read keeps working. A schedule saved by an
earlier release with another value keeps it until it is set to the supported
one; stored values, archives and history are not changed.

## Retention of stored backups

Backup Settings has two limits, **Keep backups for (days)** and **Maximum
backups to keep**. Back up now and the scheduled backup end with the same pass
over the account's stored `.zip` and `.gcb` files:

- A stored backup is removed when it is beyond the maximum count **or** older
  than the days. Age is the file's modified time; files are ranked newest first.
- The newest stored backup is always kept, even when it is older than the days.
- A backup that is still being written, or that a scheduled external delivery
  has not sent yet, is skipped until a later run.
- The history row goes with the file it names, in the same run. A file that
  cannot be removed keeps its row, is logged as a warning and is tried again
  next time.
- The pass is part of the run that stored the new backup. An expired file is
  first set aside in its folder under a hidden name (`.retired-…`) and removed
  only once that run has been saved; if the run is not saved the file goes back
  under its own name with its history. A file still set aside after a crash is
  put back or removed by the next pass, whichever the history says.
- A history row of a run that failed before storing a file is removed once it
  is older than the days. A row naming a file that is already missing is left
  for review, and a row for a cloud copy is never touched.
- A missing, zero or invalid limit counts as 10 backups or 90 days. That includes an
  account that has never saved backup settings: its first Back up now after this
  change removes stored backups beyond ten or older than ninety days, and saves no
  settings for it. Earlier releases skipped the pass for such an account, so its
  stored backups only grew. Download any older backup you want to keep first.

The pass runs only after a backup of that account. Nothing else removes
personal backup history: the daily cleanup no longer deletes rows older than 90
days, and the administrator's maintenance cleanup leaves stored backups and
their history alone. System archives and another account's files are outside it.

In earlier releases a scheduled run removed files by count alone. With these limits a
scheduled run now also removes stored backups older than the days, the newest
excepted. Raise the days first if older copies must stay.

## Restore result

All personal restore entry points (upload, stored backup and external ZIP) return
the existing `imported` object, extended with every supported collection count,
`source_version`, `format_version`, `media_included`, `skipped_records` and
structured `warnings` (`code`, `path`, `message`). The settings screen keeps this
result visible until the user explicitly refreshes. It reports legacy gaps,
missing files and retained merge matches instead of immediately reloading after
an unconditional success toast.

Version 4.1 adds nullable completion-origin links to reminders and todos so each
completed occurrence keeps at most one successor after recovery. Version 4.0
archives remain accepted with those links unknown. Historical duplicates are
preserved. Local record revisions and operation receipts are not portable: newly
restored records receive fresh revisions, and existing local receipts remain
bound to their original account. Full database backups include both. After a full
database rollback, suspend offline replay and review pending browser work before
resuming; a database snapshot cannot remember operations committed after it.

GC-019: version 4.3 adds nullable `purchase_currency`. Versions 4.0–4.2 remain readable; their missing purchase currency stays unset, and such a price is treated as being in the owner's currency. Existing source identities with unknown currency remain replay-compatible. A rollback to an older application requires retaining the original older backup.

GC-021: version 4.4 adds reminder `repeat_mileage`, `recurrence_anchor_date` and `notification_state`. Per-channel outcomes survive personal restore so a successful push does not suppress a failed email retry, and restoring a reminder does not repeat its acknowledged channels. Dispatch claims expire after 30 minutes; they contain no transport credentials. Versions 4.0–4.3 remain readable. Their old `last_notified_at`/`mileage_notified` flags cannot prove delivery: reminders carrying those flags are treated conservatively as legacy delivery unknown, without automatically resending. An explicit reschedule or snooze opens a new notification cycle. Old recurring mileage reminders retain a null interval and require an explicit next threshold or an interval chosen by the owner. Restored dates and mileage stay in the vehicle's stored units. Keep an older compatible backup before rolling back an application or schema; older releases do not understand format 4.4 or its delivery state.


Version 4.5 adds tire sets, four permanent tire identities per set, fitment/rotation events and tread readings. Purchase expenses and receipts remain in their existing collections and are linked rather than copied. The importer remaps purchase/set/tire/vehicle IDs and validates chronology and position membership before writes. Versions 4.0–4.4 remain readable with empty tire collections. See [tire lifecycle and recovery](TIRES.md).


Version 4.6 adds workshop appointments, checklist/due-work links and completed visit expense links. Existing expenses and receipts remain single records. Restore remaps all links and validates time zones, states and owner-local relationships; formats 4.0–4.5 remain readable without newer collections. See [workshop visits](WORKSHOP_VISITS.md).

Version 4.7 adds selected statement batches, transactions and signed allocations. Restore validates relationships and exact balances; formats 4.0–4.6 remain readable without statement collections. Statement metadata never creates financial totals. Source deletion preserves expenses; previously saved archives retain their own copies. See [statement reconciliation](STATEMENT_RECONCILIATION.md).

Version 4.8 no longer contains saved predictions, the links from workshop tasks and dismissals to them, three unused fields (`prediction_accuracy_score`, `last_prediction_at`, `ocr_populated`) and one unused notification switch. Formats 4.0–4.7 remain readable: that data is dropped on import, and a workshop task that was made from a prediction is restored as a plain task with its title.

Version 4.9 adds [selected maintenance reminders](#selected-maintenance-reminders)
and retains support for formats 4.0–4.8.

Version 4.10 adds [vehicle inspections](#vehicle-inspections) and retains support for formats 4.0–4.9.

Version 4.11 adds [inspection tasks](#inspection-tasks) and retains support for formats 4.0–4.10.

Version 4.12 adds [task estimates and reminders](#task-estimates-and-reminders) and retains support for formats 4.0–4.11.

Version 4.13 adds [charging sessions](#charging-sessions) and retains support for formats 4.0–4.12.

Version 4.14 adds [legacy electric reviews](#legacy-electric-reviews) and retains support for formats 4.0–4.13.

Version 4.15 adds [electric odometer readings](#charging-sessions) and retains support for formats 4.0–4.14.

Version 4.16 adds `reminder_id` and `todo_id` to each attachment and retains support for formats 4.0–4.15.
A document saved on a reminder or to-do is restored on that task. An attachment names at most one of
`entry_id`, `reminder_id` and `todo_id`, and has its task's vehicle. Older formats restore with both
task links null: a number alone cannot say which record a document was meant for. Readers through 4.15
cannot open 4.16 exports. Database rollback stops while any document is linked to a task.
