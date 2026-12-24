# Changelog

All notable changes to Claude Counter are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
