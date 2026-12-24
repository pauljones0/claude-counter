# Claude Counter

[![Firefox Add-ons](https://img.shields.io/amo/users/claude-counter?label=Firefox%20users)](https://addons.mozilla.org/en-CA/firefox/addon/claude-counter/)
[![Latest release](https://img.shields.io/github/v/release/pauljones0/claude-counter)](https://github.com/pauljones0/claude-counter/releases/latest)
[![Tests](https://github.com/pauljones0/claude-counter/actions/workflows/test.yml/badge.svg)](https://github.com/pauljones0/claude-counter/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**Stop guessing how much Claude you have left.**

A minimal browser extension that adds real-time token counting, cache timing, and full-precision usage bars directly into [claude.ai](https://claude.ai). No extra tabs, no guesswork — everything lives right in the composer.

![Claude Counter screenshot](./screenshot.png)

## Features

v0.6 adds an event inbox (possible free resets/outages, heuristic), de/fr/es/pt/ja localization with language picker, attribution summary, accessibility (aria-valuetext, forced-colors), a perf-budget profiler (`node scripts/profile.mjs`), and a Chrome Web Store listing pack in `store/chrome/` (prep only).

### Token Counter
Approximate token count for your current conversation, with a mini progress bar against Claude's 200k context limit. Know when you're running long *before* Claude starts compacting your context.

### Cache Timer
Live countdown showing how long your conversation stays cached. This matters because **cache reads are free on subscription plans** — if you send a message while cached (within 5 minutes of the last response), your entire conversation history costs zero credits. The timer tells you the optimal window to keep chatting.

### Usage Bars
The popup leads with roughly how many **messages are left** this
session ("4–6 messages left this session"), a warning-only verdict ("May run out before reset";
silence means it lasts), then quiet session
and weekly **% left** bars — fill is that same number, never its
opposite. Details and Settings are title-only rows; freshness is silent unless the numbers are stale.
These are **more accurate than Claude's own /usage page** because
they use the unrounded utilization fractions from Claude's live SSE
stream rather than the rounded percentages.

- One accent colour on both bars; red fill only under 10% left.
  No pace tick, no Low pill, no per-window verdicts — the hero
  and the one verdict say it once; the weekly reset carries its
  time ("Resets Sun in 3d (3:29 AM)")
- Refresh button in the popup and composer row
- Stale data is labelled with its age instead of silently showing old numbers

### Toolbar Badge, Popup, and Settings
The toolbar badge shows the lowest % left (`27`, or `W5` for
weekly), in the same accent, red only under 10% left.
Click it for a popup with both windows, reset countdowns, and settings
(grouped Show / Alerts / Forecast / Advanced, with an Auto/Light/Dark
theme), or press **Alt+Shift+C** to open the popup from the keyboard.
Notifications are opt-in per kind — threshold alerts (80% / 95% by
default, label follows your thresholds), reset alerts, queue reminder,
and the Monday summary each gate on their own toggle, and clicking a
notification opens claude.ai. When a per-model cap (e.g. Opus weekly)
runs out before the session/weekly windows, one quiet line under the
headline says so; otherwise the bars speak for themselves.

### Pace Forecast, History, and Export
- **Pace:** "4–6 messages left this session" is a range from
  your own recorded usage jumps, never from a server; the one
  warning-only verdict ("May run out before reset") compares
  usage with the clock for the hero window.
- **Local history:** usage points are recorded in your browser only
  (throttled, capped at 90 days), shown as a labelled Session/Weekly
  trend sparkline in the popup, and exportable as CSV/JSON. Clear or
  disable it in settings.
- **Share & backup (Details):** copy a plain-text usage summary, copy
  redacted diagnostics for a bug report (version, snapshot age/source,
  which windows/buckets are present, settings toggles — no account id,
  percentages, or content), or export/import one backup file carrying
  settings + history + account profiles. Import is validated and
  size-capped and merges through the same storage contract as live
  writes, so cleared history cannot resurrect from an old backup.
- **Conversation export:** "Export MD" by the token count downloads the
  current branch as Markdown, generated locally (thinking omitted).
- **Free plan:** if your account reports no limits, the popup says so
  instead of showing fake zeros; token counting and export still work.
- Layout-resilient anchors: if claude.ai renames its composer elements,
  the UI falls back to nearby anchors instead of disappearing.

### Buckets, Calibration, Context, Cache, Forecasting, Advisor

- **Extra buckets when present**: per-model weekly caps, credits/overage,
  routine runs, plan, and org are parsed defensively from the usage/SSE
  payloads already received and shown only when present (never as fake
  zeros). No undocumented endpoints are fetched for them. The badge and
  headline follow whichever cap runs out first (e.g. `O5` = Opus, 5% left). Polling backs
  off exponentially after 429/5xx; switching org/account clears cached
  snapshot and history.
- **Token tiers**: measured server `input_tokens` when present, otherwise
  a calibrated range (generic tokenizer counts are scaled per model
  family and labelled ≈), otherwise a rough chars/token fallback.
- **Context composition**: history/tools/files/project stacked bar,
  turns-to-full range, compaction-summary detection, 200k vs 1M tier
  inferred from observed context.
- **Cache economics**: warm vs cold-return cost and the cold penalty in
  API-equivalent dollars (scenario math, not billed on a subscription).
- **Split forecasting**: EWMA session slope with projected finish and
  range; weekly proportional pace, activity-shaped exhaustion after
  ~3 weeks of local history (straight-line before that), required
  points/day, and pause-until advice.
- **Waste and plan fit**: projected unused quota, converted to money
  only with a plan price/currency you enter; downgrade/upgrade hints
  from local history.
- **Messages left v2**: per-model jump distributions, this-chat vs
  fresh-chat estimates. **Credits burn-down**, **drain anomaly**
  (burning ~3x your normal rate), and **advisor tips** whose savings
  are applied sequentially so they do not double-count.
- **Badge modes** (runs-out-first/session/weekly/rotating), custom alert
  thresholds, reset alerts, weekday/hour heatmap, API-equivalent cost
  with a versioned pricing table, and history JSON export/import for
  manual device moves (no cloud sync, by design).

### Limits Array, Pre-Send Forecast, Profiles, Attribution, Digest

- **Modern `limits[]` parsing**: when the usage/SSE payload carries a
  `limits[]` array, every limit it lists is shown (per-model weekly
  included); legacy `five_hour`/`seven_day` fields are the fallback.
  Plans with no 5-hour limit (e.g. Ultra) get weekly as the headline,
  badge, and pace window, with 5h rows hidden.
- **Pre-send forecast**: while you type, the composer shows what this
  message will cost, e.g. "session +3.2% (2.1–4.8%) · weekly +0.4%
  (estimated)", including draft + attachment weighing (image patches
  after model downscale, PDF pages, text bytes), context re-read
  discount when cache is warm, expected reply weight by thinking
  effort, and a user-adjustable peak-hours heuristic. Which limit runs
  out first is called out.
- **Learned limit calibration**: Anthropic does not publish limit
  sizes, so the extension infers weighted-tokens-per-percent from your
  own observed usage jumps, tracks its forecast error ("off by ~1.08x
  median over N messages"), and widens/narrows the range accordingly.
- **Burn split**: burn rate split into new work vs cached context
  re-reads, plus a routine-turn advisor for expensive models.
- **Provenance tags**: every number is labelled official, measured,
  estimated, modelled, or local history, in the popup and tooltips.
- **Multi-account profiles**: switching org/account keeps each
  account's snapshot/history (bounded, local only) and the popup lists
  them side by side; Enterprise/API spend is shown only if a payload
  carries it. Percentages lead with % left by default; Settings can flip the lead to % used.
- **Attribution + period comparison**: local-history burn by
  model/conversation/project/day, 7/30/90-day comparisons, and a
  Monday weekly digest (popup download + optional notification).
- **Streaming guard**: measured `input_tokens` only counts from final
  messages (`stop_reason` non-null), so streaming headers never
  double-count.
- **Companions**: `companion/` has a local MCP server (`get_usage`,
  `get_statusline`) and a statusline command reading a snapshot you
  export from the popup. See [companion/README.md](./companion/README.md).

### Performance, Reliability, Peak & Working Pace

- **Lazy tokenizer + event-driven timers**: no 2MB parse on page load,
  no fixed 1-second tick (visibility-aware scheduling aligned to the
  next second only while a countdown is live), draft forecast on
  debounced input with a hash skip instead of polling.
- **Stale/error contract**: snapshots record when/where they were
  fetched; a failed, empty, or all-zero refresh never overwrites a
  good reading. Bridge fetches time out at 10s; 429/5xx retries back
  off exponentially with jitter. History compacts to material
  changes only (hourly after 7d, daily after 30d, ~200KB cap).
- **Free-plan defensive parsing**: compressed stream limit frames
  and limit-refused error bodies are understood; the stored reading
  is a floor until reset. Absent data stays hidden, never zero.
- **Pacific peak model**: weekday 05:00–11:00 America/Los_Angeles
  (DST-aware via `Intl`) with warn-before-peak and defer advice,
  always labelled heuristic — it is not an Anthropic-published rule.
  Hidden for no-5h/Ultra plans; model/window/multiplier are settings.
- **Working-hours pace**: ahead/behind in working time only
  (weekends and off-hours excluded, configurable) plus the catch-up
  multiplier to finish exactly at cap.
- **Queue-at-reset reminder** (optional): a local notification when
  the binding limit resets. It never auto-sends anything, and is
  best-effort while the browser is alive (no alarms permission).

### Deliberately not included

Webhook delivery, cross-device sync, and multi-provider support are
**not** implemented. Claude Counter is local-only by design — no
external servers, no data leaves the browser — and each of those
features would break that contract. The popup's snapshot export plus
the `companion/` MCP/statusline tools cover integration locally.

## Why This Matters

Claude subscriptions use an internal credit system. Your plan has both a 5-hour session limit and a 7-day weekly limit — and the actual economics are surprising:

- **Max 5x plan** overdelivers significantly: ~6x session limit and 8x+ weekly limits
- **Cache reads are entirely free** on subscriptions (vs. 10% cost on the API)
- A warm-cache message can be **36x cheaper** than equivalent API pricing

Without visibility into these limits, you hit walls unexpectedly. Claude Counter makes both limits visible at a glance and helps you take advantage of the cache window for maximum value.

*For the full analysis of Claude's credit system, see [Suspiciously Precise Floats](https://she-llac.com/claude-limits) by she_llac.*

## Installation

### Firefox Add-ons
Install from [Firefox Add-ons (AMO)](https://addons.mozilla.org/en-CA/firefox/addon/claude-counter/).

### Manual Install

**Chrome / Edge / Chromium**
1. Download the latest `claude-counter-*-chrome.zip` from [GitHub Releases](https://github.com/pauljones0/claude-counter/releases/latest)
2. Go to `chrome://extensions` and enable **Developer mode**
3. Drag and drop the zip onto the page

**Firefox**
1. Download the latest `claude-counter-*-firefox.xpi` from [GitHub Releases](https://github.com/pauljones0/claude-counter/releases/latest)
2. Drag it into any Firefox window and click **Add**

**Userscript (legacy, unsupported)**
The userscript in [`userscript/`](./userscript/claude-counter.user.js)
is a frozen 0.4.x fork kept for reference; it does not receive fixes.
Use the Chrome/Firefox packages above.

## Building from Source

```bash
# Package for both stores
./build.sh

# Or individually
./build.sh chrome    # -> dist/claude-counter-<version>-chrome.zip
./build.sh firefox   # -> dist/claude-counter-<version>-firefox.xpi
# build.sh verifies package contents against manifest references and
# writes dist/SHA256SUMS.txt. Bump versions with:
scripts/bump-version.sh 0.5.0   # syncs manifests, package.json, companion, CHANGELOG
```

## How It Works

The extension intercepts Claude's own API traffic (read-only) to extract the data it displays:

1. **Fetch interception** — Wraps `window.fetch` in the page context to read SSE streams and conversation tree responses without breaking claude.ai
2. **SSE parsing** — Extracts `message_limit` events from completion streams for real-time, full-precision usage data
3. **Token counting** — Walks the conversation tree from leaf to root, tokenizes visible content blocks (text, tool_use, tool_result) using a vendored o200k_base tokenizer, and caches results by content fingerprint. The ~2MB tokenizer is **not** a content script: it loads on demand (conversation present, composer focus, or idle) via dynamic `import()` of its web-accessible extension URL in the isolated world — no eval, no extra permission — with a chars/token estimate until it arrives
4. **DOM injection** — One throttled, scoped MutationObserver (anchor searches ≤1/sec, own-UI mutations ignored) attaches UI via a selector cascade (data-attr → ARIA → class → structural); if no anchor matches, a floating pill in a closed Shadow DOM shows usage and retries anchoring every 30s
5. **Bridge architecture** — A content script <-> page script bridge over `window.postMessage` allows the content script to request data that requires page-origin cookies

## Architecture

State ownership, trust boundary, and failure contract: [ARCHITECTURE.md](./ARCHITECTURE.md).

```
src/
  shared/             # Pure logic, fixed load order, all tested
    core.js           # primitives + load-order asserts
    usage.js          # badge, pace, history, export, i18n
    analytics.js      # buckets, calibration, context, cache, forecasting
    advanced.js       # limits[], pre-send, profiles, attribution, digest
    reliability.js    # snapshot contract, backoff, bridge validation
    storage.js        # schema version + multi-writer merge contract
    events.js         # event inbox, attribution summary, locales
  popup/              # Toolbar popup
  welcome/            # First-install guide page
  background.js       # Single-writer store, badge, notifications
  content/
    early-bridge.js   # document_start bridge injector
    constants.js      # DOM selectors, timing constants
    bridge-client.js  # RPC client (handshake, event rate limits)
    dom-watch.js      # One throttled scoped MutationObserver
    tokenizer-loader.js # Lazy o200k load, estimate fallback
    tokens.js         # Token counting, conversation metrics
    ui.js / ui-floating.js # In-page UI + floating-pill fallback
    main.js           # Orchestrator: ingestion, refresh, draft forecast
  injected/bridge.js  # Page-context fetch wrapper, SSE parser, RPC server
  styles.css
  vendor/o200k_base.js # Vendored tokenizer (MIT, gpt-tokenizer)
```

## Privacy

- **All processing happens locally** — zero external servers, zero tracking
- Reads only the `lastActiveOrg` cookie to query Claude's own `/usage` endpoint
- Makes requests only to `claude.ai` — never to any third-party server
- No data collection whatsoever
- Open source, unminified — inspect every line. See [PRIVACY.md](./PRIVACY.md)

### Permissions

| Permission | Why |
|---|---|
| `storage` | Your settings, last usage snapshot, and local history, for the popup/badge |
| Content script on `https://claude.ai/*` | Draw the counter/bars and read Claude's own usage data |
| `notifications` (optional) | Only requested if you turn on a notification toggle (threshold/reset/queue/Monday summary) in the popup |

### Sponsored line

No sponsor is active. The extension contains a disabled, hardcoded
sponsored slot that would show one clearly labelled line
("Sponsored · Claude Counter") only when a limit is reached, with a
dismiss-forever control in the popup. Nothing would be loaded from a
sponsor and no user data would be shared. If that ever changes, it will
be disclosed here, in the store listing, and in the changelog before
that build ships.

## Credits

- Original extension by [she_llac](https://github.com/she-llac/claude-counter)
- Token counting via [gpt-tokenizer](https://github.com/niieani/gpt-tokenizer) (MIT)
- Inspired by [Claude Usage Tracker](https://github.com/lugia19/Claude-Usage-Extension) by lugia19

## License

MIT
