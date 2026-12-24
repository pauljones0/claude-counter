# Security

## Reporting

Found a vulnerability? Email **claudecounter@pauljones0.uk** rather than
opening a public issue. Include the extension version, browser, and steps
to reproduce. Leave out chat text, cookies, and account details.

Fixes go into the latest version only, so please check that you are on it.
Ordinary bugs belong in
[GitHub issues](https://github.com/pauljones0/claude-counter/issues).

## Design notes

- No remote code, no `eval`, no remotely fetched configuration. The
  shipped package is this repo's source, unminified.
- The injected page bridge (`src/injected/bridge.js`) only reads
  claude.ai's own responses and answers `postMessage` RPC with two fixed
  claude.ai GET endpoints; it sends conversation content to no server.
- Permissions are minimal: `storage` (settings + last usage snapshot),
  content-script access to `https://claude.ai/*` only, and
  `notifications` as an *optional* permission requested only if you
  turn on usage alerts in the popup.
- Storage writes from the popup or a claude.ai tab go through the
  background page. The background accepts those messages only from
  this extension, and only from an extension page or `https://claude.ai`.
- Page-world usage events cannot be fully authenticated. They are
  schema-checked, size-capped, and rate-limited, and a sudden all-zero
  reading does not replace a good one before the reset time.
- Extension pages (popup, welcome) run under an explicit
  `default-src 'none'` content security policy: packaged scripts only, no
  remote connections. Inline *styles* are allowed (welcome-page mock).
- Page data reaches the DOM only as text, never as HTML. A test bans
  `innerHTML`, `eval`, and similar sinks.
- Sponsored content is disabled. If ever enabled, it is one hardcoded
  plain-text labelled line, with no link field and no tracking; see
  PRIVACY.md.

## Threat model

| Threat | Mitigation | What remains |
| --- | --- | --- |
| A page script forges or floods bridge messages | Same-window and exact-origin checks, schema and size limits, random request IDs, rate limits | Scripts on claude.ai can observe requests and forge plausible replies, so the counter could show wrong numbers. |
| A page script uses the bridge to fetch data | Two fixed claude.ai GET endpoints, validated IDs, rate limits | None beyond what a claude.ai script can already fetch itself. |
| Chat data is exposed by the bridge | Messages target claude.ai's own origin only | Anything already running in the claude.ai page, including other extensions there, can see them. It can also read the page directly. |
| Another site or extension writes to our storage | Sender ID and URL checks, key allowlist, type and size checks | None known. |
| HTML injected through a chat, model, or project name | Text-only rendering, extension-page policy | None known. |
| Someone with access to your browser profile | Chat text is never stored | Usage history, IDs, and project names are not encrypted by the extension. |
