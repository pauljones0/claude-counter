# Microsoft Edge Add-ons listing pack (prep only — not submitted)

Edge takes the Chrome package unchanged: upload
`dist/claude-counter-<version>-chrome.zip` (`./build.sh edge` builds the
same file). Name, support details, privacy policy, privacy answers, and
reviewer notes are the ones in
[store/chrome/LISTING.md](../chrome/LISTING.md).

## Only on Edge
- Category: Productivity.
- Logo: uploaded separately, 1:1, at least 128x128, 300x300 recommended.
  `icons/icon256.png` qualifies; `icons/icon.svg` can be exported at 300x300.
- Screenshots: up to 6, 1280x800 or 640x480. The Chrome set fits, once
  captured ([shot list](../../docs/SCREENSHOT_SHOTLIST.md)).
- Search terms: see below. Chrome has no such field.

## Languages
Edge finds the languages in the package's `_locales` and has a "Details"
page for each. Every one needs its own description (250 to 10,000
characters) and logo. "Duplicate" copies the logo and images to the other
languages, but not the description or search terms.

| Package locale | Description to paste | Search terms |
|---|---|---|
| `en` | `store/chrome/description.txt` | English |
| `de` | `store/locales/description.de.txt` | German |
| `es` | `store/locales/description.es.txt` | Spanish |
| `fr` | `store/locales/description.fr.txt` | French |
| `ja` | `store/locales/description.ja.txt` | Japanese |
| `pt` | `store/locales/description.pt.txt` | Portuguese |
| `pt_BR` | `store/locales/description.pt.txt` | Portuguese |
| `pt_PT` | `store/locales/description.pt.txt` | Portuguese |

There is one Portuguese text. `build.sh` copies `_locales/pt` to `pt_BR`
and `pt_PT` for the Chromium package, so all three are identical. Fill in
the same text for each Portuguese entry the dashboard shows. Microsoft's
publishing page does not say whether plain `pt` gets its own entry.

## Search terms
Hidden from users and set per language. Limits for each language: 7 terms,
30 characters each, 21 words in total.

### English
- claude usage
- claude limits
- token counter
- usage tracker
- cache timer
- weekly limit
- message limit

### German
- claude nutzung
- claude limit
- token zähler
- nutzungslimit
- wochenlimit
- nachrichtenlimit
- cache timer

### Spanish
- uso de claude
- límites de claude
- contador de tokens
- límite semanal
- límite de mensajes
- límite de uso

### French
- utilisation claude
- limites claude
- compteur de tokens
- limite hebdomadaire
- limite de messages
- suivi utilisation

### Japanese
- claude 使用量
- claude 制限
- トークン カウンター
- 使用量 上限
- 週間 上限
- メッセージ 上限

### Portuguese
- uso do claude
- limites do claude
- contador de tokens
- limite semanal
- limite de mensagens
- limite de uso

## Pre-submit checklist
- [ ] Load-unpacked smoke in Edge (`edge://extensions`): popup, badge, composer UI, alerts
- [ ] Alt+Shift+C opens the popup and does not clash with an Edge shortcut
- [ ] Every language on the dashboard has its description, logo, and search terms
- [ ] Privacy answers match PRIVACY.md
