# Changelog

All notable changes to Claude Counter are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed (forecast accuracy)
- Messages left divides by your mean message cost, not the median (which
  overstated the count), and shows a two-sided range. Cheap messages are
  no longer merged into one, and there is no estimate on thin data.
- Session and weekly forecasts show their likely range. The weekly range
  was far too narrow; it is now sized against simulated weeks.
- Weekly "pause until" follows the same activity shape as the forecast.
- Credit burn counts short busy intervals and needs a day of readings.
- Draft forecast: effort counted once, limit size learned per model, and
  past accuracy shown per window, including consistent bias.
- Drain alert compares with your active hours and survives a reset.
- Cache and API-equivalent costs shown as ranges; advisor savings are
  labelled as rules of thumb; yearly waste waits until mid-week.
- `npm test` runs `scripts/calibrate.mjs` (also `npm run calibrate`).

### Fixed (build and release)
- Package checksums no longer depend on the builder's umask or on whether
  `zip` is installed; single-target builds no longer checksum old archives.
- `bump-version.sh` also syncs `package-lock.json` (was stuck at 0.5.0).
- `npm test` works on Node 20, the declared minimum; CI covers 20, 22, 24.

### Documentation
- README: support section and quick fixes, popup image in place of the
  claude.ai mock, and fuller disclosure of what is read and stored.
- README: corrected install steps. The Firefox `.xpi` on GitHub is
  unsigned, so it only loads as a temporary add-on.
- Store listings: support email, what is read on your device, and which
  text is still English only. Security reports now go to email first.
- `scripts/screenshots.mjs` no longer draws a fake claude.ai page or
  overwrites store images. The shot list covers the real captures.

### Added (power-user gaps)
- Claude Code statusline: `companion/statusline.mjs -` reads the live
  limits and context Claude Code pipes in, with reset countdowns.
- Quiet in-page size preview for drafts of about 200 tokens or more;
  the full warning still appears only when a draft may not fit.
- "cache expired" replaces the finished countdown when a cold re-read
  would cost noticeably more.
- History CSV/JSON include model, context size, cache state, and
  effort; JSON re-imports them. Account, chat, and project identifiers
  are left out.

### Fixed (power-user gaps)
- A model cap that runs out first now has its own bar, reset time and
  accent colour on claude.ai, and counts in the "may not fit" warning.
- The draft forecast follows the cache timer, clears when you send, and
  uses real token counts once the tokenizer is loaded.
- Reset countdowns on claude.ai keep moving between usage updates.
- An estimate alone no longer switches the context bar to a 1M window;
  the tooltip and bar now show the same percentage.
- Session-length model caps are no longer shown and paced as weekly.
- One message early in a window no longer reads "Burning too fast".
- Model-cap alerts say "Opus", not "seven_day_opus".
- In-page model caps and credits follow the "% used" setting.
- The popup no longer advises sending before a cache expiry that has
  passed, and in-page dollar figures say they are at API prices.
- "Export numbers (JSON)" leaves out account and chat IDs, project and
  organization names, and settings.
- Companions no longer show an old percentage for a window that has
  reset since the export, or crash on malformed buckets.
- "Export numbers (JSON)" moved to Share & backup, so it no longer
  disappears when the breakdown is empty or turned off.
- When a model cap runs out first, the in-page pace verdict uses that
  cap's own pace instead of the weekly window's.

### Distribution
- Store summary now leads with usage limits, in all six languages.
- Chrome and Edge packages carry the Portuguese summary as pt_BR and
  pt_PT, the names Chrome supports, and declare Chrome 105 as the
  minimum version. All manifests link to the project page.
- `build.sh edge` builds the shared Chrome/Edge package. Checksums cover
  only packages built in that run, never leftovers in `dist/`.
- Added Edge and Firefox listing packs. Firefox copy no longer uses
  headings, which its store does not support.
- The legacy userscript pins its tokenizer download to a SHA-256 hash.

### Security and privacy
- Popup and welcome pages now ship an explicit, strict content security
  policy. Bridge messages need an exact origin, and malformed bridge
  replies are rejected.
- Background storage writes check more value types, and only an
  extension page can undo a sponsored-line dismissal.
- The disabled sponsored slot is plain text only; its link option is
  removed. It remains disabled.
- Rewrote the privacy policy in plain English and added a threat model.
- Account and organization names are no longer saved, and are removed from
  existing data. Accounts are listed by ID code instead.
- Turning off "Keep each account separate" now deletes the saved account
  records. With history off, chat IDs are no longer saved with cost
  estimates or chat context.
- History older than 90 days is removed even when nothing new is recorded.
- Storage writes check nested values, refuse null where it would wipe
  settings, and refuse senders with no address. An account switch can no
  longer undo a sponsored-line dismissal.
- Reset times in limit-refused events are read only from the error itself.
- The disabled sponsored line also requires a reset that is still ahead.
- Extension pages no longer allow inline styles, and the popup and welcome
  page link to the privacy policy.

### Changed (quality swarm)
- Popup, settings, welcome, in-page labels, and notifications now
  have German/French/Spanish/Portuguese/Japanese strings, not just
  a handful of keys.
- In-page bars use the same colour rule as the popup, show reset
  times without hovering, and mention a model cap that runs out
  first. Keyboard users can refresh the in-page row and open
  tooltips with focus.
- Sponsored toggle stays hidden while no sponsor is configured.
  Sponsored content remains disabled.
- Store listing copy no longer claims the bars are more accurate
  than Claude's usage page, or that cache reads are free.
- Background storage messages are accepted only from this extension
  and from an extension page or claude.ai.
- CI runs the page-payload profile. A calibration check measures
  messages-left coverage and forecast error on synthetic traces.

### Changed (round 3: trustworthy bars, one action)
- Bar fills land instantly (width transition removed in the popup
  and on claude.ai), so a bar can never be caught mid-flight
  disagreeing with its label. One severity rule: the tightest
  (lowest % left) bar is accent, any bar under 10% left is red,
  the rest are charcoal; hero text is neutral.
- When a per-model cap binds, the hero sub-line says so plainly
  ("Opus weekly is the tighter limit. Switch model to keep
  going.") instead of suggesting waiting for that reset.
- One contextual "Notify me at reset" button under the hero when
  usage is low or a model cap binds; it enables the existing
  reset-reminder setting (requesting the notifications permission)
  and reads "Reset alert on" while armed.
- A tiny "Updated Xm ago" freshness line under the bars whenever
  a snapshot exists (bold with a refresh hint when stale).

### Changed (round 2: binding bar, settings, README)
- A per-model cap that runs out first now gets its own quiet bar +
  reset in the popup default view (replacing the text callout, and
  not repeated in Details). When it binds, or usage is low, the hero
  sub-line gives the action and basis: switch model or wait for the
  reset; estimate from your recent messages.
- Settings: about eight common controls visible under Show/Alerts
  (sponsored toggle moved into Show with a plain label; still no
  sponsor active and the slot stays disabled in code), Forecast and
  Advanced as nested collapsed rows. One-line explanations for
  cache/pace/busy-hours/thinking; the two reset notifications are
  worded distinctly (after any limit resets vs remind at the next
  reset to continue); threshold input disabled while alerts are off;
  numeric inputs visibly labelled (start/end hour, extra cost ×) and
  plan currency is a USD/CAD/EUR/GBP select.
- README rewritten top-first: install (Firefox, Chrome coming/manual),
  screenshot, local-only privacy, how the estimate works and its
  limits, then features. Unproven economics/accuracy claims removed
  or qualified as estimates.

### Added (onboarding, alerts, continuity)
- Reset alerts now work without threshold alerts (each notification
  kind gates on its own toggle); the Monday summary notification is
  opt-in (default off, explicit on preserved); clicking a
  notification opens claude.ai; the alerts toggle label follows your
  configured thresholds.
- Settings grouped under Show / Alerts / Forecast / Advanced subheads
  (same controls, default view unchanged), plus an Auto/Light/Dark
  popup theme and an Alt+Shift+C keyboard shortcut
  (`_execute_action`, Chrome + Firefox).
- Details gains Share & backup: copy summary, copy redacted
  diagnostics (no account id/content) with a Report-a-bug link, and
  one-file backup export/import (settings + history + profiles,
  validated, 2MB cap, merged through the storage contract so the
  clear-history tombstone and sticky sponsored dismissal hold).
- History sparkline legend (Session / Weekly); one quiet
  binding-constraint line under the headline only when a per-model
  bucket runs out before the session/weekly windows.
- Welcome steps are a storage-aware checklist (pin where observable,
  open claude.ai, alerts opt-in) that ticks finished steps.

### Changed (systems hardening)
- Early `document_start` bridge injection with ping handshake,
  double-injection guard, and retryable failure; unused `hash` RPC
  kind removed; conversation RPC payload sent once, not twice.
- Byte budgets at the page trust boundary (SSE/usage/conversation),
  strict per-event bridge schema validation, snapshot-integrity
  merge wired into production (implausible zero never overwrites a
  good reading), bounded persisted strings, capped/yielding
  tokenization.
- Storage schema version + pure merge contract in
  `src/shared/storage.js`: clear-history tombstone (stale tabs can
  no longer resurrect cleared history), org-switch replace writes,
  quota trim-and-retry instead of silent loss, leader-elected popup
  refresh. `core.js` owns shared primitives; wrong module load
  order now throws instead of silently degrading.
- Integration tests for bridge SSE/RPC/forgery and storage races;
  CI lint hard-fails via `npm ci`. Userscript marked legacy.
  See ARCHITECTURE.md.
- Background is now the single storage writer (runtime-message RPC,
  serialized merge chain; Web Locks cannot span origins). Bridge
  events are token-bucket rate-limited, identical readings skip
  persistence, bridge client fails closed without its validator,
  dead bridges re-inject, cookie org IDs are validated, future
  timestamps are clamped/dropped, clear erases context/draft too,
  tokenization has a global char budget and single-flight compute,
  archives are reproducible and verification covers locales,
  welcome, and popup subresources.

### Changed (editorial sentence hero)
- Blind A/B of four concepts (dark ring, editorial sentence,
  Swiss % used, soft cards) picked editorial/cards; shipped the
  editorial sentence: "About 5 messages left this session."
  (narrow ranges collapse to midpoint, wide stay a range),
  identical session/weekly rows with reset above each bar,
  charcoal weekly fill, eyebrow header. Welcome mock synced.

### Changed (messages-left hero)
- Popup default view is now a messages-left hero ("4–6 messages
  left this session, at your usual length"), a warning-only
  verdict ("May run out before reset"; silence means it lasts),
  then two quiet % left bars with resets under each.
  The even-pace tick, Low pill, per-window verdicts and the
  duplicate session reset are gone (popup, welcome mock and the
  in-page composer row); freshness is silent unless stale.
  A weekly limit already reached caps the hero at 0 messages.

### Changed (UX round 6)
- Compromise on the round 5 subtraction: the popup default view
  stays bars/resets/messages only, but the verdict is integrated
  in the reset line ("On pace · Resets in 1h 04m (2:33 AM)" /
  "Burning too fast · …"), the even-pace tick is labelled small
  under the first bar only, a Low pill appears under 30% left
  (red fill still only under 10%), the weekly reset carries its
  time ("Resets Sun in 3d (3:29 AM)"), and messages read "About
  4–6 messages left in this session".
- Details/Settings rows carry a tiny preview ("history ·
  forecasts" / "bars · badge · alerts"); bar tracks and disclosure
  chevrons have stronger contrast in both themes; the popup has
  real bottom padding.
- Welcome is shorter: steps summary and the Open claude.ai button
  near the top, a toolbar-badge visual on the pin step, and the
  popup mock labelled Example with the exact new popup words.

### Changed (UX round 5)
- Subtracted the popup default view to only: title + refresh,
  Session % left bar (fill = % left, tick unlabelled),
  "Resets in 1h 04m (2:33 AM)", "About 4–6 messages left",
  Weekly % left bar, "Resets Sun in 3d", small "Updated just now"
  footer, Details, Settings. Recommendation, on-track verdicts,
  "Runs out first" and the even-pace label are gone (they restated
  the bars); the drain alert moved behind Details.
- One accent colour on both bars and the badge; red only under
  10% left. No green/amber status colours in the popup.
- Resets read relative-first: clock time within a day, weekday
  beyond it. Window labels are plain "Session" / "Weekly";
  Details/Settings rows are title only.
- Welcome is a single column: headline, one sentence, the popup
  mock large and alone (same words/numbers), pin/open/read steps,
  privacy line, Open button. Toolbar/composer mocks, the false
  tagline and duplicated pin/privacy lines are gone.

### Changed (UX round 4)
- Fixed the inverted bar: fill is now % left, matching the headline
  number exactly (round 3 filled % used under a % left headline, so
  the bar said the opposite of the number). The even-pace tick uses
  the same direction — fill past the tick means on track — and its
  label rides under the tick; the legend row is gone.
- One whole-percent number per window; the redundant % used is gone.
  "Binding" is now plain "Runs out first"; "Ahead / On pace / At
  risk" is now quantified "On track · 16m to spare" / "Burning too
  fast · runs out in ~40m".
- A recommendation line leads the popup ("Keep going — you're on
  track, and session resets in 1h 04m" / "Slow down or wait — …").
  Messages left is a range ("About 4–6 messages"), not a point.
- One status colour system (green/amber/red) drives bar fill,
  verdict, badge and stale warning alike; freshness is demoted from
  the header to a quiet footer line.
- Welcome mock is larger and shows the exact popup numbers/status;
  pinning is written as an instruction, not a fake button. Jargon
  cut across popup, settings and welcome ("5 hours", "Breakdown",
  "Whichever runs out first", …).

### Changed (UX round 3)
- % left leads everywhere (popup, composer row, toolbar badge, floating
  pill); % used is secondary. Settings can flip the lead back to used.
- Plain pace verdict with shape — ● Ahead, ◆ On pace, ▲ At risk —
  precise gap in the tooltip. Bar colour encodes severity (green ok,
  amber watch, red risk), in the popup, composer and badge alike.
- Resets show absolute + precise relative ("Resets 4:32 PM · in 1h 04m");
  the binding limit is named on its window (or in a note when a
  per-model bucket binds). Tick legend is a dismissible one-time hint.
- Details/Settings compress to one line each with a circled-chevron
  affordance; secondary text is larger and higher-contrast; visible
  refresh buttons in the popup (storage-flag request to an open
  claude.ai tab, no new permission) and composer row.
- Dark icon fix: brighter tile (#d97757, 5.4:1 on dark toolbars) with a
  defined edge and 50% tracks; in-page dark detection falls back to
  class/OS preference when `data-mode` is absent.
- Welcome cut by a third (275 → ~170 words, no repetition): pin-first
  CTA, toolbar badge shown, mock labels match the popup/composer
  exactly, plain composer row.

### Changed (UX clarity pass)
- Percentages always name their direction ("73.4% used" / "left"), in
  the popup and the in-page row. "~N messages left" now sits inside the
  session block, full-strength, attributed to the session. Pace ticks
  are thicker with a one-line legend. The popup header shows freshness
  ("Updated just now") instead of the version (moved to Details).
- Secondary text clears WCAG AA (>=4.5:1) in both themes; the dark
  bar track is visibly distinct from the background. Details/Settings
  rows preview their contents, with stronger chevrons and focus rings.
- Icon simplified to two bold usage bars (no text) so it stays legible
  at 16px. Welcome page gains a CSS product preview (popup + composer),
  pin-it/open-claude.ai steps, and a clearer copy hierarchy.

### Changed (design pass)
- One warm clay accent everywhere (popup, in-page bars, welcome),
  replacing blue/purple/green noise. Popup: tabular percent hierarchy,
  hairline pill bars, quiet chevron disclosure rows, neutral checkboxes.
  Welcome rewritten to three ideas with real whitespace. In-page bars
  are thinner, outline-free, with a softer tooltip and floating pill.
  Dark mode matched. No feature or default-view content changed.

### Changed (less-is-more GUI)
- Popup default view is now only session/weekly bars, reset, pace and
  messages left. Everything else (forecasts, buckets, provenance,
  history, attribution, context, heatmap, events) is behind a collapsed
  **Details** disclosure; all settings behind collapsed **Settings**.
  Welcome block, "(official)"/"(modelled)" footnotes and the
  always-on freshness line removed from the default view (stale /
  limit-refused still show). No feature removed.
- In-page row: pace only (working-hours/peak heuristics move to popup
  Details), per-model buckets only at >=80%, pre-send forecast only
  when the draft won't fit, export button shortened to "↓ MD".

### Fixed (round 2 audit)
- Token counter was dead: `computeConversationMetrics` threw a TDZ
  ReferenceError on every call. Fixed, with a smoke test and
  `no-use-before-define` lint so it can't recur silently.
- Hostile/malformed payloads can no longer hang or crash the popup:
  reset times and window lengths are clamped at parse time (a year-9999
  reset or `window_hours: 1e9` previously looped for billions of
  steps), invalid history timestamps are dropped, NaN buckets can't
  become the binding window, model buckets (`five_hour_opus`) are no
  longer misread as the session window, bucket scale is explicit
  (SSE fraction vs endpoint %), limits/buckets arrays are capped.
- Endpoint payloads replace wholesale (removed buckets/plan changes
  take effect; only partial SSE frames merge-fallback). Slow usage
  fetches can't overwrite newer SSE data or mislabel another org.
  Clear-history also clears profile histories + forecast log and open
  tabs no longer resurrect it. Alerts skip org switches; queue
  reminder expires instead of firing weeks later and clears on
  disable; badge writes serialize; root manifest background order
  fixed (+ guard test). Companion statusline strips ANSI/control
  chars and shows export age. Popup re-renders every 30s; stale
  draft/context rows hide.
- Multi-tab: storage writes re-read + merge inside a Web Lock and tabs
  adopt each other's newer snapshot/history/profiles/context, so tabs
  no longer last-writer-wins clobber each other. History merge keys by
  full point identity (same-ms points from different accounts kept).
- Bridge trust boundary: 128-bit random request IDs, exact-origin
  postMessage (no `*`), pending-request cap, listener isolation, and
  page-side replay dedupe + per-kind rate limiting so page scripts
  can't forge responses or hammer the usage endpoint.
- Event inbox suppresses stale transitions (snapshot older than
  30 min or readings >6h apart); badge greys out when stale.

### Performance (round 2)
- Cached Intl formatters: percent 22.1→0.7us/call, money 26.4→0.8,
  Pacific peak check 76.1→6.4 (measured, 20k calls).

### Added (round 2)
- Daily weekly budget (%/day to finish at cap), measured per-reply
  cost with replies-left range and expensive-chat detector (>1.8x
  median elsewhere), in the popup. Seeded fuzz/property tests over
  parsers/settings/history/events/bridge validation plus audit
  regressions (78 tests).

### Fixed
- Previous account's usage/history no longer restored as the current
  account's after an org switch; partial SSE payloads no longer erase
  the other window/buckets/credits; window-rollover refresh is no
  longer swallowed by the poll gate and click-to-refresh forces;
  conversation payload races can't land on the wrong conversation;
  compaction now actually restarts the token count from the summary;
  measured planning tokens include the tail after the measured reply;
  Export MD button no longer vanishes without a live cache timer;
  draft attachments aren't double-counted; nested tool-result images
  aren't tokenized as base64 text; bridge checks HTTP status, origin,
  Request-object methods, multi-line/final SSE events.

### Performance
- Per-message token cache wired in (was dead code): unchanged messages
  hash-check instead of re-tokenizing (~10x on repeat payloads).
- History: memoized normalization, trusted append fast path with exact
  byte tracking (~87x chained append at 2000 points), compact byte cap
  without repeated whole-array stringify.
- Profiles (full history embedded) persist only when history changes
  or every 5 minutes, not on every usage update; pace rendering is
  minute-cached in the tick loop.

### Added
- Tag-triggered release workflow: pushing `vX.Y.Z` verifies the tag
  against all manifests/`package.json`/CHANGELOG, runs tests + lint,
  builds Chrome `.zip` + Firefox `.xpi`, and publishes a GitHub Release
  with both packages and `SHA256SUMS.txt`. No store publishing, no
  secrets beyond the built-in `GITHUB_TOKEN`.

## [0.6.0] - 2026-12-24

### Added
- Event inbox in popup: possible free-reset grants (large drop before reset), resets, limit-hit, reset-time extensions, new per-model buckets, 429/outage distinguished from your limit. All heuristic, labelled as such; previous snapshot kept for comparison.
- Localization: de/fr/es/pt/ja popup strings + `_locales` manifest/store descriptions (`__MSG_`), language picker (auto = browser), Intl percent formatting, TRANSLATING.md glossary. Test enforces key parity.
- Attribution summary: top contributors with share/concentration, labelled inferred.
- Accessibility: progressbar `aria-valuetext`, forced-colors and prefers-contrast support, heatmap text summary, document lang follows locale.
- Performance budget: `scripts/profile.mjs` (page payload + helper timing, fails over budget); smoke fixtures in `test/fixtures/`.
- Chrome Web Store prep: `store/chrome/LISTING.md` (single purpose, permission justifications, privacy checklist) + 5 screenshots 1280x800 and promo tiles 440x280/1400x560 in `store/chrome/assets/` (demo data). Not submitted.

## [0.5.0] - 2026-12-23

### Added
- Pacific peak-hours model: weekday 05:00–11:00 America/Los_Angeles
  (via `Intl`, DST-aware) with warn-before-peak and defer advice,
  labelled heuristic everywhere; hidden for no-5h/Ultra plans.
  Settings override: peak model (Pacific/local/off), window hours,
  multiplier.
- Working-hours pace: time ahead/behind measured in working time
  only (weekends and off-hours excluded, configurable), with a
  catch-up multiplier for finishing exactly at cap.
- Queue-at-reset reminder: optional local notification when the
  binding limit resets. It never auto-sends a message.
- Floating fallback pill in a closed Shadow DOM when no composer or
  header anchor matches the selector cascade; retries anchoring
  every 30 seconds.
- Release automation: `scripts/bump-version.sh`, SHA256SUMS from
  `build.sh`, package-content verification against manifest
  references, CI version-consistency and security-guard tests,
  ESLint flat config (sole devDependency, `--ignore-scripts`).
- DOM-shim integration tests for the popup (limits shape, free/null,
  malformed payloads) plus a popup id inventory test.

### Changed
- The ~2MB o200k_base tokenizer is no longer a content script. It is
  a web-accessible resource loaded on demand (conversation present,
  composer focus, or idle) via dynamic `import()` in the isolated
  world — no eval, no new permission. Until it loads (or if import
  is blocked), counts use a chars/token estimate.
- Event-driven timers: the fixed 1-second tick is replaced by
  visibility-aware scheduling aligned to the next second only while
  a per-second countdown is live (next minute otherwise, paused
  while hidden). Draft forecast is input-driven, debounced 300ms
  with a hash skip, instead of an 800ms poll.
- One throttled, scoped MutationObserver for all DOM watching
  (anchor searches at most once per second, own-UI mutations
  ignored, scoped to the main/composer container when found).
- History compaction: only material changes are stored, points older
  than 7 days downsample to hourly and older than 30 days to daily,
  with a ~200KB byte cap pruning oldest first.
- Selector cascade widened: semantic/data-attr → ARIA → class →
  structural, then the floating pill.
- `ui.js` split: floating pill lives in `ui-floating.js`, DOM
  watching in `dom-watch.js`, tokenizer loading in
  `tokenizer-loader.js`. `advanced.js` was not split further: its
  sections share helpers and load-order risk outweighed the gain.

### Fixed
- Stale/error contract: snapshots carry `fetchedAt`/`source`/`orgId`;
  a failed, empty, or implausible all-zero refresh never overwrites
  a good reading (genuine post-reset zeros still accepted). Bridge
  fetches time out after 10s via `AbortController`; 429/5xx retries
  use jittered exponential backoff honouring `Retry-After`.
- Free-plan defensive parsing: compressed stream limit frames,
  limit-refused error bodies (state shown with reset time, last good
  reading kept), and a stored-reading floor until reset for
  free/no-5h plans. Absent data stays hidden, never zero.
- postMessage boundary validation (marker, type/kind allowlists,
  payload shape, id patterns, origin check) with JSDoc typedefs on
  both bridge sides.
- Popup no longer crashes on malformed bucket entries in a stored
  snapshot.

### Not included (deliberate)
- Webhook, cross-device sync, and multi-provider support are not
  implemented: Claude Counter is local-only by design (no external
  servers, no data leaves the browser), and each of those would
  break that contract. The local snapshot export + companions cover
  the integration use case without a network path.

## [0.4.3] - 2026-12-23

### Added
- Modern `limits[]` array parsing (every listed limit shown,
  per-model weekly included), no-5h plan handling with weekly as
  headline.
- Pre-send forecast in the composer with attachment weighing,
  learned limit-size calibration, and forecast-error tracking.
- Multi-account profiles, attribution, period comparison, weekly
  digest, provenance tags, streaming double-count guard.
- Local MCP/statusline companions reading an exported snapshot.
- Buckets, token calibration tiers, context composition, cache
  economics, forecasting, waste math, advisor, usage heatmap.
- Pace forecast, local history with CSV/JSON export/import,
  conversation Markdown export, welcome guide.
- Toolbar badge, popup settings, stale state, sponsored slot
  (disabled, hardcoded), tests and CI.
