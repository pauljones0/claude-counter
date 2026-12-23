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
- Sponsored content, if ever enabled, is hardcoded labelled text with
  no tracking; see PRIVACY.md.
