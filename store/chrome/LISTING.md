# Chrome Web Store listing pack (prep only — not submitted)

Independent tool, not affiliated with Anthropic. Do not use Anthropic logos.
Edge: [store/edge/LISTING.md](../edge/LISTING.md).
Firefox: [store/firefox/LISTING.md](../firefox/LISTING.md).

## Summary (<=132 chars)
See your Claude usage limits on claude.ai: session and weekly bars, reset times, messages left, token count, and cache timer.

Not typed into the dashboard: it comes from `extensionDescription` in
`_locales/*/messages.json`. Edit it there, then update this copy.

## Listing fields
- Name: Claude Counter
- Description: paste `description.txt` (plain text, no Markdown)
- Category: Productivity / Tools
- Language: English. The package also localizes the name and summary in
  German, French, Spanish, Portuguese (pt_BR, pt_PT), and Japanese.
- Homepage: https://github.com/pauljones0/claude-counter
- Support: https://github.com/pauljones0/claude-counter/issues
- Privacy policy: https://github.com/pauljones0/claude-counter/blob/main/PRIVACY.md
- Mature content: no

Keep the copy natural. Google's spam FAQ advises fewer than five uses of
any one keyword, and no lists of brands or competing products.

## Assets (store/chrome/assets/)
- icon128: `icons/icon128.png` (128x128)
- Screenshots 1280x800 x5 (the store maximum). The current files are
  demo-data placeholders; replace them with real captures from
  [docs/SCREENSHOT_SHOTLIST.md](../../docs/SCREENSHOT_SHOTLIST.md).
- Small promo tile 440x280, marquee 1400x560
- Verify dimensions before upload.

## Single purpose
Show Claude usage limits, pace, and token/context estimates inside claude.ai and the toolbar popup.

## Permission justifications
- `storage`: settings, local usage history, snapshot for popup. Never leaves browser.
- `notifications` (optional, requested only on opt-in): limit/reset alerts.
- Host `https://claude.ai/*` (content script): draw the usage UI; read usage
  responses, the open chat and current draft (to count tokens), and the
  `lastActiveOrg` cookie (to ask for the right account's usage). Processed on
  the device, on that site only. Chat text is never saved by the extension.
- Remote code: No. All JS is packaged; the tokenizer is a packaged web-accessible resource loaded locally.
- Data use: nothing is sent to the developer or third parties, and nothing is
  sold. Answer the dashboard's data questions from PRIVACY.md, including the
  on-device handling of chat text above.

## Reviewer notes
Needs a signed-in claude.ai account; no Claude Counter account exists. Open
any chat: the counter appears by the message box and the popup fills in. An
account that reports no limits shows a "no limits" message by design.

## Pre-submit checklist
- [ ] Version bump + changelog, build.sh, SHA256SUMS verified
- [ ] Load-unpacked smoke in Chrome: popup, badge, composer UI, lazy tokenizer, floating fallback
- [ ] Screenshots current, no real account data, no Anthropic branding
- [ ] Privacy Practices tab matches PRIVACY.md; sponsored slot disclosed as disabled (enable only with disclosure update)
- [ ] Support email + privacy URL reachable
