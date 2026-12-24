# Security

## Reporting

Found a vulnerability? Please open a GitHub issue, or if it is sensitive,
email claudecounter@pauljones0.uk instead of posting details publicly.
You should get a reply within a few days.

## Design notes

- No remote code, no `eval`, no remotely fetched configuration. The
  shipped package is this repo's source, unminified.
- The injected page bridge (`src/injected/bridge.js`) only reads
  claude.ai's own responses and answers `postMessage` RPC from the
  content script; it does not send conversation content anywhere.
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
- Sponsored content, if ever enabled, is hardcoded labelled text with
  no tracking; see PRIVACY.md.
