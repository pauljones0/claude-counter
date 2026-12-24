# Screenshot and promo shot list

How to capture the real images for the README and the store listings.
Work top to bottom: shots 1, 2, and 5 depend on being taken together.

**Never mock, redraw, or edit claude.ai or the extension's numbers.** If a
state cannot be reached honestly, skip the shot.

## What this fixes

| Problem today | Fixed by |
|---|---|
| Store shots 1 and 4 show the same popup (3 and 5 also repeat) | Five different views, below |
| Shot 4 says "Settings stay local" with Settings closed | Shot 4: Settings open |
| The in-page image is a mock (store shot 2; formerly README too) | Shot 1: real claude.ai |
| Reset clocks differ between in-page and popup images | Shots 1, 2, and 5: one session, clocks compared |
| Promo tiles show only icon and name | Part C: tiles built from shots 1 and 2 |

## Setup

1. Build and load the package:
   - Chrome: `bash build.sh chrome`, unzip `dist/claude-counter-*-chrome.zip`,
     then `chrome://extensions` → Developer mode → **Load unpacked**. Do not
     load the repo root: its `manifest.json` is the Firefox one.
   - Firefox (optional AMO set): `about:debugging` → This Firefox → **Load
     Temporary Add-on** → repo-root `manifest.json`.
2. Use a separate browser profile with no other extensions, no bookmarks
   bar, 100% zoom, and English. Pin Claude Counter.
3. Use your own account for a while first. The messages-left estimate and
   the history chart need real local history. If the popup shows no
   estimate, wait; do not import made-up history.
4. Start a scratch chat with harmless text, such as "Explain how tides
   work". Do not put it in a project.
5. Leave the extension settings at their defaults unless a shot says
   otherwise. Do not touch the sponsored slot; it stays disabled.

**Capture method.** Size the whole browser window to 1280x800 and use the
operating system's window capture. The popup closes when it loses focus,
so use a timed capture (about 5 seconds) and open the popup during the
countdown. DevTools page capture cannot include the popup. On a HiDPI
screen the file will be 2560x1600: scale it down to 1280x800 exactly.

**Hide before saving.** Chat titles in the sidebar (collapse it), your
name, email, and avatar, project names, and other tabs. Crop or collapse
to hide things. If something private still shows, retake the shot.

## Part A: store screenshots

Save as 1280x800 PNG, no transparency, in `store/chrome/assets/`.

### Shot 1: usage bars on claude.ai (light)

- **File:** `screenshot-1-1280x800.png`
- **State:** claude.ai in light theme, scratch chat open, session about
  30–70% left. Send a message, then capture within five minutes, while the
  cache timer is still counting.
- **Must show:** session and weekly bars with reset times under the message
  box; token count and "cached for" timer at the top of the chat.
- **Reject if:** anything overlaps the message box, send button, or chat.
- **Caption:** Session and weekly limits, right under the message box.

### Shot 2: popup, default view (light)

- **File:** `screenshot-2-1280x800.png`
- **State:** same tab, within two minutes of shot 1, no message sent in
  between. Popup theme Light. Details and Settings closed.
- **Must show:** messages-left line, both bars with reset times, "Updated"
  line, and the toolbar badge.
- **Reject if:** a percentage or reset clock time differs from shot 1.
  ("Resets in 1h 04m" may drop by a minute or two; the clock time may not
  change.) If they differ, retake both.
- **Caption:** About how many messages you have left, and when limits reset.

### Shot 3: popup, Details open

- **File:** `screenshot-3-1280x800.png`
- **State:** Details open, scrolled so the History chart is in view.
- **Must show:** the History heading, a chart with both lines (session
  solid, weekly dashed), and the CSV and JSON export buttons.
- **Reject if:** Breakdown or Accounts shows a project name or an ID.
- **Caption:** Up to 90 days of usage history, kept in your browser.

### Shot 4: popup, Settings open

- **File:** `screenshot-4-1280x800.png`
- **State:** Settings open, Details closed, scrolled so the Settings
  heading is near the top. Alerts off (the default).
- **Must show:** the Settings heading with its Show and Alerts groups.
  Theme, language, and badge controls are one level down in Advanced; leave
  that closed.
- **Reject if:** Settings is closed, or the view could pass for shot 2.
- **Caption:** Choose what to show. Settings stay in your browser.

### Shot 5: dark theme, page and popup together

- **File:** `screenshot-5-1280x800.png`
- **State:** straight after shot 2: claude.ai set to dark, popup theme set
  to Dark (Settings → Advanced → Theme; it does not follow claude.ai).
  Popup open over the chat without covering the bars.
- **Must show:** the in-page bars and the popup in one frame, both dark.
- **Reject if:** the two disagree on a percentage or reset time.
- **Caption:** Light and dark, on the page and in the popup.

## Part B: README image

- **File:** `screenshot.png` (repo root)
- Crop shot 1 to the lower chat, message box, and bars. Do not resize the
  text or join separate captures.
- Then update the README: change the alt text to describe the real numbers
  and remove the "shown with demo data" line. Until then the README shows
  the popup with demo data, labelled as such.

## Part C: promo tiles

Build these only from pixels in accepted shots 1 and 2. Layout, cropping,
and even scaling are fine; retyped numbers and redrawn bars are not. No
Anthropic logo and no "official" wording.

| | Small tile | Marquee |
|---|---|---|
| **File** | `promo-small-440x280.png` | `promo-marquee-1400x560.png` |
| **Left** | Icon, "Claude Counter" (about 40% of the width) | Icon, "Claude Counter", "See how much Claude you have left." (about 35%) |
| **Right** | Shot 2 crop: messages-left line and session bar only | Shot 1 crop of the message box and bars, with the shot 2 popup in front |
| **Check** | Percentage is readable at half size | Popup hides neither bar; clocks match |

## Part D: on-page check (QA only)

Not for the stores. Save to `dist/qa-captures/` (git-ignored). Take each in
light and dark theme when the state comes up in normal use; do not burn
through your limit to force one.

| State | Window | Pass if |
|---|---|---|
| New chat, almost full limits | 1280x800 | Row is quiet; message box and send button are clear |
| Mid-usage, cache timer running | 1280x800 | Percentages and reset times read at a glance; the tightest bar is accented |
| Under 10% left | 1280x800 | Low bar is red; layout does not move |
| Limit reached | 1280x800 | Reset time is clear; no sponsored line |
| Mid-usage, narrow | 768 and 480 wide (DevTools device toolbar) | Row wraps; nothing is cut off or covered |
| Bars turned off in Settings | 1280x800 | Row disappears and leaves no gap |
| Floating pill (only if claude.ai's layout breaks the normal spot) | 1280x800 | Pill does not cover the send button |

## Final checks

- [ ] Five store shots, five different views
- [ ] Shots 1, 2, and 5 agree on percentages and reset clock times
- [ ] Shot 4 shows Settings open
- [ ] Both promo tiles show real product UI
- [ ] No private names, emails, IDs, or chat titles at full zoom
- [ ] No sponsored line anywhere
- [ ] `file store/chrome/assets/*.png` reports the size in each file name
- [ ] The "not ready" table in `store/chrome/LISTING.md` is removed
