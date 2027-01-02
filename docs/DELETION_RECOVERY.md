# Permanent deletion and retryable cleanup

Vehicle hard deletion and account deletion (by an administrator or by the account
owner) use one database transaction for relational cleanup and `deletion_tasks`.
Physical files and Redis data are removed only after that transaction commits. A
failed database commit therefore leaves the original files intact. Soft deletion
still archives the vehicle and does not queue file deletion.

The existing foreign keys remain restrictive, except for the existing session
and report-share cascades. The service explicitly deletes owned rows in dependency
order. A reference from another account or vehicle stops deletion with HTTP 409
and a repair message; it is not silently cascaded. Ordinary successful responses
remain HTTP 200 with `Vehicle deleted`, `User deleted` or `Account deleted`, plus
`cleanup.state`:

- `completed`: committed cleanup tasks finished, or a file was retained because
  another surviving record still owns it.
- `pending`: relational deletion committed; remaining cleanup will retry. The
  interface displays this distinction. A cleanup failure does not falsely report
  that the vehicle/account deletion failed.

A database connection failure during commit returns an error asking the user to
refresh before retrying: the result can be ambiguous. Committed tasks remain
recoverable independently of that HTTP response. There is no file deletion from
uncommitted tasks.

## Self-service account deletion

The owner deletes their account from Profile → Security (`DELETE /api/auth/account`)
after re-entering the password, plus a live authenticator code or an unused backup
code while 2FA is on. Refused credentials return HTTP 403 (never 401, which the web
client treats as an expired session) and are audited. The last active administrator
is refused with HTTP 400. Deletion writes the same PII-free audit row as
administrator deletion, without an actor, and the response expires both auth cookies.
The restricted `security_audit` log also records `account_deleted` with the account's
id and email, under its existing PII policy.

Deleting an administrator's account, by themselves or by another administrator,
also deletes every activity-log row recorded under that account, including their
administration events (for example, the record of an account they deleted).

Each attempt, refused ones included, holds the instance-wide exclusive lease from
before authentication until its response. While other requests or background jobs
are running it waits up to 10 seconds for them, then gets HTTP 503 `SERVER_BUSY` for
retry; every request arriving while the password and backup codes are checked gets
HTTP 503 for retry. Attempts are limited to five per hour per account.

Unsent changes and receipt drafts already stored on the deleting device are not
removed: they stay in owner-bound quarantine that only the deleted account could
review. The form warns when the device holds any; sync or discard them first.

## Relationship policy

This inventory covers all current inbound foreign keys and the relevant logical
references. A regression test requires a policy review when new FKs are added.

| Records / references | Vehicle deletion | Account deletion |
|---|---|---|
| `vehicles.user_id` | Delete selected owned vehicle | Delete owned vehicles |
| `entries.user_id/vehicle_id`; fuel, service, repair, tax, parking, consumable subtype IDs | Delete all selected expenses, including base entries | Delete owned expenses and their subtypes |
| `tax_entries.insurance_policy_id` | Delete expense before its policy | Same |
| `attachments.user_id/vehicle_id/entry_id` | Delete vehicle and entry-linked documents; queue their files | Also delete unbound owned documents |
| `insurance_policies.user_id/vehicle_id/document_attachment_id/renewed_from_id` | Delete selected policies/renewals before documents | Delete owned policies; preserve foreign owners through restrictions |
| `reminders.user_id/vehicle_id/source_service_id` | Delete selected and source-service-linked reminders | Also delete unbound owned reminders |
| `todos.user_id/vehicle_id` | Delete selected children | Delete owned children |
| `notification_logs.user_id/subscription_id/reminder_id/vehicle_id` | Delete logs for selected vehicle/reminders first | Also delete owned and owned-subscription logs |
| `due_dismissals.user_id` and logical `kind/ref_id` | Delete only matching owned occurrences | Delete all owned dismissals |
| `report_shares.user_id` and JSON `vehicle_ids` | Revoke shares explicitly selecting the deleted vehicle | Delete owned shares |
| `backups.user_id`, `backup_schedules.user_id` | Keep | Delete schedules/records; queue every file in the account's backup folder, including archives whose record retention already removed |
| `push_subscriptions.user_id`, `user_sessions.user_id`, `email_consent_logs.user_id`, `activity_logs.user_id` | Keep | Delete owned rows, including stored PII |
| `passkeys.user_id` | Keep | Delete owned passkeys |
| Blocked IP/device `target_user_id`, `blocked_by_id`, `unblocked_by_id` | Keep | Detach links and scrub target email/descriptions; preserve the instance security block |
| Admin activity JSON `created_user_id`, `target_user_id`, `deleted_user_id` | Keep | Scrub target identifiers/email and description; keep the administrator's audit event |
| Vehicle photos, thumbnails and account avatars | Queue the selected original and both available thumbnail sizes | Also queue avatars, including superseded files in the account avatar directory |
| Redis session/location/device/2FA and email attempt keys | Keep | Retry removal scoped to deleted account; never purge another account's keys |
| Personal backups in the [backup mirror](BACKUP_MIRROR.md) | Keep | Once the account's local backups are gone, retry removal of its mirror folder until the mirror folder that received the copies is mounted again. The task names that folder; a different folder is never emptied. The mirror would copy back a local file that is still pending |

Removing a single push subscription, outside those two flows, keeps the account's
notification history and clears `notification_logs.subscription_id` on the rows
that named it. Evidence: [subscription removal](../backend/tests/test_push_subscription_removal.py).

Replacing or removing a vehicle's photo queues its original and each existing
thumbnail in the same transaction as the change. The next cleanup run checks
each file independently, normally within five minutes. A surviving reference,
including an archived vehicle, protects all three files. An unsafe path such as
a symbolic link stops the change with HTTP 409 and a repair message.

If a replacement rolls back, the old files remain and the new ones are discarded.
If the connection drops during commit, refresh before retrying. The server checks
the saved photo before unlinking anything. If the database remains unreachable,
the server preserves the files and logs the failed check for operator review.
See the [photo change tests](../backend/tests/test_vehicle_photo_changes.py).

The new account-deletion audit is committed with deletion and contains no deleted
email, name or account ID. Account deletion does not erase independent security
blocks, operator log files, externally exported calendars/backups or existing
administrator system snapshots, including the copies of those snapshots in the
backup mirror. Those have their own retention/access policies; deletion is not a
claim of erasure from every historical copy.

## Vehicle thumbnail backfill

New uploads keep their original bytes. GearCargo creates two WebP previews in
`uploads/vehicle-thumbnails/` with maximum edges of 128 and 640 pixels. It applies
orientation, takes the first frame and never enlarges a small image. Vehicle
responses expose available sizes as signed URLs under `photo_thumbnails` with
keys `"128"` and `"640"`. If decoding is busy or fails, use `photo_url`. Reading a
garage never starts an image conversion.

After deploying all workers, or after restoring a personal ZIP or system archive,
run the following command in the usual application environment as the service user.
Backups carry original photos and omit generated previews. A data-only backup
cannot recover missing photo files.

```sh
flask backfill-vehicle-thumbnails --limit 25 --after 0
```

Each run scans up to 25 vehicles with photo references across all accounts,
including archived vehicles. Choose a batch size from 1 to 100. Repeat with the
printed `--after` value until there is no continuation. A failed batch exits
nonzero and identifies failed vehicle IDs. Check missing originals, decoder
limits, capacity and storage permissions, then retry with the same starting
value. Restarting from zero is safe. The command skips existing sizes, preserves
vehicle revisions and uses the same decoder limits as new uploads.

No schema migration is needed. For rollback, stop the backfill and redeploy the
previous version. It reads the unchanged originals. Older workers cannot queue
new thumbnail removals, so clear only the generated `uploads/vehicle-thumbnails/`
directory during rollback maintenance after verifying the storage path. Rebuild
from originals on upgrade.

## Cleanup and retention

Cleanup normally runs immediately after commit and retries every five minutes in
the existing scheduler. It is safe to retry after a process crash, including
between unlinking a file and acknowledging the task. A successful unlink is
synced to its directory before the task is removed. A missing file is an
idempotent success; unavailable storage retains the task.

Files are checked against their recorded SHA-256 before deletion. Changed files,
unsafe paths and symlinks require operator review. Live references preserve
shared files. Cleanup never renames or recursively removes a mounted media root.
The scheduler handles up to 100 tasks per run, giving less-attempted tasks
priority so a broken path cannot indefinitely starve new work.

There is **no quarantine or undo retention period**. Once deletion commits,
eligible files are purged as soon as cleanup succeeds. Failed tasks and original
files remain until the storage/Redis problem is repaired; they are not silently
discarded after a timeout. Pending account cleanup can temporarily contain the
email needed to remove Redis keys. Restrict access to the database/media and
monitor pending tasks until cleanup completes.

Run in the application's usual environment as its service user:

```sh
flask cleanup-deleted-files --limit 100
```

The command prints completed/pending counts and exits nonzero if work remains or
maintenance prevents access. Larger batches are supported up to 10,000. Repair
permissions, storage or Redis connectivity, then retry. For changed files or
reused account identifiers, review the task and surviving ownership first; do
not blindly delete the file or task. No failed task is a reason to retry the
original account/vehicle deletion without checking its committed state.

A mirror removal waits, with these values in `deletion_tasks.last_error`:

| Value | Meaning | What to do |
|---|---|---|
| `OSError` | The mirror is switched off or not mounted | Mount the folder that received the copies and set `BACKUP_MIRROR_FOLDER` to it |
| `MirrorDestinationChanged` | Another folder is mounted than the one the copies went to | Mount the original folder again. If it no longer exists, the copies are gone with it: delete the task row |
| `MirrorDestinationUnknown` | The task was queued by an earlier release, or before the mirror's first run, and names no folder | Look in the mirror for the folder with the deleted account's number, check that it is not a folder of another installation, remove it by hand, then delete the task row |

## Migration and deployment

Migration `gc003_deletion_outbox` follows `b7c8d9e0f1a2`. It checks every existing
foreign key for orphan rows before creating the outbox. Orphans stop migration
with a table/column/count diagnostic; no rows are automatically discarded. Repair
from verified data and run `flask db upgrade` again. Existing FK actions are not
widened. Downgrade refuses to drop a nonempty outbox; finish cleanup first.

All web/scheduler/queue processes must share the durable POSIX lock directory
introduced by [restore recovery](RESTORE_RECOVERY.md). Deletion and cleanup take
an exclusive lease before writes; busy requests return HTTP 503 for retry.
Stop old application versions and independent SQL/file writers during deployment
and deletion. Mounts must remain available at their configured paths. This
protocol cannot coordinate writers that bypass the application lease.

GC-003 covers permanent vehicle/account deletion. Standalone receipt
replacement/deletion, general ownership validation (GC-017) and independent log
retention remain separate work. GC-004 makes migration/schema-sync failure stop
container startup; see [failed-upgrade recovery](../README.md#upgrade-stopped-by-a-migration-error).
