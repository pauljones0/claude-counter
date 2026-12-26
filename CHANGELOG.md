# Changelog

All notable changes to Claude Counter are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/).

Published so far: 0.4.2 on Firefox Add-ons and 0.4.3 on GitHub. The
milestones between 0.4.3 and 0.7.0 were never released on their own; 0.7.0
includes them.

## [0.7.0] - Unreleased

The first release since 0.4.3, which had only the token count, cache timer,
and usage bars on claude.ai.

### Upgrading from 0.4.x
- The extension now asks for the `storage` permission, to keep settings and
  up to 90 days of usage history on your device. History is on by default;
  turn it off in Settings → Advanced.
- Percentages show what is left, not what is used. Settings can switch this
  back.
- Chrome and Edge need version 105 or newer.

### Added
- Toolbar popup: about how many messages you have left, session and weekly
  bars with reset times, a refresh button, and light and dark themes.
  Alt+Shift+C opens it.
- Toolbar badge with the lowest percent left. It turns grey when its numbers
  are old.
- A model cap that runs out first gets its own bar, in the popup and on
  claude.ai.
- Optional alerts: at usage levels you choose, when a limit resets, and a
  Monday summary. Clicking one opens claude.ai.
- Details: usage history, forecasts with likely ranges, a daily budget for
  the weekly limit, and breakdowns by model, chat, or project.
- On claude.ai: a size estimate for longer drafts, a button that downloads
  the open chat as Markdown, a note when the cache has expired, and one
  click to collapse the usage row to the tightest limit.
- Each bar's tooltip on claude.ai warns when that limit may run out before its
  reset, even if another limit is tighter.
- Copy summary, redacted diagnostics for bug reports, CSV and JSON export,
  and one-file backup and restore.
- German, French, Spanish, Portuguese, and Japanese.
- Optional companion scripts: a local MCP server and a statusline, which can
  also read Claude Code's live limits.

### Changed
- Usage bars on claude.ai are quieter. The tightest limit is highlighted, and
  red means under 10% left.
- The row on claude.ai is shorter: the reset's clock time moved to the tooltip,
  narrow windows get shorter bars, old numbers are amber instead of red, and
  printing a chat leaves the counter out. What a cold cache costs is in the
  timer's tooltip.
- Only the refresh button refreshes; clicking elsewhere on the row does
  nothing.
- Token counts are shown as an approximate range, unless Claude's response
  includes its own count.
- claude.ai loads less code: the tokenizer loads only when it is needed, and
  opening a chat no longer fetches it a second time.
- Better contrast, keyboard access, and screen reader text, and a new icon
  that stays legible at 16px.

### Fixed
- Switching accounts no longer shows the other account's usage.
- A failed or partial response no longer erases a good reading.
- Token counts restart correctly after Claude compacts a chat.

### Privacy and security
- The extension still contacts only claude.ai, and has no tracking, ads, or
  sponsored content.
- Account and organization names are not saved. Export files for scripts also
  leave out account and chat IDs and project names.
- With history off, chat IDs are not saved. History older than 90 days is
  removed.
- A plain-English privacy policy lists everything saved, including spending
  and API key names if your account reports them. SECURITY.md has a threat
  model.
- Stricter checks on messages from the page and on what is saved, and
  extension pages cannot open network connections.
- The legacy userscript pins its tokenizer download to a SHA-256 hash.

### For contributors
- Tagged releases are built by GitHub Actions with checksums, reproducible
  packages, and a build provenance attestation.
- CI runs on Node 20, 22, and 24 and tries the packages in real browsers.
- `scripts/bump-version.sh --next X.Y.Z` opens the next version's section,
  and a release fails if its changelog section has no date.
- Store listing packs for Chrome, Edge, and Firefox, and a shot list for real
  screenshots. `scripts/amo-descriptions.mjs` writes the translated Firefox
  descriptions ready to paste.
- A release fails if the README still names an older version as the latest.

## [0.6.0] - Never released (milestone, 2026-12-24)

### Added
- Details lists recent events: limit resets, limits reached, a changed reset
  time, new per-model limits, and possible free resets. These are guesses
  from your usage readings.
- Popup in German, French, Spanish, Portuguese, and Japanese, with a language
  picker.
- A summary of what used the most of your limit.
- Better screen reader text and high-contrast support.

## [0.5.0] - Never released (milestone, 2026-12-23)

### Added
- Busy-hours estimate (weekdays 5 to 11 am Pacific by default), with settings
  to change it or turn it off.
- Pace measured against your working hours, with weekends left out by default.
- Optional reminder when a limit resets. It never sends a message for you.
- A small floating counter when claude.ai's layout leaves no usual spot.

### Changed
- claude.ai loads faster: the tokenizer loads only when needed, and counts
  use a rougher estimate until then.
- Less background work: timers pause while the tab is hidden.
- Older history is thinned to hourly, then daily, points to save space.

### Fixed
- A failed or empty refresh no longer replaces a good reading.
- Accounts without a session limit, including free plans, no longer show
  missing limits as zero.
- The popup no longer crashes on malformed saved data.

## Before 0.5.0 - Never released (milestone, 2026-12-23)

### Added
- Toolbar badge and popup, with settings and a stale-data label.
- Every limit Claude reports, including weekly limits per model.
- Usage history on your device, with CSV and JSON export and import.
- Pace forecast, and a cost estimate before you send.
- Separate records for each Claude account, period comparison, and a usage
  heatmap.
- Export a conversation as Markdown.
- Welcome guide.
- Local MCP server and statusline scripts that read an exported snapshot.

## [0.4.3] - 2026-03-28

### Added
- Reset countdowns show seconds in the last minute.
- Chrome and Firefox packages on GitHub Releases.

### Changed
- New gauge icon.
- The Firefox add-on has its own ID, separate from the original extension.
