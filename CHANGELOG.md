# Changelog

All notable changes to Claude Counter are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/).

Published so far: 0.4.2 on Firefox Add-ons and 0.4.3 on GitHub. The
milestones between 0.4.3 and 0.7.0 were never released on their own; 0.7.0
includes them.

## [0.7.0] - Unreleased

The first release since 0.4.3. It also includes the 0.6.0, 0.5.0, and
earlier milestones listed below.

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
- Claude Code statusline: `companion/statusline.mjs -` reads the live
  limits that Claude Code passes to it.
- History exports include model, context size, cache state, and effort.
- German, French, Spanish, Portuguese, and Japanese text in settings,
  notifications, the welcome page, and on claude.ai.
- The Details breakdown can group by model, chat, or project.

- The usage row on claude.ai collapses to the tightest limit with one
  click, and stays that way.
- The cache timer's tooltip gives the time the cache ends.
- Companions: `--tightest` prints only the limit that runs out first, and
  `get_usage` includes the open chat's context size.

### Fixed (exports and draft preview)
- Markdown chat export names uploaded images and PDFs, and puts attached
  text in a code block so its headings do not mix with the chat.
- Exported chats with non-Latin or accented titles keep them in the file name.
- The draft preview quotes the limit that runs out first, not always the
  session.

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

### Performance
- Code only the popup or background uses is no longer loaded on claude.ai:
  about 20 KiB less per page.
- Opening a chat reuses the copy claude.ai is already downloading instead
  of fetching it a second time.
- Going back to a chat does not count it again, and the tokenizer is not
  loaded when the token count and message forecast are both off.
- The page wakes when the cache timer's text changes, not every second,
  and typing saves the draft forecast at most once a second.
- Popup Details is recalculated only when its data changes or a new minute
  starts.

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
- Whole-percent readings no longer inflate the cost per message: sends too
  small to move the number are counted too, for messages left and the
  learned limit size.
- Messages left follows the weekly limit when that runs out first, and is
  hidden when the week is nearly used up but its cost is unknown.
- The session forecast counts usage from before the first reading, and
  says "may hit limit" unless even its low end does.
- The weekly activity shape keeps idle hours idle, and needs 10 active days.
- The draft forecast weighs the chat at the model's own cache rates.
- Server token counts include the cached part. Claude 3 Haiku has its own
  price. Burn per hour includes idle time.
- `npm test` runs `scripts/calibrate.mjs` (also `npm run calibrate`).

### Fixed (security and privacy)
- With history off, a tab with older settings can no longer add history
  points, chat IDs, or project names. Files you import are still added.
- Saved readings, chat context, and drafts keep only a fixed list of fields.
- An unrelated error on claude.ai is no longer saved as "limit reached".
- Page messages are rate-limited before they are read, and replies nobody
  asked for are ignored.
- The page bridge no longer mistakes `//other-site` addresses for claude.ai,
  and its script tag is removed after it runs.
- Extension pages may not open any network connection (`connect-src 'none'`).
- The privacy policy lists API key names, spending, and credits as saved.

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
- `scripts/screenshots.mjs` works with current Chrome and renders at 2x.
- `npm test` works on Node 20, the declared minimum; CI covers 20, 22, 24.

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
- History older than 90 days is removed even when nothing new is recorded,
  and so is the saved record of an account not used for that long.
- "Clear" can be used whenever any account has something to clear, and an
  open tab no longer saves an old chat ID again afterwards.
- A claude.ai tab can no longer change privacy settings, and the page
  bridge passes on only the parts of a chat that are counted or exported.
- Stricter checks on page messages and storage writes, and a strict content
  security policy on extension pages.
- Plain-English privacy policy and a threat model in SECURITY.md.
- No ads or sponsored content: the unused sponsored module stays off and
  has no visible setting.
- The legacy userscript pins its tokenizer download to a SHA-256 hash, and
  uses the same tokenizer file as the extension.

### Documentation
- README states which versions are published, the Firefox 142 minimum, and
  how token counts are marked. Listing packs added for Edge and Firefox.
- Removed the mocked and duplicate store images. A shot list covers the
  real captures.
- Store descriptions, reviewer notes, and the single-purpose statement now
  mention the button that downloads the open chat as Markdown.

### Build
- Tag-triggered GitHub releases with checksums, reproducible packages, and
  `build.sh edge`. Tests run on Node 20, 22, and 24.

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
