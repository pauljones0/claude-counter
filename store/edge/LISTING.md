# Microsoft Edge Add-ons listing pack (prep only — not submitted)

Edge takes the Chrome package unchanged: upload
`dist/claude-counter-<version>-chrome.zip` (`./build.sh edge` builds the
same file). Everything not listed here matches
[store/chrome/LISTING.md](../chrome/LISTING.md).

## Fields that differ from Chrome
- Short description: read from the package, as on Chrome.
- Description: paste `store/chrome/description.txt` (Edge requires
  250 to 10,000 characters). Other languages: `store/locales/`, as on Chrome.
- Logo: 1:1, at least 128x128, 300x300 recommended. `icons/icon256.png`
  qualifies; `icons/icon.svg` can be exported at 300x300.
- Screenshots: up to 6, 1280x800 or 640x480. Tiles: 440x280 and 1400x560.
  The Chrome set fits, once captured
  ([shot list](../../docs/SCREENSHOT_SHOTLIST.md)).
- Certification notes: use the Chrome "Reviewer notes".

## Search terms
Hidden from users. Limits: 7 terms, 30 characters each, 21 words in total.

- claude usage
- claude limits
- token counter
- usage tracker
- cache timer
- weekly limit
- message limit

## Pre-submit checklist
- [ ] Load-unpacked smoke in Edge (`edge://extensions`): popup, badge, composer UI, alerts
- [ ] Alt+Shift+C opens the popup and does not clash with an Edge shortcut
- [ ] Privacy answers match PRIVACY.md
