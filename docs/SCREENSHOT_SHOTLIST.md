# Screenshot and promo shot list

How to capture the real images for the README and the store listings.
Work top to bottom. The shot numbers are the capture order: take 1, 2, and 3
in one go, then 4 and 5.

**Never mock, redraw, or edit claude.ai or the extension's numbers.** If a
state cannot be reached honestly, skip the shot.

## What this fixes

The old store images were deleted. These are the faults not to repeat:

| Fault in the old images | Fixed by |
|---|---|
| Old shots 1 and 4 showed the same popup (3 and 5 also repeated) | Five different views, below |
| Old shot 4 said "Settings stay local" with Settings closed | Shot 5: Settings open |
| The in-page image was a mock (old shot 2; formerly README too) | Shot 1: real claude.ai |
| Reset clocks differed between in-page and popup images | Shots 1, 2, and 3: one session, reset times compared |
| Promo tiles showed only icon and name | Part C: tiles built from shots 1 and 2 |

## Setup

1. Build and load the package:
   - Chrome: `bash build.sh chrome`, unzip `dist/claude-counter-*-chrome.zip`,
     then `chrome://extensions` → Developer mode → **Load unpacked**. Do not
     load the repo root: its `manifest.json` is the Firefox one.
   - Firefox (for the Firefox Add-ons set): `about:debugging` → This Firefox → **Load
     Temporary Add-on** → repo-root `manifest.json`.
2. Use a separate browser profile with no other extensions, no bookmarks
   bar, 100% zoom, and English. Pin Claude Counter.
3. Use your own account for a while first. The messages-left estimate and
   the history chart need real local history. If the popup shows no
   estimate, wait; do not import made-up history.
4. Start a scratch chat with harmless text, such as "Explain how tides
   work". Do not put it in a project.
5. Leave the extension settings at their defaults unless a shot says
   otherwise. Every shot names its theme; do not rely on Auto.

### Capture method

Capture the **whole screen on a timer, then crop to the browser window**.
Do not use window capture: it can leave out the popup, which is a separate
window, and on macOS it adds a shadow and transparent edges. DevTools page
capture cannot include the popup either.

1. Use a HiDPI (2x) screen if you have one. Set the desktop background to a
   plain light colour, since it can show at rounded window corners.
2. Size the browser window, toolbar included, to 1280x800 points. That is
   2560x1600 pixels at 2x.
3. Start a 5-second timed full-screen capture, then open the popup before
   it fires. The popup closes if you click anywhere else.

   | System | Timed full-screen capture |
   |---|---|
   | macOS | `screencapture -T 5 full.png` in Terminal |
   | Windows 11 | Snipping Tool: delay 5 seconds, mode Full screen |
   | Linux (GNOME) | `gnome-screenshot -d 5 -f full.png` |
   | Linux (KDE) | Spectacle: Full Screen, delay 5 seconds |

4. Crop to the window (ImageMagick; `X` and `Y` are its top-left corner in
   pixels). **Keep this file.** The promo tiles are cut from it, and tiles
   cut from a 1280x800 copy look soft.

   ```bash
   mkdir -p dist/captures
   magick full.png -crop 2560x1600+X+Y +repage dist/captures/shot-1@2x.png
   ```

   On a 1x screen, crop 1280x800 instead, name it `shot-1.png`, and skip
   the resize below. Part C says what 1x files can be used for.
5. Make the store copy: exactly 1280x800, no transparency.

   ```bash
   mkdir -p store/chrome/assets
   magick dist/captures/shot-1@2x.png -resize 1280x800 -alpha off \
     PNG24:store/chrome/assets/screenshot-1-1280x800.png
   ```

   **Shots 2, 4, and 5 are cropped closer.** The popup is only 340 points
   wide, about a quarter of the full window. Cut a 1760x1100 area from the
   2x file first, so it fills well over a third. Pick `X` and `Y` so the
   crop holds the toolbar icon and everything under "Must show"; it may cut
   off the bottom of a long popup, but not through a line of text.

   ```bash
   magick dist/captures/shot-2@2x.png -crop 1760x1100+X+Y +repage \
     -resize 1280x800 -alpha off \
     PNG24:store/chrome/assets/screenshot-2-1280x800.png
   ```

   With a 1x file, keep the full window: this crop would have to be
   enlarged.
6. Check that it can be read when shown small. Open the store copy at 50%
   (640x400). If the percentages and reset times in shots 1 to 3, or the
   headings in shots 4 and 5, are hard to read, retake it on a 2x screen.

`dist/` is git-ignored, so back up the 2x files somewhere else too.

### Firefox set

Firefox Add-ons needs its own captures, with Firefox's toolbar. Take all
five shots again in Firefox, in the same order, and keep them apart from the
Chrome files:

| | Chrome and Edge | Firefox |
|---|---|---|
| Originals | `dist/captures/` | `dist/captures/firefox/` |
| Store copies | `store/chrome/assets/` | `store/firefox/assets/` |

File names are the same in both. Compare percentages and reset times only
within one set. The README image and promo tiles come from the Chrome set.

### Captions

Captions below are never drawn onto a screenshot. Paste them into AMO's
caption field, and use them as alt text wherever the image is embedded.
The Chrome and Edge forms have no caption field; leave them out there.

### Privacy

**Hide before saving.** Chat titles in the sidebar (collapse it), your
name, email, and avatar, project names, and other tabs. Crop or collapse
to hide things. If something private still shows, retake the shot.

## Part A: store screenshots

Save as 1280x800 PNG, no transparency, in `store/chrome/assets/` (Firefox:
`store/firefox/assets/`), and keep each 2x original.

### Shot 1: usage bars on claude.ai (light)

- **File:** `screenshot-1-1280x800.png`
- **State:** claude.ai in light theme, scratch chat open, session about
  30–70% left. Send a message, then capture within five minutes, while the
  cache timer is still counting.
- **Must show:** session and weekly bars under the message box, with one
  "Resets in" time on the tighter limit; token count, "cached for" timer, and
  download icon at the top of the chat. The row shows only one reset by
  design (both only when both limits are used up).
- **After capturing:** hover the bar that shows the reset and write down the
  clock time in its tooltip. The row itself shows only the countdown.
- **Reject if:** anything overlaps the message box, send button, or chat, or
  a tooltip is open.
- **Caption:** Session and weekly limits, right under the message box.

### Shot 2: popup, default view (light)

- **File:** `screenshot-2-1280x800.png`
- **State:** same tab, within two minutes of shot 1, no message sent in
  between. Popup theme Light. Details and Settings closed.
- **Must show:** messages-left line, both bars with reset times, "Updated"
  line, and the toolbar badge.
- **Reject if:** a percentage differs from shot 1, or the popup's clock time
  for the same limit differs from the one you wrote down. ("Resets in
  1h 04m" may drop by a minute or two; the clock time may not change.) If
  they differ, retake both.
- **Caption:** About how many messages you have left, and when limits reset.

### Shot 3: dark theme, page and popup together

- **File:** `screenshot-3-1280x800.png`
- **State:** straight after shot 2, no message sent in between. Set claude.ai
  to dark and the popup theme to Dark (Settings → Show → Popup theme; it does
  not follow claude.ai), then close Settings. Popup open over the chat
  without covering the bars.
- **Must show:** the in-page bars and the popup in one frame, both dark.
- **Reject if:** the two disagree on a percentage or on the countdown of the
  limit the row shows, or either differs from shots 1 and 2 by more than the
  minutes that passed. If so, retake all three.
- **Caption:** Dark theme, on the page and in the popup.

### Shot 4: popup, Details open

- **File:** `screenshot-4-1280x800.png`
- **State:** set claude.ai and the popup theme back to Light first. Details
  open, Settings closed, scrolled so the History chart is in view.
- **Must show:** the History heading, a chart with both lines (session
  solid, weekly dashed), and the CSV and JSON export buttons.
- **Reject if:** Breakdown or Accounts shows a project name or an ID.
- **Caption:** Up to 90 days of usage history, kept in your browser.

### Shot 5: popup, Settings open

- **File:** `screenshot-5-1280x800.png`
- **State:** both themes still Light. Settings open, Details closed. Scroll
  past the "Example on claude.ai" preview until the **Show** heading is at
  the top of the popup. Alerts off (the default).
- **Must show:** the Show group, with Popup theme and Language, and as much of
  the Alerts group as fits. Leave Details and forecast and Advanced closed.
- **Reject if:** Settings is closed, the view could pass for shot 2, or any
  part of the "Example on claude.ai" preview is visible. That preview is a
  drawing of claude.ai with sample values, not the real page.
- **Caption:** Choose what to show. Settings stay in your browser.

## Part B: README image

Two crops of the shot 1 original, so the README shows both places the
extension draws in. Do not resize them, and do not join them into one image.

| File (repo root) | Shows | Size from 2x | Size from 1x | README `width` |
|---|---|---|---|---|
| `screenshot.png` | Lower chat, message box, usage bars | 1600x800 | 800x400 | 800 |
| `screenshot-header.png` | Top of the chat: token count, cache timer, download icon | 1600x160 | 800x80 | 800 |

`X` and `Y` are the crop's top-left corner in the shot 1 file. Pick them so
nothing is cut off at the edges:

```bash
magick dist/captures/shot-1@2x.png -crop 1600x800+X+Y +repage -alpha off \
  PNG24:screenshot.png
magick dist/captures/shot-1@2x.png -crop 1600x160+X+Y +repage -alpha off \
  PNG24:screenshot-header.png
file screenshot.png screenshot-header.png   # must report the sizes above
```

Then update the README: show both images, write alt text with the real
numbers, and remove the "shown with demo data" line. Until then the README
shows the popup with demo data, labelled as such. Afterwards, do not run
`node scripts/screenshots.mjs --readme`: it overwrites `screenshot.png` with
the demo popup.

## Part C: promo tiles

Build these only from the originals of accepted shots 1 and 2, 2x if you have
them, and never scale a crop above its captured size. Layout, cropping,
and even scaling are fine; retyped numbers and redrawn bars are not. No
Anthropic logo and no "official" wording.

| | Small tile | Marquee |
|---|---|---|
| **File** | `promo-small-440x280.png` | `promo-marquee-1400x560.png` |
| **Left** | Icon, "Claude Counter" (about 40% of the width) | Icon, "Claude Counter", "See how much Claude you have left." (about 35%) |
| **Right** | Shot 2 crop: messages-left line and session bar only | Shot 1 crop of the message box and bars, with the shot 2 popup in front |
| **Check** | Percentage is readable at half size | Popup hides neither bar; percentages and countdown match |

**Only 1x originals?**

- Small tile: works. The popup is 340 pixels wide and its space is about 260,
  so it still scales down.
- Marquee: place the crops at 100% with more empty space around them. If the
  numbers are hard to read, skip it. Chrome does not require either tile.

## Part D: on-page check (QA only)

Not for the stores. Save to `dist/qa-captures/` (git-ignored). Take each in
light and dark theme when the state comes up in normal use; do not burn
through your limit to force one.

| State | Window | Pass if |
|---|---|---|
| New chat, almost full limits | 1280x800 | Row is quiet; message box and send button are clear |
| Mid-usage, cache timer running | 1280x800 | Percentages and the reset time read at a glance; the tightest bar is accented |
| Under 10% left | 1280x800 | Low bar is red; layout does not move |
| Limit reached | 1280x800 | Reset time is clear; no sponsored line |
| Mid-usage, narrow | 768 and 480 wide (DevTools device toolbar) | Row wraps; nothing is cut off or covered |
| Bars turned off in Settings | 1280x800 | Row disappears and leaves no gap |
| Floating pill (only if claude.ai's layout breaks the normal spot) | 1280x800 | Pill does not cover the send button |

## Final checks

- [ ] Five store shots, five different views, in each set you made
- [ ] Every store shot passes the 50% reading check
- [ ] Shots 1, 2, and 3 agree on percentages and reset times
- [ ] Shots 1, 2, 4, and 5 are light; shot 3 is dark
- [ ] Shot 5 shows Settings open, without the "Example on claude.ai" preview
- [ ] Every promo tile made shows real product UI
- [ ] No private names, emails, IDs, or chat titles at full zoom
- [ ] No sponsored line anywhere
- [ ] `file store/*/assets/*.png` reports the size in each file name
- [ ] `magick identify -format '%f %A\n' store/*/assets/*.png` reports
      no alpha channel (`Undefined` or `False`)
- [ ] The Images section in `store/chrome/LISTING.md` says the set is ready
