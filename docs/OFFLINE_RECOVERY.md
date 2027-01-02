# Offline write recovery (GC-009)

GC-011 defines the [private browser-data lifecycle](PRIVATE_BROWSER_DATA.md): logout/expiry purge private read caches while retaining unsent work in original-owner quarantine. Cached offline access is limited to 12 hours after online identity verification.

Supported vehicle, expense, reminder and todo record writes can be saved locally when a network request fails. The app reports a local save only after the worker acknowledges durable storage. Account/security actions, backups, generic uploads and action endpoints remain outside this queue. Expense receipts use the explicit parent-and-file workflow described in [RECEIPT_DRAFTS.md](RECEIPT_DRAFTS.md).

Open **Settings → Sync status → Review drafts** to inspect unsent changes. Export includes both paused and waiting drafts. Reviewing, exporting, discarding and resuming require the original account to be verified online, preserving GC-007's ownership checks.

- **401/403 or identity mismatch:** drafts pause. After a fresh sign-in to the same account, explicitly resume them. Automatic reconnect does not change their owner or sign-in generation.
- **Access token run out, session still good:** not a sign-out. Before it sends a draft the worker renews the session, as an open page does, taking turns with the pages (see [SESSION_AVAILABILITY.md](SESSION_AVAILABILITY.md)); the drafts then go out for the same owner and sign-in generation. A renewal the server refuses means the session is over, and the drafts pause as above. A renewal that cannot be made (no connection, a server error, a page that holds the renewal for more than five seconds) leaves the sign-in alone, and the drafts wait for the next attempt. An open page treats its own renewal the same way: one that cannot be made fails the request that needed it and does not sign the reader out, so the waiting drafts are not set aside, and an application opened meanwhile starts from the saved profile and not at the sign-in form. In a browser without Web Locks the worker does not renew: the drafts wait until an open page has renewed the session.
- **409 revision conflict:** compare the saved record with the draft, edit fields, and queue the reviewed change. It uses the revision displayed in the comparison and a new operation key. Another concurrent edit pauses it again. Deleted records and reused operation keys require export/discard and manual review; they are not automatically overwritten or recreated.
- **400/422 validation:** correct the retained fields and queue a new attempt.
- **429, 408, 5xx or network failure:** keep the exact original payload/key for retry. Retry-After is respected with a 30-second minimum and a one-day maximum. Other rejections remain available for export/discard.
- **Over 24 hours old:** pause for review, resume or export. Time alone never deletes a draft.

The last-sync timestamp records a successful server acknowledgment, including an idempotent replay of an already committed operation. Registering a future sync event, an empty replay and failed requests do not advance it. Counts and timestamps survive reloads.

### Charging changes

The [charging form](CHARGING.md#save-a-charge-offline) checks whether
the active worker supports charging. Older workers require an online
save. For a conflicting edit or deletion, compare the stored charge with
the draft before approving the new revision. The vehicle, charge and
reviewed receipt references stay fixed. A new bill replaces the estimate
in the same session. Review the charge first if a photo is waiting for
that change. A later conflict on the [receipt link](RECEIPT_DRAFTS.md#charging-receipts)
keeps the file available separately. Changing accounts closes the review
panel and clears open confirmations.

## Worker and storage contract

`GearCargoMutationIdentity` schema 2 adds a durable `pending` table alongside the existing identity state and quarantine. Queue metadata is version 3. A pending request stays in IndexedDB throughout its network attempt. Successful removal and the committed timestamp share one transaction; rejection moves the full sanitized request to quarantine transactionally. Recovery uses a row version to reject stale edits.

A discard names what it removes. "Discard paused changes" lists the paused drafts when it asks for confirmation and sends their IDs and versions; the worker removes exactly those, and only while each is still at the version listed. If one was repaired, resumed or removed meanwhile, for example in another tab, nothing is discarded and the panel says the drafts are no longer as shown. A draft that arrived after the question stays. Discarding one draft is held to its version in the same way.

Native sync events and `FORCE_SYNC` call the same serialized replay implementation. A 20-second IndexedDB lease also excludes overlapping worker instances. A request can outlive that lease, so each send first marks its stored draft, and a retry is written only by the attempt whose mark is still on a live draft: an attempt that another worker overtook cannot bring back a draft that was completed or discarded meanwhile. A terminated worker can leave the lease until expiry; the next attempt can then resume. Fetches are bounded to three seconds, batches stop starting new requests after seven seconds, and page messages time out after fifteen seconds. The seven seconds also hold between the upload, the file check and the link of one receipt: each finished stage is saved on the draft, and the next replay continues from there. A page whose wait runs out while the worker is still sending keeps showing the sync as running and reports no failure; it stops when the worker reports the queue. A session renewal is the exception: the worker waits up to five seconds for its turn and gives the renewal itself fifteen, because the server has replaced the session by the time it answers and an answer cut short would lose it. A renewal that slow can outlast the lease; the operation key keeps a second send from creating a second record. A lost acknowledgment does not imply a lost draft.

Without Background Sync, manual sync, reconnect, restored sign-in, worker replacement and the open page's 30-second retry timer run the same implementation. The signed-in shell owns that timer and those listeners once, whichever badge its header shows; the header badge, the Settings card and the account-deletion hint read the same state. Such a browser cannot wake this application after all its tabs close; reopen it online to continue. A browser with Background Sync can replay without an open application tab.

Activation lazily copies existing GC-008 Workbox entries before deleting their old rows, preserving payload, operation key, base revision and owner. Deterministic IDs make interrupted migration repeatable. Older unscoped entries stay quarantined and their security payloads are removed. Already quarantined entries without retry headers remain export/discard only. Downgrading to an older worker cannot process schema-2 pending drafts; re-upgrade to access them. Do not clear browser storage as a rollback step.

Storage remains local to this browser profile. Clearing site data, browser eviction, losing the device, or writes already lost before upgrading cannot be repaired by this feature. Export valuable drafts. Expense receipts now have a separate durable child workflow (GC-010); see [RECEIPT_DRAFTS.md](RECEIPT_DRAFTS.md). Vehicle photos and generic uploads remain outside this queue.

## Validation

From `frontend/`:

```sh
npm test -- --run
npm run lint
npm run build
```

The browser checks use Playwright, a built frontend, Chromium and the isolated `backend/tests/browser_queue_fixture.py` server. The fixture requires `GC_BROWSER_QUEUE_TEST=1`, synthetic secrets, disposable `/tmp` storage, and a Unix socket; never load it in production. Set `GC_FRONTEND`, `GC_BACKEND_SOCKET`, `PLAYWRIGHT_MODULE`, `GC_CHROMIUM` and a separate `GC_BROWSER_OUTPUT` directory, then run:

```sh
node frontend/browser-tests/offlineRecovery.mjs
node frontend/browser-tests/queueUpgrade.mjs
node frontend/browser-tests/mutationRetries.mjs
node frontend/browser-tests/queueIdentity.mjs
node frontend/browser-tests/backgroundSyncLifecycle.mjs
```

Use a fresh fixture database per script. `queueUpgrade.mjs` additionally needs `GC_BEFORE_FRONTEND` pointing to a built GC-008 frontend. The older unscoped migration scenario in `queueIdentity.mjs` uses a pre-GC-007 build in that variable. The recovery suite removes SyncManager from both the page and worker prototypes and asserts its absence. It uses real server revision conflicts and controlled transport/HTTP faults for the remaining failure matrix.

`backgroundSyncLifecycle.mjs` is the script that checks what the browser does with Background Sync on its own. The other scripts take SyncManager away from the worker they serve, dispatch the sync event themselves through DevTools or have the page ask for the replay; this one serves the worker as built, keeps a browser profile on disk and reads Chromium's own Background Sync log. It covers a clean browser restart, an offline write that the browser holds while offline, a replay with no application tab open once the network returns, a replay by a relaunched browser after its process was killed, a failed attempt that the browser repeats by itself on a restarted worker, and a worker update between a failed attempt and the browser's next one. Four more scenarios let the access token run out before the browser syncs (the script removes its cookie, as the browser does when the token's lifetime ends): with no application tab the worker renews the session, waits for a slow answer and sends the draft; with a tab open and the page already renewing, the worker waits its turn and does not renew again, and the page stays signed in; a renewal the server cannot take just then fails the sync without pausing the draft or ending the sign-in, and the browser's next attempt renews the session and sends the draft; and with a tab open during such a renewal, the page's own request fails without a sign-out and the application opened meanwhile starts from the saved profile, with the draft still waiting and the private caches kept, after which the page's next request renews the session and the browser sends the draft. Another scenario leaves the access token alone and has the server answer the application's own question at its start, who is signed in, with its 503 `AUTH_UNAVAILABLE`: the application starts from the saved profile and not at the sign-in form, asks for no renewal and keeps the sign-in and the private caches, and its next start is answered as usual. The last two open a sign-in page (`/login`) in a second tab. With the access token run out and a draft waiting for the browser's next attempt, the page renews the session once and goes on into the application: the draft still waits, the private caches and the other tab's sign-in stay, and the browser then sends the draft once. With the refresh token's cookie removed as well, the server refuses the renewal and the sign-in ends on the device: the private caches are removed, the other tab is signed out and the page asks for a sign-in. Start its fixture with `GC_BROWSER_CSRF_TEST=1` and `CSRF_TRUSTED_ORIGINS=http://127.0.0.1:51914` as well, and keep loopback port 51914 free: as on a deployed server, a replay then needs request proof, which the worker has to fetch with no page open, and the script stops if the fixture takes a write without it. It needs a full Chromium in `GC_CHROMIUM`: Playwright's headless shell has Background Sync switched off, and the script stops with that message. `GC_BEFORE_FRONTEND` is optional here: with it the update starts from that earlier built frontend, and without it the same build is served again as the update. The script shortens Chromium's five-minute wait before it repeats a failed sync to 35 seconds through the browser's Background Sync field trial. It restarts the browser cleanly once after sign-in, because Chromium writes cookies to the profile in batches of up to 30 seconds and a browser killed inside that window forgets the sign-in.
