# Financial totals

GC-019 centralizes operating costs in `app.services.expense_ledger`. Vehicle statistics,
fleet summary, yearly expense charts, report previews and private/shared PDFs use
`recorded_expenses_plus_scheduled_insurance`:

- Fuel, charging, service, repair, tax, parking and consumables use their recorded dates.
  Fuel uses `total_price`, falling back to `amount` only when it is null.
- Insurance is a **scheduled estimate**, not verified payment. Installments start
  on the policy start date and repeat monthly, quarterly, semiannually or annually.
  One-time policies contribute once. Legacy blank/unknown frequencies use the
  existing annual fallback. Month-end dates stay anchored to the original day.
- Inclusive dates are capped at UTC today. Policy end dates, including stored
  cancellation dates, are inclusive. Expired/cancelled policies retain historical
  estimates inside their stored coverage interval. No implicit renewal is added.
  Status does not prove payment; historical cancellation timing cannot be recovered
  if the stored end date was not updated.
- Each calculation uses one exchange-rate snapshot and rounds individual costs
  to cents before aggregation. Estimates use the available rates at calculation time.
  Missing/invalid rates or unknown currencies exclude nonzero amounts from the
  numeric subtotal: `converted=false` and `unconverted` disclose this. Zero amounts
  need no FX rate. Per-distance costs and forecasts from incomplete totals are
  unavailable. Category/month subtotals reconcile exactly in cents.
- Recorded totals and scheduled insurance estimates are exposed separately.
  Purchase cost is separate from operating totals. Active annualized insurance
  and forecast estimates have their own declared bases and are not added again.

Fleet summary defaults to active vehicles. Explicit vehicle history includes
archived vehicles. Insurance statistics describe all owned vehicles, including
archived ones, and label that scope. The same vehicle/date selection is required
when comparing totals. Expense counts include scheduled insurance occurrences.

`purchase_currency` is nullable. A purchase price saved through the app is
stamped with the owner's currency at that moment, both when the vehicle is created
and when a price is added later; a currency sent explicitly to the API is kept. An
older price stored without a currency is treated as being in the owner's current
currency. Ownership totals stay unavailable while a required rate is missing.
Changing display preferences never relabels a stored currency. Cost per distance
uses the vehicle's odometer span and unit; a missing or zero span produces no
per-distance result.

Migration `gc019_purchase_currency` adds metadata only: no expense amounts or
historical purchase currencies are rewritten. Downgrading removes that metadata;
retain a version-4.3 personal backup before rollback. See USER_BACKUPS.md for
compatibility with older portable backups.

## Charging costs

Each session adds one [charging expense](CHARGING.md#cost-and-energy-totals).
The saved amount already includes fees or the final bill. For example,
20 kWh at £0.25 plus £1.50 contributes £6.50. Replacing it with a
£6.20 bill changes the subtotal to £6.20. A zero bill overrides the
estimate too. Neither operation changes fuel volume or fuel spending.

- `entry_counts.charging` includes free and unpriced sessions. Only known,
  convertible amounts contribute to `totals.charging` and the grand total.
  Timeline and recent activity retain source currency. Convert and round
  each foreign amount to cents before adding it to a month or a report.
- Every total and monthly row reports coverage. `unpriced_count` counts unknown prices separately
  from exchange-rate gaps. `converted` describes conversion for all categories,
  while `charging_converted` covers priced charging alone. A free charge needs
  no exchange rate. `cost_complete` requires both known prices and successful
  conversions. Monthly rows carry the same completeness information and
  `charging_count`. Incomplete costs do not support cost-per-distance figures.
- The expense page subtotal covers only its current records. The period
  subtotal covers every page. Selected-year and monthly summaries, report
  previews and PDFs all use the ledger. [Private reports and charts](CHARGING.md#read-a-report-or-chart)
  separate measured and estimated kWh and show fixed fees by original currency.
  These fees never increase the stored bill. Shared reports expose financial
  aggregates and counts, omitting energy, fee details, site names, notes,
  receipts and session IDs. Weekly and monthly
  emails retain their existing periods and list charging separately.

An electric-labelled purchase counts once under fuel until the owner confirms
charging in [review](CHARGING.md#historical-review-and-one-expense). The date,
currency, receipt and bill stay with that purchase. Even a zero bill overrides
the amount field. When both fields are missing, `unpriced_fuel_count` identifies
the fuel portion of `unpriced_count`. The pending quantity contributes to
neither liquid nor electric efficiency. Correcting the fuel or undoing a
decision rebuilds affected measurements without repricing the purchase.

## Exchange-rate labels and recovery

A page or report converts through EUR only when two different, known currencies
and a nonzero amount require it. The first such conversion selects one snapshot
for the response. The page never waits for the rate provider. A later request
can use a newer snapshot, even while an earlier page remains open.

| `rate_status` | Meaning at calculation time |
| --- | --- |
| `not_needed` | No conversion was necessary. No cache or provider lookup. |
| `fresh` | The last successful rate fetch was less than 24 hours ago. |
| `stale` | The last successful fetch was at least 24 hours and less than seven days ago. Use these older rates while a refresh runs. |
| `fallback` | There is no usable saved snapshot. The app used its built-in estimates. |
| `missing` | A nonzero amount lacked a currency or rate. The total excludes it. Any remaining conversions are estimates. |

`rates_as_of` is the UTC time the server retrieved the rate snapshot. It can
be null, including for built-in estimates. It does not date the transaction
or the provider's quote. A missing rate takes precedence over the other
labels. A partial provider response is never filled in with built-in estimates.
`converted` describes completeness. A complete conversion can still be an
estimate. `fx_applied` indicates that a nonzero amount needed conversion,
including an attempt that failed. See `unconverted` for excluded amounts where
the API exposes them. Shared reports disclose the status without source rows.
Year-to-date, annualized insurance and purchase-inclusive totals carry their
own labels so an older expense cannot change the current year's warning.

A worker keeps its last successful snapshot locally. Redis shares successful
snapshots and a 60-second refresh lease across workers. Failure never updates
the retrieval time. Another conversion can retry after the one-minute cooldown.
Without Redis, each worker coalesces its own refreshes. The seven-day retention
limit also applies to the local copy. Only fresh rates can turn non-EUR fuel
bulletin prices into new price history.

Opening a previously cached private page offline can show the original
response and its retrieval time, subject to the existing
[private cache rules](PRIVATE_BROWSER_DATA.md). No browser-side rate history
or polling is added. Reload online to see updated totals. Shared links require
a connection.

## The currency of a record

The currency chosen in Profile → Preferences is the account's currency. Amounts
default to it on every screen; neither the browser's location nor the interface
language changes it. A record keeps the currency it was saved with, and a new
record without an explicit currency takes the account's.

No expense form asks for a currency. A new record is saved in the account's currency. A
record that already has another one — an older or imported record, or an expense
drafted from a bank statement row — keeps it, and its form shows that currency's
symbol next to the amount; saving the form does not change it. The vehicle forms show
the purchase price the same way. The one exception is a charging session, whose form
lets you choose the currency it was billed in ([charging](CHARGING.md)). Through the
API an update that names a `currency` changes a single record's label.

On the server:

- every create route and the CSV and LubeLogger importers use the account
  currency when the request or file names none; a recurring occurrence or a
  renewed policy copies the record it repeats;
- the `Entry.currency` and `InsurancePolicy.currency` column defaults resolve the
  owner's currency (`owner_currency` in `app/models/user.py`), so a code path that
  forgets to pass one cannot label a record with a built-in currency;
- legacy personal backups without a currency still store *unknown* (`NULL`).
  Every total leaves such an amount out and says so: the ledger totals and
  `GET /api/fuel/stats` with `converted=false`, the weekly and monthly report
  e-mails with a line under the summary. None of them counts it as euros.

Until late July 2026 the forms sent no currency and every expense was saved as
EUR, every policy as USD. Those labels made totals convert amounts that were
never foreign. `GET /api/vehicles/currency-review` lists, per account, the
records that still carry such a label while the account currency differs:
expenses in EUR and policies in USD, with their count and date range. Expenses
matched to a statement line are left out, because a match is only possible in
the statement's own currency. Each group carries a `review_token` that stands
for exactly what is shown: those records at their current revisions and the
account currency they would get. `POST /api/vehicles/currency-review` with
`{currency, action, review_token}` resolves a group:

- `relabel` sets the reviewed records to the account currency. Amounts are not
  converted, and each record's revision moves so a form opened earlier cannot
  restore the old label. It needs the token of the review. When a record was
  added, edited, removed or matched to a statement since, or the account currency
  changed, the answer is 409 with `currencyReview.changed` and the group as it is
  now, and nothing is relabelled. A statement match in progress and a relabel wait
  for each other, so an expense is never both matched in one currency and
  relabelled to another;
- `keep` records in the account preferences that the label is right, and the
  group is not offered again.

The Expenses page shows the review as a prompt and asks for confirmation before
relabelling. Relabel changes every record in the group; Keep changes none of them and
only stops the prompt for that group. The expense forms cannot change one record's
currency, so a group that mixes both is relabelled or kept as a whole: choose what fits
most records, then correct the others through the API, or in the charging form for a
charging session.
