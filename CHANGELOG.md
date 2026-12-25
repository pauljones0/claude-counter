# Changelog

All notable changes to Claude Counter are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/).

Published so far: 0.4.2 on Firefox Add-ons and 0.4.3 on GitHub. The 0.5.0
and 0.6.0 sections are development milestones that were never released. The
entries under 0.4.3 were also written after the 0.4.3 package was tagged
(2026-03-28), so that package does not contain them.

## [Unreleased]

### Added
- The popup opens with about how many messages you have left, then session
  and weekly % left bars with reset times.
- A model cap that runs out first gets its own bar and reset time, in the
  popup and on claude.ai.
- "Notify me at reset" button when usage is low, an optional Monday
  summary, and reset alerts that work without threshold alerts. Clicking a
  notification opens claude.ai.
- Popup theme (auto, light, dark), a popup refresh button, and the
  Alt+Shift+C shortcut.
- Size preview for longer drafts on claude.ai, and a "cache expired" note
  when coming back would cost noticeably more.
- Copy summary, copy redacted diagnostics, and one-file backup and restore.
- Daily weekly-limit budget and measured cost per reply in Details.

- The usage row on claude.ai collapses to the tightest limit with one
  click, and stays that way.

### Changed (claude.ai page)
- Under 10% left, the label and the bar's outline turn red along with the
  fill, and a used-up limit says "Limit reached". The red is now clearly
  different from the accent colour.
- Quieter: short equal bars, one note at a time, cache time in whole
  minutes, icon buttons, and a model cap bar only from 50% used.
- Only the refresh button refreshes; clicking elsewhere on the row does
  nothing. Tooltips wait a moment and open below the row when they fit.
- The row is never placed outside the message box. Hiding the fallback
  pill lasts for the tab, reloads included.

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
- A failed build no longer leaves a truncated package or old checksums, and
  a failed `bump-version.sh` changes nothing.
- CI compares packages from two Ubuntu/Python versions, loads the Chrome
  package in a real browser, and lints the Firefox one with addons-linter.
- Releases carry a build provenance attestation, must be tagged on `main`,
  and never replace files that are already published.
- `bump-version.sh` also syncs `package-lock.json` (was stuck at 0.5.0).
- `npm test` works on Node 20, the declared minimum; CI covers 20, 22, 24.
- Claude Code statusline: `companion/statusline.mjs -` reads the live
  limits that Claude Code passes to it.
- History exports include model, context size, cache state, and effort.
- German, French, Spanish, Portuguese, and Japanese text in settings,
  notifications, the welcome page, and on claude.ai. Some longer estimate
  sentences are still English only.

### Changed
- Percentages show what is left, not what is used. Settings can switch
  this back.
- One colour rule everywhere: the tightest limit is highlighted, and red
  means under 10% left.
- The popup shows only the essentials. Everything else is under Details
  and Settings, which start closed.
- New icon that stays legible at 16px, and a shorter welcome page.
- Better contrast, keyboard access, and focus outlines.
- Export files for scripts leave out account and chat IDs, project and
  organization names, and settings.
- Chrome and Edge need version 105 or newer.

### Fixed
- The token counter failed on every chat in the previous build.
- Switching accounts no longer shows the other account's usage or history.
- Several open claude.ai tabs no longer overwrite each other's data or
  bring back cleared history.
- A failed, partial, or malformed response no longer erases a good reading,
  and bad data can no longer freeze the popup.
- Token counts restart correctly after Claude compacts a chat, and
  attachments in drafts are no longer counted twice.
- The draft estimate follows the cache timer and clears when you send.
- Reset countdowns on claude.ai keep moving between updates.
- One early message no longer triggers "Burning too fast".
- Alerts name the limit in plain words ("Opus", not "seven_day_opus").
- The queue reminder expires instead of firing weeks later.
- The toolbar badge turns grey when its numbers are old.

### Performance
- Repeat token counts, history updates, and popup rendering are faster.

### Privacy and security
- Account and organization names are no longer saved, and are removed from
  existing data.
- Turning off "Keep each account separate" deletes the saved account
  records. With history off, chat IDs are no longer saved.
- History older than 90 days is removed even when nothing new is recorded.
- Stricter checks on page messages and storage writes, and a strict content
  security policy on extension pages.
- Plain-English privacy policy and a threat model in SECURITY.md.
- No ads or sponsored content: the unused sponsored module stays off and
  has no visible setting.
- The legacy userscript pins its tokenizer download to a SHA-256 hash.

### Documentation
- README states which versions are published, the Firefox 142 minimum, and
  how token counts are marked. Listing packs added for Edge and Firefox.
- Removed the mocked and duplicate store images. A shot list covers the
  real captures.

### Build
- Tag-triggered GitHub releases with checksums, reproducible packages, and
  `build.sh edge`. Tests run on Node 20, 22, and 24.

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
