# Charging sessions, energy and historical fuel records

**[Charging roadmap](../PERFORMANCE_AND_FEATURE_ROADMAP.md#f05-electric-and-plug-in-hybrid-vehicles).**
F05-B added storage, an online API and personal backups. F05-C includes
saved sessions in expenses, recent activity, history and report totals.
F05-D adds [online review](#historical-review-and-one-expense) of old
electric-labelled fuel records. F05-E adds [charging forms](#record-a-charge)
to both fuel shortcuts and the vehicle's charging history.
F05-F adds [offline saves and receipt recovery](#save-a-charge-offline).
F05-G adds [charging comparisons](#compare-charging-and-fuel).
F05-H adds [charging CSV, reports and charts](#export-and-report-charging).

**Keep one expense per session.** A bill can establish spending
without establishing energy. A meter can establish energy without a price
or an odometer. An efficiency figure needs a complete measured interval.
Assess these three questions independently.

## Record a charge

1. Open **Add fuel** from the garage or the vehicle. Select a vehicle if
   prompted. Electric vehicles open the charge form directly. For a hybrid,
   choose **Electricity** or **Fuel**. Switching with a draft asks before
   discarding changes. You can also select **Add charge** in charging history.
2. Choose **Home** or **Public**, check the date and enter the energy in kWh.
   Select metered or estimated and, if known, identify the meter. A receipt
   showing only a bill can leave kWh empty. An odometer reading uses the
   vehicle's distance unit. Liquid volume settings have no effect.
3. Enter a tariff per kWh and any fixed fees to preview the calculated
   cost. A billed total replaces that calculation, including fees. Enter
   **0** for free charging. A comma or dot works as the decimal separator.
   Use up to three places for energy, six for tariffs and two for money.
4. For home charging, **Save as home tariff** saves the current rate and
   currency to this account immediately. **Clear home tariff** removes
   the suggestion. Neither action saves the session or changes its draft.
   New home drafts use a matching currency only. Public prices are separate.
   Editing an existing record starts with its own rate, even when blank.
5. For a distance comparison, select **Efficiency readings (optional)**.
   Enter the battery level after charging and the odometer. Number multiple
   charges on the same day in their actual order. Choose **All charges
   recorded** only if you know the history since the previous charge is
   complete. On a plug-in hybrid, enter the cumulative electric-only
   odometer if the vehicle provides one. Leave estimates and trip readings
   out of this field.
6. Optionally attach a photo or PDF and choose **Save**. A reviewed fuel
   receipt can supply a date and bill after switching to electricity.
   Check the details again. The form never converts a volume to kWh.
7. Edit from **Expenses** or **Timeline**. Delete from **Expenses** and
   choose whether to keep the documents. The original filter is retained.

## Save a charge offline

Open the app online first so the device can save the vehicle details
and verify your sign-in. With the updated app and service worker you can
start a charge for a cached vehicle, finish an already open edit or
delete a displayed charge while keeping its documents. Opening history
or a new edit, changing the home tariff and deleting the attached files
require a connection. A charge started offline has no suggested home
price. Enter the rate or the final bill. Reconnecting preserves your input,
including efficiency readings. The comparison requires a connection and
uses only sessions already confirmed by the server.

Select **Save** and wait for confirmation before closing the app. **Saved
on this device** means the change is waiting to sync. A receipt and the
charge are stored together. **Synced** means the server confirmed the
link. A charge may appear in totals before its file arrives. Check
**Settings → Sync status** before submitting the same expense again.
If another edit arrived first, compare the amounts in **Review drafts**
and explicitly approve your change. The original account must sign in
online to resume a draft after sign-out.

If the form says it requires internet, reconnect and refresh to get the
updated worker. Until then, stay online through the save. Retry from the
same form to reuse an existing upload. A file uploaded before a failed
save remains in Documents. Closing an unsaved form can lose your changes.
See [receipt recovery](RECEIPT_DRAFTS.md#charging-receipts) for conflicts.

## Charging record

Use one vehicle-owned [entry](../backend/app/models/entry.py) of type
`charging` with its own [detail record](../backend/app/models/charging.py).
Keep electricity out of
[fuel entries](../backend/app/models/fuel.py), tank capacity, MPG,
fuel prices and the liquid full-to-full calculation.

| Field | Meaning and validation |
| --- | --- |
| Identity | Keep owner, vehicle, entry ID, revision, timestamps, notes, receipt references and import identity. Different sessions on the same date are valid. A retry of one operation keeps the original ID. |
| `date` | Calendar day the session ended, selected by the owner. Store [YYYY-MM-DD](date-semantics.md) without a timezone shift. Use the original expense day for historical records. |
| `location_type` | Choose `home` for private residential charging or `public` for an external charging site. Keep unknown historical locations unclassified and out of comparisons by location. A site label and charger type (AC, DC or unknown) are optional. Neither sets a tariff or proves a reading. |
| `energy_kwh` | Decimal (10,3), 0.001–9,999,999.999 kWh when present. Missing energy is null. A fee-only or bill-only record may have no kWh. A free charge can have positive kWh. |
| `energy_basis` | `metered` for a session meter or itemised supplier reading, `estimated` for an owner-confirmed approximation, `unknown` when kWh are absent. An unconfirmed suggestion stays a draft. |
| `measurement_point` | For metered energy, identify the dedicated supply meter or charger output. Preserve unknown points separately. Do not convert a battery percentage, rated capacity, duration or kW into measured kWh. |
| `tariff_per_kwh` | Optional nonnegative decimal (12,6) in the record currency per kWh. Save the chosen rate with this session. Changing a home default affects future drafts only. |
| `fixed_fee`, `billed_total` | Decimal (10,2) in the same currency. Fee is nonnegative, zero when none. A supplied bill is the final amount including fees, discounts and taxes. Allow a signed final amount for a credit. Never make energy negative. |
| `currency`, `amount`, `cost_basis` | Keep the source currency. Store one effective amount, decimal (10,2), with basis billed, calculated, preserved historical or unknown. Null means price incomplete. Keep explicit zero. |
| `odometer` | Optional whole reading at session end, 0–2,147,483,647, in the [vehicle unit](UNITS.md#distance-contract). Preserve zero. Never change it when a display preference changes. Charge history must participate in the vehicle unit lock. |
| Measurement evidence | Record the end-of-charge level if known (0–100%), the actual order of same-day sessions when needed, and whether the intervening charge history is complete. Leave unsupported evidence unknown. |
| `electric_odometer` | Optional cumulative electric-only distance on a plug-in hybrid. Enter a whole number from zero through the total odometer at that session, in the same vehicle unit. An existing reading survives a change in vehicle type and can be cleared. |

Require at least an energy quantity or a final bill on a new record.
For a fee-only session with no energy, enter the final amount charged.
Use [decimal validation](DATA_VALIDATION.md#client-contract) on input, check
range before and after rounding half up to the field scale, and reject a
positive quantity that would round to zero. Preserve exact values on restore.
Reject unsupported currency precision on new writes. Default a new record
to the account currency and keep the saved currency on edits.

## Storage and editing API

The [charging routes](../backend/app/routes/charging.py) require sign-in.
Each request is scoped to the owner and vehicle. Responses are private
and marked `no-store`. Use the collection
`/api/vehicles/{vehicle_id}/charging` and append `/{entry_id}` for one session.

| Method | Behaviour |
| --- | --- |
| GET collection | Returns `entries`, `total`, `pages`, `current_page` and `per_page`. Pages start at 1 and default to 20 rows, with a maximum of 100. The latest date comes first, then the highest ID. This display order does not establish actual charging order. |
| POST collection | Supply a date, location and at least a final bill or positive kWh with an explicit energy basis. Returns 201 with the saved `entry`. |
| GET item | Returns the session, revision and attachment references. Unowned or mismatched resources return 404. |
| PUT item | Send only the fields to change. Returns 200 with the saved `entry`. The server validates the resulting session and recomputes the single cost. Clear a bill or tariff with null. Set a fee to zero to remove it. |
| DELETE item | Removes the session. Uploaded documents stay in the vehicle's documents by default. Use `?documents=delete` only after an explicit choice to delete them too. |

For an existing receipt, send both `receipt_attachment_id` and
`receipt_revision` with the session, including a date and currency on
creation. The server accepts an eligible, unlinked document on this
account and vehicle. It links the receipt and saves the session in one
transaction. Image or PDF upload is a separate online operation.

The account endpoint `/api/vehicles/charging-defaults` accepts GET and PUT.
PUT takes `tariff_per_kwh` and `currency` together. Set both to null to
clear. Both responses include the pair and `enabled`. This setting lives in
existing [account preferences](USER_BACKUPS.md#home-charging-tariff) and
is deleted with the account. Removing a vehicle leaves the suggestion
available to the other vehicles. Session writes never look up this rate.

For example, this public charge has a calculated amount of `"6.50"`.

```json
{
  "date": "2025-04-30",
  "location_type": "public",
  "energy_kwh": "20.000",
  "energy_basis": "metered",
  "measurement_point": "charger",
  "tariff_per_kwh": "0.250000",
  "fixed_fee": "1.50",
  "currency": "GBP"
}
```

An edit with `{"billed_total":"6.20"}` changes the same record to `"6.20"`.
The server returns decimals as fixed-scale strings or null and derives
`amount`, its alias `cost` and `cost_basis` (`calculated`, `billed` or
`unknown`). It rejects caller-supplied totals other than `billed_total`.
Metered energy may specify `supply` or `charger` as the measurement point.
The default is `unknown`. A bill without energy uses `energy_basis: "unknown"`.
Optional evidence includes `site_name`, `charger_type` (`ac`, `dc` or
`unknown`), `end_charge_percent` to two places, a positive `session_order`,
and `history_complete` (true, false or null). The optional `electric_odometer`
requires a total odometer on the same charge. A new odometer reading requires
a known vehicle unit. It can raise the current mileage. Editing or deleting
a session never lowers the current mileage.

Use the [operation key and revision headers](MUTATION_RETRIES.md#request-contract).
An edit or deletion without a quoted `If-Match` revision returns 428.
A stale revision returns 409 with the current owned session. Reuse the
original key and request when retrying after a lost response. A new session
on the same day needs its own key. Writes lock the vehicle before checking
archive state and session revision. Archived vehicles remain readable, with
writes rejected until restoration. Permanent vehicle and account deletion
include both the session and its associated documents.

Removing a charge or moving it past another can leave a gap. The server
clears the affected prior confirmation on the following session and advances
its revision in the same transaction. With ambiguous order this may affect
several possible successors. A moved session also needs fresh confirmation
if its neighbours change. Check **Charges since the previous entry** on the
affected records before relying on the revised interval.

## Upgrade and recovery

Take a verified system backup before applying `flask db upgrade`. The
[migration](../backend/migrations/versions/f05b_charging.py) follows
`f04c_task_options` and adds an empty table. It leaves existing fuel rows
alone. The [F05-D migration](../backend/migrations/versions/f05d_electric_review.py)
adds review history and permits an unknown historical location. It clears
invalid fuel measurements through the next usable liquid full tank, resets
affected vehicle caches and advances revisions on changed records. It leaves
the original quantities, prices and expense categories intact. Upgrade the
API, scheduler and backup readers before serving the new client.
The [F05-G migration](../backend/migrations/versions/f05g_electric_odometer.py)
adds a nullable electric odometer. Earlier sessions start with no reading.
[Personal backups](USER_BACKUPS.md#charging-sessions) have carried it since format 4.15.
Older formats still import. Readers through 4.14 cannot open exports from 4.15 on.

F05-E uses the existing schema. Online writes default to enabled.
Set `CHARGING_WRITES_ENABLED=false` during a mixed-version deployment
or to pause changes. Both session and home tariff writes then return
403 `CHARGING_DISABLED`. Reads, exports, import previews
and review of existing purchases stay available. Validated, unedited charges
from historical review can be restored. An archive containing ordinary
sessions or subsequently edited charges requires charging writes enabled.

Stop writers before rollback. Downgrading to `f05d_electric_review` stops
if any electric odometer reading exists, including zero. Preserve the
current data and use the separate recovery procedure below in that case.
Downgrading to `f05b_charging` is possible
only without review history or unknown locations. Cleared measurements
stay empty. The older downgrade to `f04c_task_options` also requires no
charging records. If any guard stops the downgrade, retain the database
and media, restore the pre-upgrade snapshot separately and reconcile later
changes before switching traffic. Undo preserves history, so it does not
remove the rollback guard.

## Cost and energy totals

1. If a final bill is present, use it, including zero. Otherwise, with both
   a confirmed quantity and tariff, use
   `round_half_up(energy_kwh × tariff_per_kwh + fixed_fee, 2)`.
   Multiply the stored decimal inputs at full precision. Round once at the
   end. Show a calculated cost as such, including when it uses estimated
   energy. Replacing it with a bill updates the same expense.
2. With incomplete price information, show **Cost unknown**. A known fee
   alone cannot establish the full price. Require a final bill for tiered
   or time-based pricing that the simple formula cannot represent. Keep the
   session visible, flag the subtotal incomplete and omit its unknown amount.
   The charging serializer and ledger preserve null before the generic
   money fallback can turn it into zero. A failed read is an error.
3. Use the [ledger rules](FINANCIAL_TOTALS.md) for dates through UTC today,
   account and vehicle scope, archive selection and one exchange-rate
   snapshot. Convert and round each source amount to display cents before
   summing. Disclose missing conversion for a nonzero cost. Never substitute
   another currency. Zero needs no rate. An incomplete cost total cannot
   support a cost per distance.
4. Sum known kWh by session date, keeping metered and estimated subtotals
   separate. Flag missing quantities. Include free sessions and sessions
   without an odometer. Separate supply readings from charger output for
   comparisons. Do not count the same energy at two meters. A receipt, fee,
   statement allocation or tariff breakdown never creates an extra expense.

### Reading charging costs

Both [ledger paths](../backend/app/services/expense_ledger.py) use the
single stored amount. See [financial totals](FINANCIAL_TOTALS.md#charging-costs)
for currency and completeness fields. A dashboard transaction opens the
charging timeline at the matching record. The vehicle's year-to-date
charging card opens its expense tab. The tab and timeline show the original
price, location, billed or calculated basis and the recorded kWh when known.
The [expense page](../backend/app/services/expense_views.py) also shows the
converted cost when available. Archived vehicles and installations with
charging writes disabled keep their history read-only.

Use `type=charging` on the vehicle timeline or `category=charging` on
expense records. The combined timeline includes a positive `charging_count`
even when every charge falls outside the current page. A connection is
required for [charging details](PRIVATE_BROWSER_DATA.md#storage-inventory).

## Export and report charging

Use **Settings → Data & Backup → Export / Import CSV → Charging** to
download a spreadsheet or preview an import. For a mixed fleet, export
**Fuel** separately. Each file can contain several vehicles. Both exports
are unencrypted and can include notes. Keep the original files private.

| Source | What GearCargo can preserve |
| --- | --- |
| [Personal JSON or ZIP](USER_BACKUPS.md#charging-sessions) | Use this for a full transfer. Version 4.13 added charging, 4.14 added the original electric purchase and review history, and 4.15 added the electric odometer. Use ZIP with attachments for receipts. |
| Charging CSV | One row per session with explicit energy, meter evidence, pricing and distance units. It carries no files or decision history. A reviewed purchase can replay on its original account. To move it with its evidence, restore the personal backup. |
| Fuel CSV or a personal backup through 4.12 | Fuel volumes are in litres. A legacy electric label keeps the expense pending review. The stored number cannot establish kWh. |
| LubeLogger ZIP | An electric flag on the vehicle or gas record sends the purchase to review. The original `Gallons` number stays in the notes with its unit unverified. The importer keeps any bill in the importing account's currency, since the source lacks a currency code. Check that choice first. Unflagged gas records follow the [liquid fuel rules](UNITS.md). |
| PDF or shared link | For reading only. Use the original CSV or personal backup to import. |

### Prepare a charging CSV

Start from a fresh export and keep its column names. Use decimal points,
ISO dates (`YYYY-MM-DD`) and one active destination vehicle per row.
Keep `source_namespace` and `source_id` for [repeat detection](IMPORT_PROVENANCE.md).
Map `vehicle_id` to the correct vehicle on the receiving account. Export
includes archived vehicles. Restore a vehicle before importing to it.

- Set `location_type` to `home` or `public` and supply the original
  `currency` code. Use a supported two-decimal currency such as GBP.
- Enter positive `energy_kwh` to three decimal places with `energy_basis`
  set to `metered` or `estimated`. For a meter, specify `measurement_point`
  as `charger`, `supply` or `unknown`. Leave this blank or use `unknown`
  for estimates. With only a bill, leave kWh blank and use `unknown` for
  the basis. Keep liquid fields out of charging rows.
- Use up to six decimals for `tariff_per_kwh` and two for `fixed_fee`
  and `billed_total`. The bill already includes fees and discounts.
  A bill of `0.00` is free. A negative bill is a credit. Leave the bill
  blank to calculate from the tariff or keep an unknown price if the
  tariff is missing. If present, `amount` and `cost_basis` must agree with
  the [cost rules](#cost-and-energy-totals).
- When either odometer is present, `distance_unit` must match the vehicle
  (`km` or `miles`). A plug-in hybrid can include `electric_odometer`
  alongside a total reading at least as high. Preserve `session_order`,
  `end_charge_percent` and `history_complete` for comparisons.

For example, a discounted public charge can be imported with these fields.

```csv
vehicle_id,date,location_type,energy_kwh,energy_basis,measurement_point,tariff_per_kwh,fixed_fee,billed_total,currency
12,2025-04-30,public,20.000,metered,charger,0.250000,1.50,6.20,GBP
```

Check the preview before applying. A file may contain up to 10,000 rows.
The summary counts all rejected rows and shows up to 50 examples. Resolve
mixed units from the receipt and put fuel and charging in separate files.
If a charge is rejected or conflicts with existing history for a known
vehicle, GearCargo clears positive coverage confirmations on new charges
for that vehicle. Confirm continuity after filling any gaps. For pending
electric purchases, open **Expenses → Review electric fuel records**.
Earlier imports remain unchanged. A changed source can prompt a conflict
on replay. Check the original expense before deciding how to proceed.

### Read a report or chart

In **Settings → PDF Reports**, choose vehicles and a period, then preview
or download. **All Vehicles** covers active vehicles. Report totals and
energy include recorded sessions through today in UTC. The monthly chart
on **Vehicle Charts** uses the selected year across all pages. Compare
charger output, supply readings and unknown meter locations separately.
Estimated kWh have their own series. Sessions without energy are counted.

The private PDF lists the session's original currency, any tariff per kWh,
nonzero fee and billed or calculated cost alongside the converted amount.
The example contributes **6.20 GBP**. The **1.50 GBP** fee is informational.
Preview, charts and PDF summaries group fees by original currency. Missing
prices and exchange rates limit the known cost without erasing energy.
Shared links and shared PDFs retain aggregate financial totals and counts
and omit energy readings, prices per session and the fee breakdown.

CSV, backup operations and report generation require a connection. Monthly
aggregates follow the existing [private cache policy](PRIVATE_BROWSER_DATA.md).
The chart requests `charging_summary=1` on the yearly expense summary.
Older servers omit the chart detail and the charging CSV option. Deploy
the API before the client. With `CHARGING_WRITES_ENABLED=false`, CSV
export and preview remain available and charging CSV writes are blocked.
F05-H adds no migration. Roll back the client and API together to F05-G
if needed and keep a current personal backup. Do not feed a charging CSV
to an older fuel importer.

## Compare charging and fuel

Open **Expenses → Charging** on a vehicle and select a year or month.
**Charging comparison** covers every page in that period through today.
The [expense endpoint](../backend/app/routes/vehicles.py) includes
`charging_comparison` on charging pages. One [ordered query](../backend/app/services/charging_efficiency.py)
reads the period in batches. Other expense tabs do not make this query.
Changing pages preserves the period. An older server without the comparison
still shows the charge list.

- **Charger output** and **Supply meter** show delivered energy separately.
  They cannot establish battery consumption or charging losses. An unknown
  meter stays separate and cannot support distance rates. Estimated energy
  and missing readings are disclosed separately.
- **Home** and **Public** include only metered sessions with a known price
  in the display currency. The count shows how many at each location and
  meter qualified. Free sessions count. Unknown locations are excluded.
  Only sessions in complete intervals contribute to rates per distance.
  A missing price or exchange rate inside an interval withholds the cost
  rate while preserving measured energy and distance.
- **Hybrids** have a separate liquid full-to-full figure over mixed driving.
  Expand **Recorded fuel and metered electricity by month** to compare
  litres and metered kWh by purchase month. A month with only one recorded
  quantity shows the other as unavailable. Pending legacy fuel contributes
  to neither quantity. Electric-only distance is a subset of road distance.

## Which distance qualifies

For each vehicle, use consecutive comparable **post-charge** boundaries.
For example, start and finish at a confirmed 80% with valid odometers.
Use the first reading as the baseline. Count every charge **after** that
reading through and **including** the closing charge, including partial
top-ups. Count the opening charge in its own day's energy and costs only,
unless it also closes a previous interval. A top-up needs no odometer if
its position is known. Do not double-count adjacent windows.

Require complete coverage, known order, the same metering point throughout,
metered kWh, matching charge levels and increasing endpoint readings in a
known unit. A missing boundary, estimated or unresolved session, known gap,
ambiguous ordering, counter reset or zero distance makes the affected
figure **unavailable**. Start again from a valid boundary. Do not bridge
the gap, assume a full battery or prorate an interval across a report edge.
Use a source timestamp or owner-confirmed sequence to establish order
when dates tie. An import ID alone cannot establish the order of charging.
For period efficiency use only complete intervals inside the requested
range and disclose the distance covered.

The first return to a recorded level closes the interval. For example,
80%, 60%, 80% uses the middle charge as a top-up. The closing 80% can open
the next interval, and the old 60% cannot open an overlapping one. A
same-day tie or unresolved electric fuel record rules out the day for
electric distance. The opening reading needs no history from before it.
Every later session through the closing reading needs confirmed coverage.

| Vehicle | Cost and quantities | Distance used for efficiency |
| --- | --- | --- |
| Battery electric (`electric`) | Count each charge once and keep quantities by basis. | Use the positive odometer difference of a qualifying interval. Report energy drawn at the named meter. Battery consumption and charging losses cannot be inferred. |
| Plug-in hybrid (`plugin_hybrid`) | Count liquid expenses and charges once each. Keep litres and kWh in separate series. | Use only independently measured electric-only distance for the same interval, positive and no greater than total travel. Without it, withhold electric efficiency. Retain liquid full-to-full L/100 km over total road distance, labelled mixed driving. Never add the electric subset to total distance. |
| Other vehicles, including `hybrid` | Preserve their existing fuel costs and measurements. | A vehicle label alone cannot establish plug-in capability or an entry's source unit. |

Use `100 × metered kWh / qualifying km` for **kWh/100 km**. One mile
equals exactly 1.609344 km. Convert the distance once, or multiply the
unrounded per-100-km rate by 1.609344 for **kWh/100 mi**. For a fleet,
divide summed comparable energy by summed qualifying kilometres, then
scale by 100. Round only the displayed energy rates, half up to two decimals.
For charging cost per measured distance, use the same sessions and distance
with complete converted costs, showing four decimals. Keep the existing
all-expense lifetime odometer span separate. Compare home and public prices
as total known cost
including fees divided by corresponding metered kWh, with matched coverage.

## Historical review and one expense

Open the vehicle's **Expenses → Review electric fuel records** while online.
The [review page](../frontend/src/pages/vehicles/ElectricReview.jsx)
lists pending and reviewed entries together, newest first. Open a receipt,
check its units and confirm one purchase at a time. The old
[input conversion](../frontend/src/utils/fuelEconomy.js) stored litres and a
price per litre even for an electric label. A saved `fuel_type=electric`
flags a candidate on **any** vehicle. Vehicle type,
country, current preferences, a matching bill or a full-tank flag cannot
establish the source unit. Never bulk-convert or divide old quantities by a
gallon factor. Flag ambiguous imports for review without guessing.

1. **Pending or cancelled review.** Show the original date, label, stored
   values with their storage units, currency, receipts and source evidence.
   Keep one fuel expense. Use `total_price` when non-null, otherwise
   `amount`, including zero or a refund. If both are absent preserve that
   fact, with no invented price. Exclude the unverified quantity from both
   energy and liquid totals. Break affected measurement windows until the
   source is resolved. The next valid liquid full tank establishes a new
   baseline. Cancelling a preview changes nothing.
2. **Confirmed electricity.** Require the owner to confirm kWh and the
   actual quantity from the source, plus its basis. Reclassify the same
   entry atomically. Replace its fuel detail with charging detail, preserve
   the effective historical money and move its category once. Keep the
   original raw fields in read-only provenance outside the ledger. Never
   reinterpret the old unit price, tank flag or derived fuel statistics.
   If the location is unknown, select that option. The measurement point
   remains unknown. Missing measurement evidence still prevents efficiency.
3. **Corrected liquid fuel.** Confirm the actual fuel type, source volume
   and standard. Retain verified stored litres or convert the verified
   original volume once. Choose litres, US gallons or imperial gallons and
   confirm the full-tank flag. Keep the old unit price in the original
   evidence only. Keep the same fuel expense. Rebuild affected
   liquid windows using only confirmed fills. Confirmed charges cannot
   supply a liquid baseline, volume or distance.

Keep owner, vehicle, expense date, currency (including unknown), source
identity, receipt links and edit history through either decision. Preserve
the original ID locally and remap references together on restore. Check
revision, archive state and operation ID. A stale edit must require review.
Commit the decision, provenance, affected window rebuilds and cache
invalidation together or roll them all back. Retain existing
[statement review](STATEMENT_RECONCILIATION.md) and
[source replay](IMPORT_PROVENANCE.md) rules. Restoring, retrying or
reimporting an identical source must never revive a second expense. A
partial review leaves undecided rows pending. Undo restores the original
fuel fields while the decision is current. A later edit disables undo.
The original currency remains visible if a separate currency review changes
the effective label. Deleting the expense, vehicle or account removes its
review history.

### Review API

Use `GET /api/vehicles/{vehicle_id}/electric-review` for a page (20 by
default, up to 100) or append `/{entry_id}` for one record. Archived
vehicles allow previews only. Send a `PUT` to the single-record URL with
the displayed revision in `If-Match` and a fresh `Idempotency-Key`. Retry
the same request with the same key if the response is lost. On a revision
conflict, reload the current record before deciding again.

| Action | Required fields in addition to `action` |
| --- | --- |
| `charging` | Positive `energy_kwh` to three places, `energy_basis` of `metered` or `estimated`, and `location_type` of `home`, `public` or `unknown` |
| `fuel` | Liquid `fuel_type`, positive source `volume`, `volume_unit` of `liters`, `us_gallons` or `imperial_gallons`, and a boolean `full_tank` |
| `undo` | None |

## Worked examples and acceptance results

These independent examples use GBP unless stated. A dash means missing.

| Session | kWh | Tariff | Fee | Final bill | Expected cost and energy |
| --- | ---: | ---: | ---: | ---: | --- |
| Home, metered | 12.345 | 0.234567 | 0.00 | — | 2.895729615 rounds to **£2.90**. Count 12.345 metered kWh. |
| Public, metered | 20.000 | 0.250000 | 1.50 | — | **£6.50** including the fee. Count 20.000 kWh. |
| Same public session after billing | 20.000 | 0.250000 | 1.50 | 6.20 | Replace £6.50 with **£6.20**. Still one session and 20.000 kWh. |
| Waived charge | 8.000 | 0.250000 | 1.50 | 0.00 | **£0.00** with 8.000 metered kWh. A zero tariff with the fee and no bill would cost **£1.50**. |
| Home estimate | 3.000 | 0.335000 | 0.00 | — | 1.005 rounds to **£1.01**. Count 3.000 estimated kWh only. No measured interval. |
| Missing price | 6.000 | — | 1.50 | — | **Unknown cost**. Count 6.000 metered kWh. |
| Bill only | — | — | — | 4.00 | **£4.00**. Energy and efficiency unavailable. |

- **Currency rounding.** At a fixed test rate of £0.50 per euro, two
  €0.01 sessions each convert to £0.01. Their sum is **£0.02**. Converting
  the combined amount would lose a penny.
- **Two EVs.** A reaches 80% at 1,000 km after 7.000 kWh, adds 12.345 kWh
  en route and reaches 80% again at 1,200 km after 17.655 kWh. All three
  readings total 37.000 kWh. The measured window uses 30.000 kWh over
  200 km, **15.00 kWh/100 km** or **24.14 kWh/100 mi**. B has comparable
  readings at 0 and 100 miles with 20.000 kWh between them. This is
  160.9344 km, **12.43 kWh/100 km** or **20.00 kWh/100 mi**. At the same
  metering point the fleet result is 50 × 100 / 360.9344 =
  **13.85 kWh/100 km**.
- **Incomplete evidence.** If A's 12.345 kWh top-up was estimated,
  the three sessions yield 24.655 metered kWh and 12.345 estimated kWh.
  A's measured rate is unavailable. The same applies if the closing
  odometer is missing or still reads 1,000 km. B's rate remains available.
- **Plug-in hybrid.** Over 200–400 km, matched liquid and charge windows
  contain 6.00 L at £1.50/L and 12.000 kWh at £0.25/kWh. Record £9.00
  fuel and £3.00 charging, **£12.00** total. Liquid use is **3.00 L/100 km**
  of mixed driving. Without an electric counter the electric rate is
  unavailable. A verified 80 electric km gives **15.00 kWh/100 electric km**
  and **£0.0375/electric km**. The vehicle still travelled 200 km.
- **Historical electric label.** On 30 April 2025 the old form received
  20 at £0.25. A US gallon setting can leave 75.71 L at £0.066/L, an
  imperial setting 90.92 L at £0.055/L. Both round back to £5.00. At
  £0.28 the imperial pair becomes 90.92 and 0.062, which would reprice
  £5.60 as £5.64. Keep the recorded total. For an original £5.00
  `total_price` and £4.99 `amount`, the pending row contributes **£5.00**
  once in April and no verified energy. If the receipt confirms 20.000
  metered kWh, move £5.00 from fuel to charging with the receipt attached.
  April still has **one expense of £5.00**. No May expense appears.
  No comparable boundary means no efficiency.
- **Same-day ledger check.** Add three distinct April records to that £5.00
  example. A £0.00 total overrides £5.00 in the amount field, a missing
  total falls back to £2.50, and a −£1.00 credit overrides £1.00.
  The subtotal must remain **£6.50 across four entries** throughout review.

From `backend/`, use a disposable database and run
`python -m pytest -q tests/test_charging*.py tests/test_backup_charging.py tests/test_backup_full_roundtrip.py tests/test_vehicle_delete*.py tests/test_electric_review*.py tests/test_legacy_electric_measurements.py tests/test_backup_electric_review.py tests/test_csv_roundtrip.py tests/test_lubelog_import.py`.
From `frontend/`, run `npm test -- chargingForm chargingChart chargingExports energySource fuelEditUnits expensePagination`.
The [browser checks](../frontend/browser-tests/chargingForms.mjs) run with
`expensePagination.mjs` and its disposable expense fixture. They exercise
both entry paths, attachments, online edits and deletion on a phone viewport.
The same run [downloads an electricity-only PDF and charging CSV](../frontend/browser-tests/chargingExports.mjs),
checks two chart years and previews both a repeat and a mixed-unit row.
The [replay tests](../backend/tests/test_charging_replay.py) verify each
write after a lost response, a sign-in change and a concurrent edit.
Run [receipt recovery](../frontend/browser-tests/receiptRecovery.mjs)
and [mutation retries](../frontend/browser-tests/mutationRetries.mjs)
with the built service worker and [isolated app](OFFLINE_RECOVERY.md#validation).
The [examples](../backend/tests/test_charging_contract.py) exercise the
actual cost service, distance conversions, gallon storage and current
ledger totals. [API tests](../backend/tests/test_charging.py) include
concurrent edits on PostgreSQL. [Review tests](../backend/tests/test_electric_review.py)
cover the four purchases above, rollback, concurrency, calendar updates and
statement matching. [Restore checks](../backend/tests/test_backup_electric_review.py)
exercise receipt links, source identities and history across both archive orders.
