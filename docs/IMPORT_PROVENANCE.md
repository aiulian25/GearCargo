# Import identity and review (GC-016)

Imports recognize records by the destination owner, source namespace, entity type
and source ID. Matching dates, amounts, titles or file bytes never removes an
expense. Two equal rows with different source IDs remain two records. Exact
source replays retain local edits to business records. A changed source record requires review before
any records or files are written.

[Reviewing an electric-labelled fuel purchase](CHARGING.md#historical-review-and-one-expense)
keeps the local expense ID, creation time and original source type even
when the purchase moves to charging. Repeating the original import keeps
the decision. If older and newer personal archives disagree about the
category or review history, check the conflict before applying the archive.
Keeping the existing purchase preserves its local history and receipt links.

## Preview and decisions

Backup Settings previews uploaded JSON/ZIP, CSV and LubeLogger files, stored
personal backups, and external personal backups. Counts distinguish new records,
exact source repeats, possible duplicates, conflicts and invalid CSV rows. Similar
content is advisory: applying imports it as a separate record. Cancel leaves the
data unchanged. The result remains visible until an explicit refresh.

For changed source data, **Keep existing and import new records** acknowledges the
new source version while retaining destination fields and files. It explicitly
links an untracked vehicle with the same VIN or plate. Previously deleted targets
and their children stay deleted. That includes a document linked to an expense or
task that was deleted here: it is listed in the review as missing with its parent,
it is not imported and its file is not stored. A document filed under the vehicle
alone still arrives. A distance-unit mismatch blocks this decision.
To apply a source correction instead, cancel and review/edit the destination
record first. There is no automatic overwrite, destructive deduplication or
batch-wide delete. The compatibility `replace` option uses these same safe rules.

### LubeLogger file without a vehicle

A LubeLogger backup in which no vehicle is recognised is refused, on preview and
on apply alike, with HTTP 400 and `message_key` `backup.lubelogNoVehicles`.
`skipped_unmatched_records` gives the number of records that had no vehicle to
belong to. Nothing is written and no vehicle is invented, including for records
that name vehicle 1 or none. When the file has at least one vehicle, records of
other vehicles are still skipped and counted as before.

### LubeLogger repeating taxes

A repeating LubeLogger tax keeps its schedule only when GearCargo has the same
interval: one month, three months, six months or one year. Any other interval
(`TwoMonths`, or a value this release does not know) is never turned into a
different schedule. The preview reports them as `unsupported_recurrence`
(`count` and the `intervals` found), and applying imports each as a single
payment with no automatic repeat. Apply stops with HTTP 400 unless the request
carries `unsupported_recurrence=one_off`; Backup Settings sends it after the
preview has shown the notice. Cancel leaves the data unchanged.

A tax imported by an earlier release with a monthly schedule in place of such an
interval is not changed. Importing the same file again reports it as a changed
source record; keeping the existing record leaves its schedule and past payments
as they are. Review that schedule on the vehicle's taxes.

### LubeLogger repeating reminders

A LubeLogger reminder marked as repeating is imported as a single reminder: its
interval fields have no verified equivalent here, so no repeat is invented.
The preview reports how many as `reminder_repeats_not_imported`, and the result
carries a warning with the same code. Reminders for a vehicle the file does not
contain are not counted. Set the repeat on the imported reminder if it should
repeat.

### LubeLogger insurance documents

LubeLogger insurance payments with the same vehicle and description become one
policy. Every file those payments reference is imported once into the vehicle's
documents, whichever payment names it. When the payments name exactly one file,
it also becomes the policy's document (`document_attachment_id`). When they name
several, none is chosen: the preview reports `policy_documents_unlinked` (the
number of such policies), the result carries a warning with the same code, and
all files stay in the vehicle's documents. A referenced file that is missing
from the archive stops the import before anything is written.

A policy imported by an earlier release kept only its first payment's files and
had no policy document. Importing the same file again adds the files that were
left out. If the policy now has exactly one file, it is reported as a changed
source record; keeping the existing record leaves the policy unlinked, with the
file still in the vehicle's documents.

Portable account preferences retain the existing backup-restore behavior and are
reapplied; preview counts describe vehicle records and their related data.

The API accepts `preview=true`, `preview_token` and
`conflict_policy=reject|keep_existing` on the existing import endpoints. Uploaded
files use multipart fields; stored/external restores use JSON options. A stale
preview or unresolved conflict returns HTTP 409, `IMPORT_REVIEW_REQUIRED` and a
fresh preview. Existing clients can apply an unambiguous import without a preview
token. Per-owner PostgreSQL transaction locks (SQLite write transactions in tests)
and a unique source-key constraint protect concurrent retries. Preview itself does
not create batches, identities, business rows, journals or files.

## Selecting a source

- Native personal backups have used a persistent account export namespace
  since version 4.2. The current format is [4.16](USER_BACKUPS.md#versions-legacy-data-and-merge-behavior).
  CSV exports include `source_namespace` and `source_id`. Keep these
  columns when editing a file. CSV vehicle IDs must still identify vehicles owned
  by the destination account. Use [separate charging and fuel files](CHARGING.md#export-and-report-charging)
  and use personal backups to transfer review history.
- For older backups and external files, use a stable **Source label** for the same
  source database. Choose a different label for another source, even if it reuses
  numeric IDs. The namespace is scoped to the destination owner and format.
- Without a label or embedded namespace, the file content identifies the source.
  Replaying the identical file is safe. Changed files cannot establish continuity
  without stable source IDs and a consistent namespace.
- Rows without IDs use the file fingerprint plus row position, including legacy
  synthesized IDs and grouped LubeLogger policies. Identical rows within that file
  remain distinct. Editing/reordering an identity-free file produces new source
  identities; review suggestions before applying it. A source label alone cannot
  reconstruct missing row IDs.

## Media and recovery

Attachment byte sharing is independent of expense identity. Separate receipt
records keep their respective expense links even when identical bytes share a
file. Replaying a ZIP keeps existing photo paths and receipt links; a ZIP can
supply missing bytes to documents previously restored from JSON. Existing local
files are retained, including local edits. Changed source files with known byte
fingerprints require the same explicit conflict decision as changed metadata.

Backup and LubeLogger imports use the durable personal-restore journal. Business
rows, source mappings and batch metadata commit together; interruption rolls them
all back with newly staged files. CSV metadata and business rows also share one
transaction. See [Restore recovery](RESTORE_RECOVERY.md).

## Migration and retained metadata

Apply Alembic revision `gc016_import_provenance` after `gc008_mutation_identity`
before starting updated import clients. It assigns account namespaces and creates
`import_batches` and `import_identities`. It does not merge, delete or guess links
for any legacy business rows. Existing records can be reviewed through the
preview; matching vehicle links require explicit acceptance. Similar expenses
without known provenance remain suggestions, never automatic backfills.

The mapping retains the original source payload, latest acknowledged source
payload, and first/last batch identities. Batch metadata retains the source
records, decisions and imported origin metadata. Version-4.2 personal exports
carry active source aliases, allowing a restored account to recognize its original
source again. Deleted-target receipts remain local operational tombstones and are
included in full database snapshots, not personal exports. Deleting the account
removes its batches and source payloads. Protect exports as vehicle/financial data.

An imported vehicle is proposed for an existing one only when exactly one can be
meant. Candidates are the vehicles with the same VIN or the same licence plate; a
vehicle whose VIN differs from the imported one is never a candidate, whatever its
plate. With one candidate the review shows it and "keep existing" links to it.
With several candidates, or when two imported vehicles would go to the same
existing one, the review is blocked and nothing can be applied until the VIN or
plate of the vehicles is corrected, or the file is imported into another account.

A backup can travel to another account and come back. The copy that returns names
the record it descends from, and when that record still exists in this account it
is recognised as that record: unchanged it is an exact repeat, changed elsewhere it
is a conflict to review, never a second record. If the record was deleted here in
the meantime, the copy arrives as a new one. A record's own number is its identity
in its own account, so no other record is ever linked to it. Links of that kind
written by versions before this rule are left out of exports, and the export then
carries the warning `competing_source_links` with their count; the records they
point at are still exported. A backup in which two rows claim one source identity
is refused with a validation error.

Downgrade refuses to discard populated source mappings. Preserve a full database
snapshot and stop import clients before rollback; an older snapshot cannot
remember imports performed after it. Version 4.0/4.1 and legacy 1.0/2.0 imports
remain supported, but older application releases cannot read new 4.2 exports.
No production database migration is performed by the local implementation work.
