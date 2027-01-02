# Business-record validation (GC-014)

Vehicle, expense, insurance, reminder and to-do writes share field validation at
request entry and before persistence. CSV, personal JSON/ZIP backups, and
LubeLogger imports use the same domain rules. A rejected API write returns HTTP
400 with `error`, `message_key`, and (when identifiable) `field`. Invalid writes
roll back their record changes, related mileage changes and operation receipt.
CSV retains its existing per-row result contract: valid rows import and invalid
rows appear in `errors`. Personal backups reject invalid records before restore. Exports continue to
preserve historical domain values so they can be backed up before review.

A CSV import counts every invalid row in `error_count` and lists the first 50 in
`errors`. One file may hold at most 10,000 rows and must fit the 2 MB request
limit. A larger file is refused whole, with HTTP 400 for its rows or 413 for its
size, and nothing is imported. So is a file with a line the CSV reader cannot
read, such as a field longer than 131,072 characters: HTTP 400, with the line's
number. Evidence:
[CSV import budget](../backend/tests/test_csv_import_budget.py),
[unreadable CSV line](../backend/tests/test_csv_unreadable_line.py).

A file whose header names a column twice is refused whole, in the preview and on
apply: the reader would keep only the last of the two cells. A row with more
cells than the header has columns is an error for that row, as happens with an
amount written `29,95` without quotes. A `currency` column with an empty cell
means the amount has no known currency and it is stored that way; a file without
a `currency` column takes the account's currency. Evidence:
[ambiguous amounts](../backend/tests/test_csv_ambiguous_amounts.py),
[unknown currency](../backend/tests/test_csv_unknown_currency.py).

## Client contract

- Numbers may be JSON numbers or decimal strings with a dot separator. Booleans,
  nonfinite values (`NaN`, infinity), overflow, and comma-decimal strings are
  rejected. Clients must convert localized input explicitly before submission;
  the server does not guess whether a comma is a decimal or thousands separator.
- Integer fields accept whole values such as `12000` or `"12000.0"`. Fractions
  are rejected rather than truncated. Storage is bounded to signed 32-bit
  integers; odometers, dimensions, durations and warranty distances are
  nonnegative. Quantities, recurrence counts and expected lifespans are positive.
  Years are 1–9999 and percentage/health fields are 0–100.
- Decimal values use `Decimal` and round half up to the mapped column's scale
  before storage. Money usually has two decimals, fuel unit prices have three,
  and tank capacities have one. Both the input and rounded result must fit the
  column precision. Backups require exact precision and never round source data.
- Negative ledger totals, fuel unit prices, labor/parts costs and insurance premiums explicitly
  represent refunds or credits. Fuel quantities, purchase prices,
  budgets, coverage and deductibles cannot be negative. This introduces no new
  ledger type or change to report aggregation.
- Text must be a string within its column length. Enumerated values must be
  recognized application options (including supported historical spellings).
  JSON booleans must be actual `true`/`false`; CSV also accepts its documented
  true/false, yes/no, on/off and 1/0 spellings.
- No request may carry a NUL character, which PostgreSQL cannot store: one in
  the path, the query, a form field or any JSON string (keys included) is
  rejected with `validation.invalidText` on every route.
- Currency codes must belong to the checked-in ISO 4217 snapshot in
  `backend/app/utils/entryparse.py`; unknown/test markers are excluded. Ordinary
  input is uppercased. Recognition does not promise an exchange rate. Archive
  values must already use canonical uppercase codes. Legacy missing currencies
  and distance units remain unknown; imports do not infer them.
  Codes whose ISO 4217 minor unit exceeds two (BHD, IQD, JOD, KWD, LYD, OMR,
  TND; CLF, UYW) are recognized, but an API, form or CSV write that sends one is
  rejected with `validation.unsupportedCurrencyPrecision`: money columns store
  two decimals, and rounding would silently change the amount. Rows stored
  earlier in these codes are read, included in totals, exported and restored
  from personal backups unchanged (archive validation already refuses any amount
  that would need rounding), and the read-only repair report lists them. Edits
  that resend such a code are refused. The fuel form, and the vehicle form unless
  the purchase price changes, omit an unchanged code. An amount edited without
  resending the code is still rounded to two decimals. Keep the recorded code:
  it is the true source currency.
- Dates, and the date of a date-time, lie between 1900-01-01 and 50 years from
  today. Others (year 1, a two-digit year, 9999) are rejected with
  `validation.invalidDate`. Personal backups restore stored dates outside that
  range unchanged, and the repair report does not list them; expense statistics
  count no insurance instalment before 1900.
- Existing nullable-field and date-default behavior remains. `null`/empty
  optional numeric fields can clear a value. Zero odometers remain zero.
- An empty optional choice, such as a fill-up's fuel type, means none chosen and
  is stored as `null`. Personal backups and the repair report accept it too:
  releases before 1.8.0 saved it as an empty string.

Clients relying on silent integer truncation, permissive boolean coercion,
unknown enum values, oversized text or nonfinite numbers must correct their
payloads. Preserve a rejected import file and review the field/path diagnostic;
do not edit away uncertain source values just to make an import pass.

## Read-only repair report

Before planning repairs, preserve the original database and files using the
GC-001/GC-002 backup and recovery workflow. Run in the configured backend
application environment:

```sh
flask --app app.services.domain_scan:create_scan_app validate-records --output /tmp/gearcargo-repair-report.json
```

This dedicated CLI factory connects only the database. It does not start the
normal application's recovery, scheduler, OCR or administrator-initialization
work. The command scans all accounts' business records and reports table, record ID,
field, reason and required manual review. It does not include raw field contents,
update records, clamp amounts, infer currencies, or perform repairs. Keep the
report private because record identifiers refer to account data. Missing currency
and distance-unit values are reported for review, not assigned defaults. Rows
stored in a currency whose minor unit exceeds two decimal places are listed with
`validation.unsupportedCurrencyPrecision` and need no repair: keep their recorded
code, which is the source currency. Their amounts hold two decimals, so any
further decimals entered before this check survive only in the source document.

An expense is stored as a base row in `entries` plus a detail row in the table
of its type. A base row without its detail row is listed with
`validation.missingExpenseDetails`, table `entries` and the expense's type. The
application cannot write such a record; an incomplete database restore can.
Totals still count its amount, while the lists of its type do not show it. A
personal backup of that account is refused until the record is repaired, in
every format and on the schedule, because the backup would leave the expense out
and a restore would lose it. Restore the detail row from a complete database
backup, or remove the base row once its amount is known to be recorded elsewhere.

The scanner reads raw database values so malformed historical SQLite numerics
can be reported without failing in the ORM's numeric decoder. Missing tables/columns are listed separately in `schema_gaps`, allowing older
installations to scan the fields they actually store. A deployment's
live database must be scanned in that deployment; an isolated regression scan
is not a production-data audit. System disaster recovery retains its existing
source-preserving behavior; run this report after restoring historical data.
