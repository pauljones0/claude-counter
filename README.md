# Claude Counter

[![Firefox Add-ons](https://img.shields.io/amo/users/claude-counter?label=Firefox%20users)](https://addons.mozilla.org/en-CA/firefox/addon/claude-counter/)
[![Latest release](https://img.shields.io/github/v/release/pauljones0/claude-counter)](https://github.com/pauljones0/claude-counter/releases/latest)
[![Tests](https://github.com/pauljones0/claude-counter/actions/workflows/test.yml/badge.svg)](https://github.com/pauljones0/claude-counter/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**See how much Claude you have left, without leaving the chat.**

Claude Counter is a small browser extension for [claude.ai](https://claude.ai).
The popup leads with roughly how many messages you have left, then quiet
session and weekly bars. If a per-model cap (for example Opus weekly) runs
out first, it gets its own bar too. On claude.ai it adds the same bars under
the message box, plus an approximate token count and a cache timer.

Independent tool, not affiliated with Anthropic.

<img src="./screenshot.png" width="340" alt="Claude Counter popup with demo data: about 5 messages left, session 27% left, weekly 59% left">

*The popup, shown with demo data.*

[Install](#install) · [Privacy](#privacy-local-only) ·
[How the estimate works](#how-the-estimate-works-and-its-limits) ·
[Features](#features) · [Support](#support)

## Install

> **Published versions are older than this page.** This README describes the
> current source. As of 2026-12-24 the latest GitHub release is 0.4.3 and
> Firefox Add-ons has 0.4.2. Those have only the token count, cache timer,
> and usage bars on claude.ai: no popup, badge, alerts, history, or
> settings. For everything described here,
> [build from source](#building-from-source).

**Firefox:** install from
[Firefox Add-ons](https://addons.mozilla.org/en-CA/firefox/addon/claude-counter/).
Needs Firefox 142 or newer.

**Chrome / Edge / Chromium:** install from a store listing when one is
published. Until then, install manually. Needs version 105 or newer. Edge
uses the same Chrome package:

1. Download the latest `claude-counter-*-chrome.zip` from
   [GitHub Releases](https://github.com/pauljones0/claude-counter/releases/latest)
2. Chrome: go to `chrome://extensions`. Edge: go to `edge://extensions`.
   Enable **Developer mode**
3. Unzip it, click **Load unpacked**, and pick the unzipped folder.
   Keep the folder: the browser loads the extension from it. Manual
   installs do not update themselves

**Firefox, testing a release build:** the `.xpi` on GitHub Releases is not
signed by Mozilla, so regular Firefox will not install it permanently. Go
to `about:debugging` → **This Firefox** → **Load Temporary Add-on** and
pick the file. It is removed when Firefox restarts.

## Privacy: local only

- Everything is processed in your browser. There are no Claude Counter
  servers, no tracking, and no data collection.
- The extension talks only to `claude.ai`, using your existing session.
  It reads your usage numbers, and the open chat and your draft so it can
  count their tokens. Chat and draft text is never saved or sent
  elsewhere.
- It reads one claude.ai cookie, `lastActiveOrg`, to ask for the usage of
  the right account.
- Settings, the last usage snapshot, and up to 90 days of usage history
  are stored locally (`storage` permission). History is on by default
  and can include model names, chat and account IDs, and project names.
  Clear it in Details, or turn it off in Settings → Advanced.
- Notifications are an optional permission, requested only if you turn
  on an alert or import a backup that has alerts on.
- The code is open source. Our own code ships unminified; the one minified
  file is the third-party tokenizer
  ([source and checksum](./THIRD_PARTY_NOTICES.md)).

Full policy: [PRIVACY.md](./PRIVACY.md).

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
  not Anthropic's, scaled up and shown as a range such as
  "≈12,000–15,000 tokens". If Claude's response includes its own count,
  that is used instead, without the ≈. Draft sizes are marked with ~.
  Until the tokenizer has loaded, or if it cannot load, counts assume
  about 3.5 characters per token and are rougher.
- **Cache timer** counts down how long the conversation is expected to
  stay cached. Replying while it is warm usually costs less than
  returning after it expires, but the exact accounting is Anthropic's
  and is not published.
- Anthropic does not publish exact limit sizes or a busy-hours rule.
  Anything here that models those (pace warnings, busy-hours, cost
  equivalents) is a local estimate, not a figure from Anthropic.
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
  timer, usage bars, a cost estimate for longer drafts before you send,
  and a download button that saves the current conversation branch as
  Markdown, generated locally.
- **Alerts (all opt-in):** threshold alerts (80% / 95% by default),
  a notification after any limit resets, a one-off reminder at the next
  reset to continue, and an optional Monday summary. Clicking a
  notification opens claude.ai. Nothing is ever sent for you.
- **Details:** usage history trend (local only, capped at 90 days),
  forecasts, breakdowns, and copy/export tools, including redacted
  diagnostics for bug reports and a one-file settings/history backup.
- **Settings:** what to show, popup theme (auto/light/dark), language,
  and alerts up front, with Details and forecast and Advanced collapsed below.
- **Languages:** English, German, French, Spanish, Portuguese, and
  Japanese. Some longer estimate sentences in Details are still English
  only.
- **No ads or sponsored content.**
- **Companions:** `companion/` has a local MCP server and a statusline
  command that read a snapshot you export from the popup. The
  statusline also works live in Claude Code, with no export. See
  [companion/README.md](./companion/README.md).

Deliberately not included: webhook delivery, cross-device sync, and
multi-provider support. Each would break the local-only contract above.

## Support

- **Questions or private reports:** claudecounter@pauljones0.uk
- **Bugs:** [open an issue](https://github.com/pauljones0/claude-counter/issues).
  Popup → Details → Share & backup → **Copy diagnostics** gives you a
  redacted report to paste. Issues are public, so leave out chat text and
  account details.
- **Security problems:** see [SECURITY.md](./SECURITY.md).

| If you see | Try |
|---|---|
| No usage yet | Open claude.ai, sign in, and reload the tab |
| Old numbers | Press refresh in the popup with a claude.ai tab open |
| No bars on claude.ai | Check Settings → **Usage bars on claude.ai**, then reload the tab |
| No messages-left estimate | Keep using Claude for a while; it needs recent local history |
| No limits reported | Your account sent none, so there is nothing to show |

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

Needs Node 20 or newer and Python 3 (`build.sh` uses it to write the
packages).

```bash
npm ci --ignore-scripts # ESLint, only needed for lint
npm test          # node --test
npm run lint      # eslint
./build.sh        # package for both stores into dist/
./build.sh chrome # or: ./build.sh firefox
```

To run it, unzip the Chrome package from `dist/` and load it as in
[Install](#install). In Firefox, load the repo's `manifest.json` as a
temporary add-on.

To send a change, see [CONTRIBUTING.md](./CONTRIBUTING.md). What changed in
each version is in [CHANGELOG.md](./CHANGELOG.md).

## Permissions

| Permission | Why |
|---|---|
| `storage` | Your settings, last usage snapshot, and local history, for the popup/badge |
| Content script on `https://claude.ai/*` | Draw the counter and bars; read usage data, the open chat, and your draft to count tokens; read the `lastActiveOrg` cookie to pick the right account |
| `notifications` (optional) | Limit and reset alerts. Only requested if you turn on an alert, or import a backup that has alerts on |

The userscript in [`userscript/`](./userscript/claude-counter.user.js)
is a frozen legacy fork kept for reference; it does not receive fixes.
Use the Firefox or Chrome packages above.

## Credits

- Original extension by [she_llac](https://github.com/she-llac/claude-counter)
- Token counting via [gpt-tokenizer](https://github.com/niieani/gpt-tokenizer) (MIT)
- Inspired by [Claude Usage Tracker](https://github.com/lugia19/Claude-Usage-Extension) by lugia19

## License

MIT
