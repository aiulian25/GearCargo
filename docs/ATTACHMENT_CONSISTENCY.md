# Attachment parent consistency (GC-017)

An expense receipt has the same owner and vehicle as its expense. An insurance
document has the same owner and vehicle as every policy referencing it. A vehicle
document belongs to that vehicle's owner. An upload with no parent and no vehicle
is valid while a receipt draft is being completed.

Upload and link requests derive an omitted vehicle from the selected parent.
Conflicting supplied vehicles and foreign parents are rejected before file or
metadata changes. Parent IDs for insurance are explicitly distinguished from
expense IDs; their numeric values are not interchangeable.

## Reminder and to-do documents

A document saved on a reminder or a to-do is linked through `reminder_id` or
`todo_id`, never `entry_id`. Reminders, to-dos and expenses number their records
independently, so the same number can name three different records. An
attachment has at most one of the three links (a database rule), and has its
task's owner and vehicle. A task with no vehicle has documents with no vehicle.

- Upload with the form key `reminder_id` or `todo_id`. An unknown or foreign
  task answers 404, a conflicting `vehicle_id` 409, two parents 400.
- `GET /api/reminders/<id>` and `GET /api/todos/<id>` return the task's
  `attachments`. `GET /api/attachments` filters by `reminder_id` or `todo_id`,
  and each document reports both fields.
- `PUT /api/attachments/<id>` with `reminder_id: null` or `todo_id: null`
  detaches the document and keeps the file. A task document cannot be given an
  expense or policy, or the reverse, until its current link is cleared.
- Deleting the task detaches its documents; they stay in the vehicle's
  documents. `?documents=delete` deletes them with the task.

Documents saved on a task before this link existed were either refused or
stored against an expense with the same number. They are not moved: the number
alone cannot say which record was meant. Review them in the vehicle's documents.

## Reviewed insurance documents

A reviewed policy uses `InsurancePolicy.document_attachment_id` to reference
the saved image or PDF. The file's `entry_id` stays null, even if an expense
has the same numeric ID as the policy. Insurance labels allow policy review
only. The server resolves existing links from the parent records independently
of the file label.

The [policy create route](../backend/app/routes/insurance.py) checks the
saved revision and claims the unlinked document in the same transaction as
the policy. It advances the file revision even if the file is already labelled
`insurance_document`. A competing claim must reopen the current document.
Retry the original operation with its existing key if the response was lost.

## Relinking and historical repair

Attachment updates validate the complete proposed relationship before changing
fields. An expense receipt can move with an explicit `entry_id` and matching
`vehicle_id` in the same PUT request. Sending only a conflicting parent preserves
the existing conflict response. A metadata edit cannot silently change owners.

After reviewing the source receipt and its records, an authorized owner can:

- Correct `vehicle_id` to the existing expense's vehicle.
- Explicitly move `entry_id` and `vehicle_id` together to another owned expense.
- Clear an incorrect expense link with `entry_id: null`, retaining the document.
- Explicitly clear owned insurance links with `insurance_id: null` before or while
  moving the document. Links from another account cannot be cleared implicitly.

Use the existing `/api/attachments/<id>` GET/PUT interface, authentication and
mutation protocol (`If-Match` and a fresh idempotency key). Reload the document
before reviewing/editing it. Conflicts preserve metadata, file bytes and revision;
successful changes advance revisions and retain the existing receipt file.

## Read-only inventory

Run the minimal CLI factory against the intended database:

```sh
cd backend
flask --app 'app.services.attachment_consistency:create_consistency_app' check-attachment-links --output attachment-link-review.json
```

The report contains attachment/parent/vehicle identifiers and reasons such as a
missing record, owner mismatch or vehicle mismatch. It does not include receipt
bytes, OCR contents or file paths. The factory does not start recovery, scheduled
jobs, OCR or administrator creation. The command does not change rows or files.
It needs the current schema, so run pending migrations first.

Review each finding against source documents before choosing a correction. A
missing vehicle on an entry-linked historical receipt can be reported even when
its intended parent is clear. A non-null contradictory vehicle or different owner
must never be guessed. There is no automatic reassignment or deletion. Cross-owner
or missing-parent history may require an administrator's separately reviewed
maintenance operation or recovery from a known backup. Run the report again after
any maintenance.

## Enforcement and recovery

The shared `attachment_consistency` service validates ORM relationship writes
and parent moves after SQLAlchemy synchronizes relationship IDs, before commit.
PostgreSQL uses a transaction advisory lock to serialize parent moves and receipt
links. SQLite serializes writes through its normal database transaction. Related
bulk ORM inserts and updates to relationship fields are rejected because they
bypass relationship flush validation; metadata-only bulk updates remain allowed.
Use ordinary model objects. Stage all sides of a deliberate move in
one flush (`session.no_autoflush` while assembling changes).

This is an application transaction constraint, not a new database foreign-key
migration. Existing malformed records remain available for review. Direct Engine
SQL, legacy bulk-session APIs and independent database writers are administrative
boundaries and can bypass model guards; they must use the inventory and an
explicitly reviewed maintenance plan. No existing data is rewritten on deployment.

Portable backup preflight derives absent vehicles from unambiguous parents and
rejects contradictory source links. Destination relationships are checked again
after restore ID mapping, including provenance-based merges. Import failures roll
back records, provenance and staged files through the existing recovery journal.
Export rejects inconsistent relationship graphs instead of producing an apparently
valid personal backup with wrong links. LubeLogger and receipt/OCR handoff use the
same import/model and upload/link paths.

Vehicle deletion refuses contradictory receipt links before scheduling file
cleanup. Historical omitted vehicle IDs remain deletable through their known
parent when every known parent is the selected vehicle. Correctly moved receipts
survive deletion of their former vehicle. Account deletion retains its existing
owned-data and foreign-reference protections. No new file deletion behavior is
introduced.

To roll back the application change, retain the review report and stop relationship
writers; older releases can reintroduce inconsistent links. Files and historical
rows are not automatically changed by this implementation.
