# Receipt drafts (GC-010)

GC-011's [private browser-data lifecycle](PRIVATE_BROWSER_DATA.md) preserves submitted receipt drafts in original-owner quarantine across logout/expiry. Unsaved shared receipts and private read caches are purged; anonymous shares are never handed to the next account.

Fuel, charging, service, repair, tax, parking, insurance and consumable forms save the expense operation and receipt Blob or existing attachment reference together in one IndexedDB transaction. Local saving requires an active service worker and the originating account's local identity. A storage failure leaves the form open with its inputs and file intact. Neither record is added on a failed transaction. Charging retains an online save path for older browsers.

The worker acknowledges the local commit before requesting Background Sync and starting online replay. The form can close even while an older request is still in flight. The confirmation means the expense and receipt are saved on this device. Server changes may appear later. Without Background Sync, the app also retries on reconnect and periodically while open. Reopen the app online with the original account to resume pending work.

## Receipt status

The indicator under the header stays visible as you move between screens. Select **Sync status** to go directly to the recovery panel in Settings. After saving with the keyboard, press Enter on the focused link to open the panel. Automatic retries leave keyboard focus alone.

| Status | Meaning | What to do |
| --- | --- | --- |
| Saved on this device | The expense and file or attachment reference are stored together. An automatic retry may be waiting. | Keep the site's data. Go online to resume. |
| Syncing | The worker is trying to send the expense or attach its receipt. | Wait for the result. Avoid entering the same expense again. |
| Synced | The server confirmed the intended vehicle, expense and attachment, and the local draft was cleared. | No action is needed. The confirmation disappears after five seconds. |
| Action required | A rejected write, expired session or conflict needs review. | Sign in online as the original owner. Resolve any expense issue in **Review drafts** before retrying the receipt. |

When several drafts exist, the indicator prioritizes action required, then active attempts, then waiting drafts. The count refers to the displayed state. A removed draft, empty queue or failed status read cannot trigger **Synced**. Restarting restores pending work from local records. Completed notices are temporary and do not create a history.

Receipt progress messages go only to tabs bound to the current account and session. They contain no file, filename or submitted fields. A confirmed expense refreshes the relevant open totals and lists even if attaching its receipt fails. A confirmed link refreshes affected document and expense views. The app groups confirmations that arrive within 80 ms to limit repeated reads. A tab still controlled by an older worker can show a local acknowledgement until the new worker takes over. Reload online to pick up the current worker.

<a id="reviewed-fuel-receipts"></a>

## Reviewed receipts and invoices

When you review a saved [fuel receipt](RECEIPT_SUGGESTIONS.md#saving-a-reviewed-fuel-receipt),
[service invoice](RECEIPT_SUGGESTIONS.md#saving-a-reviewed-service-invoice),
[repair invoice](RECEIPT_SUGGESTIONS.md#saving-a-reviewed-repair-invoice),
[parking ticket](RECEIPT_SUGGESTIONS.md#saving-a-reviewed-parking-receipt),
[tax receipt](RECEIPT_SUGGESTIONS.md#saving-a-reviewed-tax-receipt),
[insurance document](RECEIPT_SUGGESTIONS.md#saving-a-reviewed-insurance-document)
or [consumable purchase](RECEIPT_SUGGESTIONS.md#saving-a-reviewed-consumable-purchase),
the worker stores the document ID alongside the confirmed fields, without
copying the file. It rejects a second local draft for the same account and
attachment, even across expense types. Reusing the same operation
key and inputs acknowledges the existing draft.

The POST to `/api/fuel`, `/api/services`, `/api/repairs`, `/api/parking`,
`/api/taxes` or `/api/consumables` includes
`receipt_attachment_id` and `receipt_revision`. Each reviewed expense
requires an explicit date, currency and total. Parking and tax also require a type.
Reviewed non-permit payments ignore any leftover permit and renewal fields.
Only an explicitly recurring permit with an expiry and frequency can repeat.
For a tax receipt, the payment date supplies both `date` and `paid_date`.
An optional `valid_until` supplies `due_date`. The server calculates
`next_due_date` only for an explicitly repeating payment with a validity
date and frequency. A one-off leaves existing schedules intact.

For a consumable, the confirmed type and description identify one purchase.
The submitted `amount` already covers the full quantity. Neither the server
nor a retry multiplies it by `quantity`. The purchase and document link commit
together. A retry preserves the entered wear settings. The server never reads
lifespan or warranty limits from the scan.

For a policy, the POST to `/api/insurance` includes the same document ID and
revision, plus the provider, policy type, positive premium per payment,
currency, payment frequency and both coverage dates. It needs no separate
purchase date. The worker verifies the returned `policy.id`, vehicle,
`policy.document_attachment_id` and matching file with a null `entry_id`.
An expense with the same numeric ID cannot confirm a policy save.
See [policy ownership](ATTACHMENT_CONSISTENCY.md#reviewed-insurance-documents).

The server checks ownership, vehicle, archive state, document type, existing
links and revision. One transaction creates the entry or policy, links the document
and records the retry result. If the reply is lost, the worker sends the same
operation again. It clears both local records together after verifying the
returned parent, vehicle and attachment IDs. This flow needs no additional
upload or link request.

If another save or an update to the document wins the race, the rejected
request creates no expense. Open **Sync status** and check the uploaded
file. If it has a link, open the existing expense. Otherwise, keep a copy of
any manual changes you need, discard the paused expense in **Review drafts**
and start again from the saved document. Discarding that draft also removes
its local reference. The server file and any committed expense remain intact.
An edit to a paused draft cannot change the vehicle, document or revision.

Deploy the backend on all instances before the frontend. A current document
read signals support through `fuel_receipt_revision`, `service_receipt_revision`,
`repair_receipt_revision`, `parking_receipt_revision`, `tax_receipt_revision`,
`insurance_receipt_revision` and `consumable_receipt_revision` for the supported forms.
Refresh online if the cached read predates support. Activate the updated
service worker before saving a reviewed expense. A worker without support
for the selected type refuses that draft and the form stays open.
Keep this backend available while any reviewed drafts are outstanding,
including during a frontend rollback. Existing upload
drafts continue through their original workflow. No database or IndexedDB
schema change is needed. The saved expense and file use the existing backup,
restore and deletion relationships.

## Charging receipts

With a compatible worker, **Save** stores the charge fields and original
file together even when online. For a reviewed receipt, the charge POST
or PUT carries the existing attachment ID and revision. The server claims
the document in the same transaction. The worker verifies the returned
vehicle, charge type, session ID and attachment link before clearing the draft.

For a new photo or PDF, replay first saves the charge, retaining its ID
and revision. The worker stores the uploaded file ID, checks the file is
still unlinked on the same vehicle, then sends a receipt-only PUT to that
charge with both revisions. A missing reply reuses the same key and body.
A stale charge requires review. If only the uploaded file's revision
changed during recognition, **Retry attachment** rechecks the same
unlinked upload and retains the original charge revision. If the charge
or file is no longer a match, open both from **Sync status** and download
the original before removing the local draft. Never re-enter a charge
that already appears in history.

Use the F05-E server or newer before installing the F05-F client and
worker. The existing schema 3 stores the extra charge revision without
a migration. Unsent changes live on this device and stay outside server
backups. Sync or export changes and download pending files before a
downgrade. Older workers cannot safely process pending charge links.
Keep site data intact and restore the compatible worker to resume.

## Recovery for uploads and separate links

The parent keeps its GC-008 operation key. After its idempotent server response supplies the parent ID, the worker uploads the retained Blob with a separate persisted key and links it with another persisted key and an attachment revision. The original file remains local until the server confirms the intended parent. OCR and expense submission share the upload key, including when the OCR response is lost or its callback is late. Insurance linking uses an explicit `insurance_id`, never an expense ID with the same number.

Settings → Sync status shows **Receipts waiting to attach** while work remains. The list updates as each stage changes. It offers retry, original-file download and explicit removal of the local draft. Removal stops attachment retries and leaves the expense and any already uploaded file in place. Uploaded files remain accessible in vehicle documents.

- Upload 413 and other permanent rejections retain the file for download/retry after correcting the cause.
- Network/5xx/429 failures preserve operation keys and retry with backoff. Lost successful responses replay the original result instead of creating another file.
- Link 409 retains both the Blob and uploaded attachment ID. A known revision conflict requires explicit review before a new link intent. Conflicting parents and unknown operation conflicts cannot be overwritten automatically.
- The link is for the parent as the server acknowledged it. The draft keeps that expense's or policy's revision, the link request sends it as `parent_revision`, and the server compares it under the parent's lock. A parent that was edited since, for example a policy that has received another document, or a number that now belongs to another record, answers 409 `RECEIPT_PARENT_CHANGED`: the file stays, the draft shows under **Receipts waiting to attach** as having a different parent, and nothing is linked. A draft saved by an earlier version carries no revision and waits for review the same way, as does any draft when the server does not announce the check (`link_checks_parent_revision` in the attachment's details).
- Sign-in changes pause receipt replay. Another account cannot upload, view, export or discard the original account's draft. Review requires live verification of the original account; authentication failures require a fresh sign-in before resuming.
- Parent validation/conflict recovery remains in the existing unsent-changes panel. A receipt follows its repaired parent's successful result. Moving the expense to another vehicle requires explicitly removing its local receipt first.

Limits are 10 MiB per file, 50 MiB of local receipt files and 100 receipt drafts per browser profile. The transaction checks the total before committing, and actual browser quota errors abort both writes. After 24 hours, automatic receipt replay pauses for review; files are never deleted merely because they are old. Download important files before clearing site data. Browser eviction and device loss cannot be prevented by this local store.

The store is `GearCargoMutationIdentity` schema 3, with a `receipts` table. Existing identity, pending and quarantine records are preserved. Old queued expenses never stored their missing files; upgrading cannot reconstruct those receipts, which must be selected again. Older workers cannot process the new receipt store; re-upgrade without clearing site data. Deploy the updated backend before the new frontend, especially for explicit insurance links.

Upload and link routes now reject mismatched parent/vehicle pairs before modifying metadata or creating files, and derive an omitted vehicle from its verified parent. Historical/imported mismatches remain GC-017 work. The separate todo/reminder document flows and vehicle photos are outside this expense-receipt rollout; a task's document uses its own link, see [Attachment parent consistency](ATTACHMENT_CONSISTENCY.md#reminder-and-to-do-documents).

## Validation

[Reviewed fuel tests](../backend/tests/test_reviewed_fuel.py),
[service invoice tests](../backend/tests/test_reviewed_service.py),
[repair invoice tests](../backend/tests/test_reviewed_repair.py),
[parking receipt tests](../backend/tests/test_reviewed_parking.py),
[tax receipt tests](../backend/tests/test_reviewed_tax.py),
[policy document tests](../backend/tests/test_reviewed_insurance.py) and
[consumable tests](../backend/tests/test_reviewed_consumable.py) exercise
rollback, same-key replay and concurrent saves. The [service](../frontend/src/__tests__/reviewedService.test.jsx)
and [repair](../frontend/src/__tests__/reviewedRepair.test.jsx) form tests
check totals, cancellation and manual confirmation. [Fuel form tests](../frontend/src/__tests__/reviewedFuel.test.jsx)
cover all nine source and display unit combinations. The browser recovery
suite submits a saved file from two offline tabs, drops a successful fuel
response and checks the link before and after retry. It also queues the same
repair twice and verifies that a competing service draft cannot claim the
invoice. Reconnecting leaves one repair with the original file. The
[parking form tests](../frontend/src/__tests__/reviewedParking.test.jsx) check
explicit permit choices. The browser suite retries a ticket with no readable
location offline and checks for one linked payment with no renewal.
The [tax form tests](../frontend/src/__tests__/reviewedTax.test.jsx) cover
renewal choices and optional insurance when offline. The browser suite
retries a tax payment with a separate validity date and confirms one linked
payment without a new schedule.
The [insurance form tests](../frontend/src/__tests__/reviewedInsurance.test.jsx)
check explicit frequency, dates, currency and premium calculations. Browser
recovery queues the same policy twice offline and checks that one policy
owns the original document after reconnecting.
The [consumable form tests](../frontend/src/__tests__/reviewedConsumable.test.jsx)
check item totals, manual wear limits and confirmation. Browser recovery
retries a two-blade purchase offline and checks for one linked total and
no replacement alert.

Run `npm test`, `npm run lint` and `npm run build` in the frontend. Backend checks include `tests/test_receipt_draft_links.py` and retry, identity, upload, backup and deletion regressions on SQLite and PostgreSQL.

Use [receipt recovery](../frontend/browser-tests/receiptRecovery.mjs) and [background replay](../frontend/browser-tests/backgroundSyncLifecycle.mjs) with the isolated fixture described in [offline recovery](OFFLINE_RECOVERY.md), a built frontend and disposable persistent Chromium profiles. Receipt checks include immediate browser closure, original bytes after restart, held and lost replies, expense and link conflicts, automatic and manual retries, account switching, explicit removal, OCR handoff, a missing worker and atomic quota failure. Use the [delayed receipt benchmark](BROWSER_BASELINES.md#delayed-receipt-saves-p06-a) to compare local acknowledgements with and without a backlog. Never load the test fixture in production.
