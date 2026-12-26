# Architecture

Claude Counter is a local-only MV3 extension (Chrome + Firefox, plain
JS, no build step for development). This file records the invariants
the code is held to; `test/guards.test.mjs` and
`test/integration.test.mjs` enforce the mechanical ones.

## Contexts and state ownership

Four execution contexts share `storage.local`:

| Context | Owns | Writes |
|---|---|---|
| Content script (per claude.ai tab) | Ingestion, forecasting, in-page UI | Snapshot, history, profiles, context, draft, two settings (compact row, dismissal) |
| Popup | Settings, clear/import history, refresh request | Settings, history (clear/import), refresh flag |
| Background (SW / event page) | Badge, notifications, digest, queue reminder | Every merged write; schema version, digest week, queue reminder |
| Page world (injected bridge) | fetch/SSE interception, usage/conversation RPC | Nothing (postMessage only) |

Merge semantics for every shared key live in one pure module,
`src/shared/storage.js` (`mergeStorageWrite`): history/profiles
union-merge, snapshot/context/draft newer-wins (future timestamps
clamped), forecast log dedupe-by-key, sponsored dismissal sticky,
and a clear-history tombstone (`ccHistoryClearedAt`) so a stale
tab's union-merge can never resurrect cleared points or chat contexts. Org switch
and clear use `replace: true` (wholesale, no union; a clear empties the
profiles in storage, not the sender's copy of them), and the
tombstone still applies to them. An org switch still merges
`ccProfiles`, since one tab's copy may lack points other tabs stored.

Org isolation: a write belongs to the org named in its snapshot, not
the sender's current org, which may have changed while the write was
buffered. If that snapshot loses to a newer one from another org, its
history is dropped too, so live snapshot and history always describe
the same account. The losing org's points stay in its profile (when
account profiles are on). A context is stored only if its org matches
the live snapshot's. Forecast-log entries carry `accountId` and the
queue reminder carries `orgId`; readers ignore another org's. Tabs
read the org from the cookie first, and stream events carry the org of
the request they came from. An org the cookie names but storage does
not know replaces stored state only after `/usage` answers for it (in
this tab or another); until then its stream readings are shown and held
in memory, not stored. In a tab, everything about the account on screen
lives in one object (`newOrgState` in `main.js`). A switch replaces that
object whole, so no field can be forgotten.

The background is the single writer: content tabs and popup send
`cc:storage-write` runtime messages and the background merges on one
serialized chain. `validateStorageWrite` holds the message contract
(writable keys, shape per key, 2MB cap); the sender is checked first.
Each stored object has a field allowlist (`FIELDS`), settings, reminder
and fetch status included: a field it does not name is dropped.
Every merge, `replace: true` included, ends in `enforcePrivacy`:
no organization names, no profiles or chat IDs the user turned off,
and a sticky sponsored dismissal. Writes from a claude.ai tab are marked
`fromPage` (the background sets it from the sender) and change only
`PAGE_SETTINGS` within `ccSettings`. Once a day at worker start the
background also drops history and chat contexts older than 90 days, and
the profiles of accounts not used since.
The reply is `{ok: true, merged}` or `{ok: false, error}`. This
exists because Web Locks are origin-scoped — content (claude.ai)
and extension contexts cannot lock against each other. Senders share
one function, `sendStorageWrite`: a refusal is final and rejects. No
reply is asked once more, since a worker stopped mid-message is started
again by the next one. Only if that also goes unanswered is there a
direct write, with the same validation, merge, and quota recovery. It
never migrates or stamps a version: an old store stays marked old, and
the next worker start migrates it.
Popup refresh uses a leader lock so N tabs produce one `/usage`
fetch. Unauthenticated bridge events are token-bucket rate-limited
in the client, and stream events that repeat the current reading skip
persistence; an identical `/usage` reply is stored, as confirmation.
Stored state carries `ccSchemaVersion`; `migrateStored` runs the
ordered `MIGRATIONS` steps (one per version) and is the only thing
that stamps a version. Only the background calls it. The
background queues it first on the store chain at every start, so no
write it serializes can land before the migration or downgrade a newer
schema. On quota failure the background sheds profile histories and
retries once on the chain, then reports the error — never silent.

The worker can be stopped at any time. Listeners are registered
synchronously, in-memory state is only a cache or a queue, and
badge, digest and queue-reminder jobs are serialized and re-read
storage on each run, so overlapping triggers cannot notify twice.

## Trust boundary

The page world is untrusted: any claude.ai script can postMessage.
Therefore:

- RPC responses are matched by 128-bit random request IDs. That stops
  blind forgery only: page scripts can read the ID from the broadcast
  request, so responses are validated like any other input. Request
  kinds are allowlisted (`usage`, `conversation`, `ping`) with
  validated IDs (a parity test holds the bridge's copy to
  `validateBridgeRequest`), replay dedupe, and per-kind rate limits in the
  bridge. There is no hash/eval/arbitrary-URL kind.
- Unsolicited events (`cc:message_limit`, `cc:conversation`, …)
  cannot be authenticated, so they get strict per-type schema
  validation (`validateBridgeEvent`), byte budgets in the bridge
  (256KB SSE event, 1MB usage, 16MB conversation, streaming reads),
  clamped parsers, and the snapshot-integrity merge
  (`mergeSnapshot`): an implausible all-zero reading never overwrites
  a good one before its reset time.
- Rendering is `textContent`-only; no `innerHTML`/`eval`/`Function`
  anywhere in shipped JS (guard-tested). Permissions are `storage`
  plus optional `notifications`; content scripts match only
  `https://claude.ai/*`.

## Bridge lifecycle

`src/content/early-bridge.js` runs at `document_start` and injects
`src/injected/bridge.js` before the framework caches
`window.fetch`/`history`. The bridge guards against double
injection. `bridge-client.js` proves liveness with a `ping`
handshake (timeout, retryable) before RPCs; a bridge that never ran is
re-injected on the next call instead of timing out forever. A page
that forges the guard flag can still keep the bridge from starting.
Conversation RPC returns its payload once, as the response — never
also as an event. When a chat is opened the RPC says `reuse`: if the page
is downloading the same tree, or did so seconds ago, the bridge answers
with that copy instead of fetching it again.

## Module rules

Shared pure logic loads in one fixed order everywhere (manifests,
popup, background `importScripts`, tests):

```
core -> usage -> i18n -> analytics -> advanced -> reliability -> storage -> transfer -> events
```

`core.js` owns the primitives (`num`, `clamp100`, `median`,
`quantile`, `sliceStr`, `cleanText`, the ID rule `isId`) and `assertDeps`; each module asserts its
dependencies at load and merges into `ClaudeCounter.shared` —
never overwrites it. A wrong order throws immediately instead of
silently degrading parsing. `i18n.js` holds only the strings used on
claude.ai; `i18n-extension.js` (popup, welcome page, notifications)
loads right after it everywhere except the content scripts, which also
stop at `storage.js`: `transfer.js` (CSV/JSON export, import, backup
files, schema migrations, history expiry) and `events.js` (badge, digest, messages left, forecasts, cost,
advice, the reference `validateBridgeRequest`) are for
extension pages and the background. Guard tests assert the order is
identical in every inventory and that `build.sh` packages every
manifest-referenced file.

## Failure contract

- Failed/empty/zero refresh keeps the last good reading, labelled
  stale — never zeros, never blank.
- 429/5xx backs off exponentially with jitter, honoring
  `Retry-After`; bridge rate-limit refusals do not count as upstream
  failures.
- Tick, background alert/digest/queue paths are error-isolated; one
  throw cannot kill a loop or vanish as an unhandled rejection.
- Absent payload fields stay absent (hidden), never shown as 0.
  Modelled numbers are labelled estimated/modelled at the call site.

## Known limits

- The background store is a merge serializer, not a database:
  whole-object values, no per-org keying or CAS versions yet.
- No `alarms` permission is requested, so the badge greys out, rotates,
  and reminds only when something wakes the worker: a storage change, a
  worker start, or (badge only) switching tabs.
- Page-world events remain forgeable in principle; the mitigations
  bound the damage (schema, caps, integrity merge) rather than
  authenticate the sender.
- The userscript under `userscript/` is a legacy, unsupported fork
  (see its header); the extension is the supported install.
