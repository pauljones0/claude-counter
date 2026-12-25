# Security

## Reporting

Found a vulnerability? Email **claudecounter@pauljones0.uk** rather than
opening a public issue. Include the extension version, browser, and steps
to reproduce. Leave out chat text, cookies, and account details.
Replies are best effort, with no guaranteed response time.

Fixes go into the latest version only, so please check that you are on it.
Ordinary bugs belong in
[GitHub issues](https://github.com/pauljones0/claude-counter/issues).

## Design notes

- No remote code, no `eval`, no remotely fetched configuration. The
  package ships this repo's files as they are. Our own code is
  unminified; `src/vendor/o200k_base.js` is a minified third-party
  bundle, with its version and checksum in
  [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
- Outside the package, the legacy userscript has its userscript
  manager download the tokenizer from `unpkg.com`, pinned by a SHA-256
  hash. It receives no fixes, so use the extension instead.
- The injected page bridge (`src/injected/bridge.js`) only reads
  claude.ai's own responses and answers `postMessage` RPC with two fixed
  claude.ai GET endpoints; it sends conversation content to no server.
  Of a chat it passes on only the open branch and the fields that are
  counted or exported, without thinking text, image data, or account
  details.
- Permissions are minimal: `storage`, content-script access to
  `https://claude.ai/*` only, and `notifications` as an *optional*
  permission requested only if you turn on an alert or import a backup
  that has alerts on.
- `storage` holds settings, the latest usage reading, up to 90 days of
  usage history, per-account records, and recent cost estimates. These
  can include model names, account and chat IDs, project names, credit
  and API spending, and the names of API keys (not the keys), but never
  chat text. [PRIVACY.md](./PRIVACY.md) has the full list.
- Storage writes from the popup or a claude.ai tab go through the
  background page. The background accepts those messages only from
  this extension, and only from an extension page or `https://claude.ai`;
  a sender with no address is refused. Each key has a shape check, and
  readings, chat context, drafts, and history are cut down to a fixed list
  of fields with short text limits. A refused write is dropped. Only when
  the background cannot be reached does the sender write directly, after
  the same checks.
- Your privacy settings are applied to every write in one place
  (`enforcePrivacy` in `src/shared/storage.js`), so a tab with older
  settings cannot undo them. With history off, no new history points are
  saved, except from a file you import in the popup. A claude.ai tab can
  change only the two settings that have a control on the page
  (`compactRow` and `sponsoredDismissed`), so it cannot turn history or
  account records back on.
- After "Clear", writes that carry history, cost estimates, or a chat's ID
  from before it are filtered, so a tab left open cannot bring them back.
- Private windows: the browser keeps the extension out unless you allow it
  there. If you do, it uses the same persistent storage as in normal
  windows. We leave that choice to you instead of blocking it in the
  manifest.
- Page-world usage events cannot be fully authenticated. They are
  rate-limited, schema-checked, and size-capped, and a sudden all-zero
  reading does not replace a good one before the reset time.
- Extension pages (popup, welcome) run under an explicit
  `default-src 'none'` content security policy: packaged scripts only, no
  network connections, no inline scripts or inline styles.
- Page data reaches the DOM only as text, never as HTML. A test bans
  `innerHTML`, `outerHTML`, `srcdoc`, `DOMParser`, `eval`, and the other
  HTML-parsing and code-running calls listed in `test/guards.test.mjs`.
- No ads or sponsored content are shown. The source has an unused module
  for one, switched off by a constant in the code (`SPONSORED.enabled` in
  `src/shared/usage.js`), with no setting or visible UI. Saved settings can
  include its two unused keys, `showSponsored` (default `false`) and
  `sponsoredDismissed`; neither can switch it on. The popup has no code
  for it at all.

## Threat model

| Threat | Mitigation | What remains |
| --- | --- | --- |
| A page script forges or floods bridge messages | Same-window and exact-origin checks, schema and size limits, random request IDs, rate limits | Scripts on claude.ai can observe requests and forge plausible replies, so the counter could show wrong numbers. |
| A page script uses the bridge to fetch data | Two fixed claude.ai GET endpoints, validated IDs, rate limits | None beyond what a claude.ai script can already fetch itself. |
| Chat data is exposed by the bridge | Messages target claude.ai's own origin only, and carry only the open branch and the fields that are counted or exported | Anything already running in the claude.ai page, including other extensions there, can see them. It can also read the page directly. |
| A page script blocks the counter | The counter retries a few times, then shows its last reading as old | Request limits are shared by everything on the page, so a script that keeps sending requests can use them up and hold off the extension's own. It can also stop the bridge from starting. The numbers go stale; no data is exposed. |
| Another site or extension writes to our storage | Sender ID and URL checks, key allowlist, shape and size checks | Code running as this extension on claude.ai is trusted. Shape checks do not prove the numbers are true. |
| HTML injected through a chat, model, or project name | Text-only rendering, extension-page policy | None known. |
| A page script detects the extension | None: the bridge has to run in the page | Any claude.ai script can tell that Claude Counter is installed, from the `__claudeCounterBridgeV1` global, the wrapped `fetch`, the elements it adds, or its two web-accessible files. Other sites cannot load those files. |
| A page script identifies your install | The bridge script tag is removed once it has run | In Firefox the bridge address contains an ID unique to your install, and claude.ai scripts should be assumed able to read it at any time. They can watch the page load, or have the bridge call their code (for example a getter in `fetch` options) and read the address from an error's stack trace. We found this by reading the code and have not reproduced it. In Chrome the ID is the same for everyone. |
| Someone with access to your browser profile | Chat text is never stored | Usage history, IDs, project names, spending, and API key names are not encrypted by the extension. |
