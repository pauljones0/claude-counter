# Claude Counter

[![Firefox Add-ons](https://img.shields.io/amo/users/claude-counter?label=Firefox%20users)](https://addons.mozilla.org/en-CA/firefox/addon/claude-counter/)
[![Latest release](https://img.shields.io/github/v/release/pauljones0/claude-counter)](https://github.com/pauljones0/claude-counter/releases/latest)
[![Tests](https://github.com/pauljones0/claude-counter/actions/workflows/test.yml/badge.svg)](https://github.com/pauljones0/claude-counter/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**See how much Claude you have left, without leaving the chat.**

Claude Counter is a small browser extension for [claude.ai](https://claude.ai).
The popup leads with roughly how many messages you have left, then quiet
session and weekly bars. If a per-model cap (for example Opus weekly) runs
out first, it gets its own bar too. In the composer it adds an approximate
token count and a cache timer.

## Install

**Firefox:** install from
[Firefox Add-ons](https://addons.mozilla.org/en-CA/firefox/addon/claude-counter/).

**Chrome / Edge / Chromium:** install from a store listing when one is
published. Until then, install manually. Edge uses the same Chrome
package:

1. Download the latest `claude-counter-*-chrome.zip` from
   [GitHub Releases](https://github.com/pauljones0/claude-counter/releases/latest)
2. Chrome: go to `chrome://extensions`. Edge: go to `edge://extensions`.
   Enable **Developer mode**
3. Drag and drop the zip onto the page

Firefox manual install works the same way with the
`claude-counter-*-firefox.xpi` file from Releases: drag it into any
Firefox window and click **Add**.

![Claude Counter usage row under the claude.ai composer (layout mock with demo numbers)](./screenshot.png)

## Privacy: local only

- Everything is processed in your browser. There are no Claude Counter
  servers, no tracking, and no data collection.
- The extension talks only to `claude.ai`, using your existing session,
  to read the usage numbers Claude already sends your browser.
- Settings, the last usage snapshot, and optional usage history are
  stored locally (`storage` permission). History can be cleared or
  turned off in Settings, and exported as CSV/JSON.
- Notifications are an optional permission, requested only if you turn
  on an alert toggle.
- The code is open source and unminified. See [PRIVACY.md](./PRIVACY.md).

## How the estimate works, and its limits

- **Usage bars** show the session (5h) and weekly (7d) percentages
  claude.ai reports for your account, as % left by default. When the
  payload includes per-model caps, the one that runs out first is shown
  as its own bar. If your account reports no limits (for example a free
  plan), the popup says so instead of showing zeros.
- **Messages left** is an estimate, not a promise. It is worked out
  from how much your usage jumped after your recent messages, so it
  assumes messages about your usual length. Longer chats, attachments,
  a different model, or heavier thinking can use more; short replies
  can use less. With little local history, the estimate is wider or
  absent rather than guessed.
- **Token count** is approximate. It uses a general-purpose tokenizer,
  not Anthropic's, and is labelled with ≈ where it is scaled.
- **Cache timer** counts down how long the conversation is expected to
  stay cached. Replying while it is warm usually costs less than
  returning after it expires, but the exact accounting is Anthropic's
  and is not published.
- Anthropic does not publish exact limit sizes or a busy-hours rule.
  Anything here that models those (pace warnings, busy-hours, cost
  equivalents) is a local heuristic and is labelled as an estimate.
- Numbers can be stale if claude.ai has not been opened recently; the
  popup labels stale data with its age instead of presenting it as fresh.

## Features

- **Popup:** messages-left estimate, one pace warning when you may run
  out before reset, session/weekly % left bars with reset times, and a
  binding per-model bar when one runs out first. Press **Alt+Shift+C**
  to open it. Details and Settings stay collapsed until you open them.
- **Toolbar badge:** the lowest % left (for example `27`, or `W5` when
  the weekly limit is the tight one; a model cap shows its initial).
- **In claude.ai:** approximate token count with a context bar, cache
  timer, usage bars, a pre-send cost estimate while you type, and an
  "Export MD" button that downloads the current conversation branch as
  Markdown, generated locally.
- **Alerts (all opt-in):** threshold alerts (80% / 95% by default),
  a notification after any limit resets, a one-off reminder at the next
  reset to continue, and an optional Monday summary. Clicking a
  notification opens claude.ai. Nothing is ever sent for you.
- **Details:** usage history trend (local only, capped at 90 days),
  forecasts, breakdowns, and copy/export tools, including redacted
  diagnostics for bug reports and a one-file settings/history backup.
- **Settings:** about eight common controls up front (what to show,
  alerts, and the sponsored-line toggle), with Forecast and Advanced
  collapsed below. Theme (auto/light/dark) and language
  (en/de/fr/es/pt/ja) are in Advanced.
- **Sponsored line:** no sponsor is active. The code contains a
  disabled, hardcoded slot that would show one clearly labelled line
  only when a limit is reached, with a toggle in Settings (Show) and a
  dismiss control in the popup. Nothing would be loaded from a sponsor
  and no user data would be shared. If that ever changes, it will be
  disclosed here, in the store listing, and in the changelog before
  that build ships.
- **Companions:** `companion/` has a local MCP server and a statusline
  command that read a snapshot you export from the popup. The
  statusline also works live in Claude Code, with no export. See
  [companion/README.md](./companion/README.md).

Deliberately not included: webhook delivery, cross-device sync, and
multi-provider support. Each would break the local-only contract above.

## How it works

The extension reads Claude's own API traffic in your browser (read-only):

1. **Fetch interception** wraps `window.fetch` in the page context to
   read usage data from Claude's responses without breaking claude.ai.
2. **Usage parsing** extracts session/weekly percentages and any
   per-model limits the payload carries; absent data stays hidden,
   never shown as zero.
3. **Token counting** walks the conversation tree and tokenizes visible
   content with a vendored o200k_base tokenizer, loaded lazily so it
   does not slow page load.
4. **DOM injection** attaches the counter UI near the composer, with a
   floating fallback if claude.ai changes its layout.

State ownership, trust boundary, and failure contract:
[ARCHITECTURE.md](./ARCHITECTURE.md).

## Building from source

```bash
npm test          # node --test
npm run lint      # eslint
./build.sh        # package for both stores into dist/
./build.sh chrome # or: ./build.sh firefox
```

## Permissions

| Permission | Why |
|---|---|
| `storage` | Your settings, last usage snapshot, and local history, for the popup/badge |
| Content script on `https://claude.ai/*` | Draw the counter/bars and read Claude's own usage data |
| `notifications` (optional) | Only requested if you turn on a notification toggle in the popup |

The userscript in [`userscript/`](./userscript/claude-counter.user.js)
is a frozen legacy fork kept for reference; it does not receive fixes.
Use the Firefox or Chrome packages above.

## Credits

- Original extension by [she_llac](https://github.com/she-llac/claude-counter)
- Token counting via [gpt-tokenizer](https://github.com/niieani/gpt-tokenizer) (MIT)
- Inspired by [Claude Usage Tracker](https://github.com/lugia19/Claude-Usage-Extension) by lugia19

## License

MIT
