# Chrome Web Store listing pack (prep only, not submitted)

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

## Copy

- **Name:** Claude Counter
- **Summary** (132 characters max; same text as `extensionDescription` in
  `_locales/en/messages.json`, so change both together):

  > See your Claude usage limits on claude.ai: session and weekly bars, reset times, messages left, token count, and cache timer.

- **Description:** `description.txt`
- **Support email:** claudecounter@pauljones0.uk
- **Support URL:** https://github.com/pauljones0/claude-counter/issues
- **Privacy policy:** `PRIVACY.md`, published at a stable public URL first

## Images: not ready to upload

Icon: `icons/icon128.png` (128x128) is ready. Every file in
`store/chrome/assets/` is an old draft and must be replaced by following
[`docs/SCREENSHOT_SHOTLIST.md`](../../docs/SCREENSHOT_SHOTLIST.md).

| File | Problem |
|---|---|
| `screenshot-1` | Popup render with demo data, not a browser capture |
| `screenshot-2` | Mock of claude.ai; its reset clocks disagree with screenshot 1 |
| `screenshot-3` | Welcome page, not the product in use |
| `screenshot-4` | Same view as 1; says "Settings stay local" with Settings closed |
| `screenshot-5` | Same view as 3 |
| `promo-small`, `promo-marquee` | Icon and name only, no product UI |

## Single purpose

Show Claude usage limits, pace, and token/context estimates inside
claude.ai and the toolbar popup.

## Permission justifications

- **`storage`:** saves settings, the latest usage reading, and local usage
  history. The extension does not send them anywhere.
- **`notifications`** (optional, requested only when an alert is turned
  on): limit and reset alerts.
- **Host access, `https://claude.ai/*`:** draws the usage UI. Reads usage
  responses, the open chat, and the current draft to count tokens, and the
  `lastActiveOrg` cookie to pick the right account. Requests go to
  claude.ai only.
- **Remote code:** none. All scripts, including the tokenizer, ship in the
  package.

## Data use answers

- Nothing is sent to the developer or any third party. No sale, no ads, no
  analytics.
- Handled on the device: chat and draft text (in memory only), usage
  numbers, account and chat IDs, and project names. Do not describe this
  as "accesses no user data". Read the form's current definitions before
  answering, and match `PRIVACY.md`.
- Sponsored slot: disabled in code. Turning it on needs updated copy here,
  in README, and in the changelog first.

## Reviewer notes
Needs a signed-in claude.ai account; no Claude Counter account exists. Open
any chat: the counter appears by the message box and the popup fills in. An
account that reports no limits shows a "no limits" message by design.

## Pre-submit checklist

- [ ] Version bumped, changelog updated, `build.sh` run, SHA256SUMS checked
- [ ] Unzipped package loaded in Chrome: popup, badge, bars on claude.ai,
      token count, floating fallback
- [ ] All seven images replaced and the shot list's final checks passed
- [ ] Privacy answers match `PRIVACY.md`; its public URL loads
- [ ] Test message to the support email arrives
