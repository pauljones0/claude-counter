# Claude Counter — Real Browser Screenshot & Promo Shot List

**Purpose:** Capture genuine, un-mocked screenshots of Claude Counter running on a real signed-in `claude.ai` session (Chrome and Firefox), replacing every mock/duplicate asset and auditing the persistent on-page overlay under Paul's **"less is more"** bar.

**Known defects in current store/README assets to eliminate:**
1. Store screenshots 1 and 4 duplicate the same popup view.
2. Store screenshot 4 claims *"Settings stay local"* while the **Settings** disclosure is collapsed.
3. `README.md` in-page image is a mock instead of a real `claude.ai` capture.
4. Reset clocks disagree between the mocked in-page image and the popup screenshot.
5. Promo tiles (`440x280`, `1400x560`) show only the icon and name with no actual product UI.

---

## Global Capture Rules
- **Single-session clock consistency:** Capture all paired in-page + popup shots within the same 2-minute window (same real `claude.ai` account, same reset clocks) so every screenshot agrees on reset times and percentages.
- **No synthetic overlays or mocks:** Every `claude.ai` frame must be a real browser window with the unpacked extension loaded from `dist/` (or repo root).
- **Sponsored slot:** Must remain **disabled** in all builds and captures.
- **Privacy hygiene:** Use a clean scratch chat (no personal/sensitive prompt text, no private project names).
- **Dimensions:** Chrome Web Store / AMO screenshots at **1280×800** (16:10, PNG, sRGB). Promo tiles at **440×280** (small) and **1400×560** (marquee).

---

## Part A — Store Listing & README Screenshots (1280×800)

### Shot 1: Hero — Real `claude.ai` In-Page Overlay + Active Chat (Light Theme)
- **Target files:** `store/chrome/assets/screenshot-1-1280x800.png`, `screenshot.png` (README hero)
- **Browser state:** Signed-in `claude.ai` chat (1280×800 viewport, **Light theme**), mid-usage (e.g., ~30–70% session left, ~50–80% weekly left), active conversation with a visible cache countdown (`cached for 4:xx`).
- **What must be visible:**
  - The persistent in-page usage row cleanly tucked near the composer with **zero overlap** over the chat input, send button, attachment button, sidebar, or conversation messages.
  - Session and weekly progress bars with real reset times, plus header token count and cache countdown.
- **Caption angle:** *"Live session & weekly limits right on claude.ai — quiet, minimal, zero clutter."*

### Shot 2: Toolbar Popup — Primary View + Matching Reset Clocks (Light or Dark Theme)
- **Target file:** `store/chrome/assets/screenshot-2-1280x800.png`
- **Browser state:** Open the extension popup immediately after Shot 1 on the same `claude.ai` tab so session/weekly % left and reset times **exactly match** Shot 1.
- **What must be visible:**
  - Hero *"about N messages left"* readout, Session + Weekly bars (tightest bar accented), reset relative time + clock time, and toolbar badge showing % left.
  - Details and Settings collapsed to show the clean default popup footprint.
- **Caption angle:** *"Check remaining messages and reset times from any tab."*

### Shot 3: Popup — Details Expanded (History Sparkline, Pace Forecast & Export)
- **Target file:** `store/chrome/assets/screenshot-3-1280x800.png`
- **Browser state:** Same session, popup open with **Details** expanded (at least several local history points so the sparkline is populated, session solid + weekly dashed).
- **What must be visible:**
  - Trend sparkline, pace verdict, context composition bar, and local export buttons (CSV/JSON/Markdown).
- **Caption angle:** *"Local 90-day usage history, pace forecast, and one-click local exports."*

### Shot 4: Popup — Settings Expanded ("Settings stay local")
- **Target file:** `store/chrome/assets/screenshot-4-1280x800.png`
- **Browser state:** Popup open with **Settings** explicitly **expanded** (fixing the old bug where Settings was collapsed under a "Settings stay local" caption).
- **What must be visible:**
  - Visible local settings controls: theme, language selector, usage display (% left / % used), toolbar badge toggle, optional alert toggles (off by default or clearly labeled optional), and clear-history control.
- **Caption angle:** *"Private by design — all settings and counters stay local in your browser."*

### Shot 5: Dark Theme Parity — Real `claude.ai` + Popup in Dark Mode
- **Target file:** `store/chrome/assets/screenshot-5-1280x800.png`
- **Browser state:** `claude.ai` switched to **Dark theme** (1280×800), showing both the in-page overlay blending cleanly into dark `claude.ai` AND the dark-themed popup (or dark in-page view with near-limit accent).
- **What must be visible:**
  - Crisp text contrast, zero harsh white borders or jarring boxes, matching dark palette across page and popup.
- **Caption angle:** *"Native light & dark theme parity on Chrome, Edge, and Firefox."*

---

## Part B — Dedicated On-Page Overlay Audit Matrix ("Less Is More")

Capture these verification screenshots (can be saved under `docs/qa-captures/` during QA, not all need to go to the store) to verify placement, visual weight, information density, motion, dismiss/collapse, and at-a-glance readability:

| # | Overlay State | Theme | Viewport | What to Verify |
|---|---|---|---|---|
| O1 | **Idle** (new/empty chat, fresh session ~95–100% left, no draft) | Light | 1280×800 | Minimal footprint; no noise, no draft preview, no alerts; chat input & send button 100% unobstructed. |
| O2 | **Idle** (new/empty chat, fresh session ~95–100% left) | Dark | 1280×800 | Quiet dark chrome; blends natively with `claude.ai` dark surface; zero bright glare. |
| O3 | **Mid-usage** (~40–65% left, active chat with cache timer) | Light | 1280×800 | Bars + reset clocks readable at a glance; tightest bar subtly accented; non-essential details tucked into tooltip. |
| O4 | **Mid-usage** (~40–65% left, active chat with cache timer) | Dark | 1280×800 | Contrast >= WCAG AA on muted text and reset labels; no clipping or overflow. |
| O5 | **Near-limit** (<10% left on session or weekly, red low state) | Light | 1280×800 | Low bar clearly flagged red without shouting or shifting layout; reset time immediately scannable. |
| O6 | **Near-limit** (<10% left on session or weekly, red low state) | Dark | 1280×800 | Red warning legible on dark background; no animation jitter. |
| O7 | **Limit-hit** (0% left / rate-limited state, sponsored disabled) | Light | 1280×800 | Clear reset countdown, zero sponsored text (feature disabled), calm layout with no broken bars. |
| O8 | **Limit-hit** (0% left / rate-limited state, sponsored disabled) | Dark | 1280×800 | Same calm limit-hit presentation in dark theme. |
| O9 | **Narrow viewport** (mid-usage, sidebar open or split-screen) | Light & Dark | 768×800 & 480×800 | Usage row wraps cleanly; bars keep >=48px width; never covers chat input, send button, sidebar, or messages. |
| O10 | **Collapsed / Hidden / Floating fallback** | Light & Dark | 1280×800 | When user hides bars in Settings, overlay disappears cleanly. When anchor is absent (floating pill fallback), pill sits unobtrusively in bottom-right corner without covering send button or scroll-to-bottom control, and respects theme + click-to-refresh. |

---

## Part C — Promo Tiles (Must Show Real Product UI, Not Just Icon + Name)

### Small Promo Tile — `store/chrome/assets/promo-small-440x280.png` (440×280)
- **Composition:** Left side: Claude Counter icon + bold title *"Claude Counter"* + 4-word subtitle *"Live limits on claude.ai"*. Right side: cropped, crisp real capture of the popup's Session/Weekly bars + *"~5 messages left"* hero card (readable at thumbnail scale, no tiny unreadable body text).

### Marquee Promo Tile — `store/chrome/assets/promo-marquee-1400x560.png` (1400×560)
- **Composition:** Left third: icon, title, short value prop (*"Know what's left before you hit the wall — 100% local, Chrome & Firefox"*). Right two-thirds: angled/layered real browser capture showing the unobtrusive in-page `claude.ai` overlay alongside the matching popup card.
