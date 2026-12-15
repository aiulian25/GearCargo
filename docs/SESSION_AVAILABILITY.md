# Session validity during Redis failures

GC-026 makes `user_sessions` the authoritative record for JWT access authentication
(including the media decorator) and refresh. Every check requires an active user and a matching,
non-revoked session before its configured absolute deadline. Redis keys and JSON
payloads cannot authorize a session or extend that deadline. Missing, revoked or
expired credentials return 401; database verification failures return 503 with
`AUTH_UNAVAILABLE`, `Cache-Control: no-store` and `Retry-After: 5`.

Redis remains an optional JWT cache and additional denylist. A cache read error
falls through to mandatory database verification. A positive denylist result is
persisted as session revocation before rejection. Cache absence/eviction after
recovery no longer rejects a valid durable session; stale cache entries cannot
revive a revoked session. A database error is never interpreted as a cache miss.

Issuance must commit before a token is delivered. Refresh atomically revokes the
old session and creates its replacement, preserving the original absolute
expiry and offline identity. Concurrent refreshes of one session have one winner.
In the web client, the tabs, the installed app and the service worker of one
browser take turns (Web Locks): whoever's turn comes after another refresh finds
the session working and does not refresh again, so the person is not signed out.
The service worker refreshes when its check of who is signed in finds only the
access token run out, before it sends unsent changes or refreshes reminders in
the background; see [OFFLINE_RECOVERY.md](OFFLINE_RECOVERY.md).
A failed refresh ends the sign-in on that device only when the server refused it
(400 or 401). One that could not be made (no connection, a rate limit, a 5xx
such as `AUTH_UNAVAILABLE`) leaves the session as the server holds it. A page
fails the request that needed the refresh and keeps the sign-in, the unsent
changes and the private data; the service worker's unsent changes wait for its
next attempt. An application opened in that state shows the saved profile, as
it does with no connection. So does one whose own question at its start, who
is signed in, is answered 408, 429 or 5xx (`AUTH_UNAVAILABLE` among them): the
server has not said the session is over, and the sign-in form is for a session
that is; see [PRIVATE_BROWSER_DATA.md](PRIVATE_BROWSER_DATA.md).
A sign-in page (`/login`, `/register`, `/forgot-password`, `/reset-password`,
`/change-password`) refreshes for that question as well when the browser holds
a sign-in: the server answers an access token that has run out as it answers a
visitor who never signed in, so only the refresh's answer says whether the
session is over. In a browser that holds no sign-in those pages ask for no
refresh, a sign-out apart (below).
`/change-password` is the one of them that only a signed-in person is shown:
an account with a temporary password is held there until it has set its own.
In a browser that holds a sign-in it therefore refreshes for what its form
sends as well, the new password and the check of its strength, so an access
token that runs out while the page is open costs the person nothing they have
typed. The other four refresh for nothing but that question and a sign-out.
A sign-out refreshes on every page, whatever the browser holds. The web client
lets go of the sign-in on the device first, which takes the person to the
sign-in form, and then asks the server to end the session; the server ends the
session only of a request whose access token it accepts. A sign-out answered
that the token has run out therefore refreshes and is sent again, and the
server ends the session it has just renewed and expires both cookies. A
sign-out that does not reach the server, or whose refresh could not be made,
still signs out the device, and the device keeps that the server is still to
be told. It stores this in the same step as the sign-out, so a tab closed or a
connection lost before the answer changes nothing. The next time the
application is opened in that browser it sends the sign-out again, before it
asks who is signed in, and it asks nothing else until the server has answered:
that question would refresh the session the person left. Until then the
session stays on the server with its cookies in the browser, and the person
can end it from the list of signed-in devices in their profile. A tab left
open does not send it again by itself. A sign-in made in that browser before
the application is opened again takes its place: the browser then holds the
new session's cookies, and the earlier session is left to expire on the
server.
The two pages of a password reset (`/forgot-password`, `/reset-password`) open
for a signed-in person as well, since the server asks for no sign-in to reset a
password; `/login` and `/register` still send a signed-in person on to the
application. Once a password is reset in a signed-in browser, the page asks who
is signed in before it reports the result. The reset has ended every session of
its account, so the answer ends the sign-in in that browser at once when it was
one of them, and keeps another account's. The page keeps its result in its
history entry, because the application is mounted again when a sign-in ends.
Single-device eviction and issuance commit together. Logout and bulk invalidation
commit revocation before best-effort Redis cleanup. A password reset (every
session) and a password change (every session but the one making the change)
commit the new password with revocation, so a failed revocation cannot leave
the password changed while reporting a failure. Expired rows can be pruned;
recent revocation records remain available until expiry or daily cleanup.

## Browser proof and rate limiting

The browser's Flask/CSRF session store is separate from JWT sessions. If a Redis
browser-session read fails, return 503 before CSRF/authentication and preserve
the existing cookie. Do not invent an empty authenticated session. If its write
fails after a view runs, replace the response with 503 and withhold new cookies.
The durable operation may already have committed (for example, logout, refresh
revocation or account deletion); no new credentials are delivered. A fresh
sign-in may be required when Redis recovers. Ordinary mutation retries retain
their existing idempotency contracts; 503 does not prove that an
already-executed write was rolled back.

The Profile account-deletion form therefore treats `AUTH_UNAVAILABLE` as an
unknown outcome. It keeps the person signed in, says the deletion may have
completed and asks them to refresh. After a committed deletion the account is
gone, so the next request fails authentication and the web client signs out and
clears this device's private data; otherwise they can try again. The form does
not sign out locally: the same 503 can arrive before the view ran (a
browser-session read, rate-limit store or database failure), and the browser
would then keep a valid session while the page said it had signed out.

Clients whose requests do not need browser CSRF state can continue through the
JWT database policy if their other dependencies are available. A Redis-backed
rate limiter that loses its store also returns 503; it is not disabled to keep
requests flowing. Redis recovery never removes the database checks. If Redis
lost its stored CSRF state, obtain a new CSRF token before a browser mutation;
old proof correctly fails with 403. Authentication errors do not expose cache
keys, token strings or database connection details.

Existing short-lived HMAC media links retain their separate signature/expiry and
ownership checks; this change does not convert them into JWT sessions.

The legacy `/health` remains a liveness response. Use `/health/ready`
for current dependencies and `/health/live` for restart checks; see
[health policy and bounds](HEALTH_CHECKS.md).

## Upgrade and rollback

Apply migration `gc026_session_authority` (file
`gc026_durable_session_authority.py`) after `gc025_attachment_processing` before
starting the new application. It invalidates all existing JWT sessions once.
Older code treated database writes as best effort, so an apparently valid row
could have a revocation recorded only in Redis. Those missing revocations cannot
be reconstructed safely if Redis has lost data. Requiring a fresh sign-in makes
the authority transition safe without trusting a lost denylist.

Stop all old web/auth writers, apply migrations, and start the new version on all
instances together. Do not mix versions: old writers do not provide the new
commit guarantees. Inform users that an upgrade requires sign-in and preserve
unsent offline drafts; the existing offline identity rules still apply.

The migration adds no columns/tables. Downgrade deliberately does not reactivate
revoked sessions. Rolling back application code restores its unsafe cache-first
behavior; it is not a security recovery. Preserve a backup before changing data.
The application rejects full backups with a different migration revision; older
snapshots need a controlled restore followed by this migration before serving
requests. A same-version full database restore can restore historical session
state like other security data; revoke sessions before reopening access if a
snapshot predates revocations. Personal exports do not include sessions.

Use the application's durable revocation helpers rather than deleting Redis
session keys or adding Redis-only blacklist entries as an administrative logout.
Removing cache data alone is no longer an authoritative revocation operation.
