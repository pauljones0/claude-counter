# Chrome Web Store listing pack (prep only, not submitted)

Independent tool, not affiliated with Anthropic. Do not use Anthropic logos.
Edge: [store/edge/LISTING.md](../edge/LISTING.md).
Firefox: [store/firefox/LISTING.md](../firefox/LISTING.md).

## Summary (<=132 chars)
See your Claude usage limits on claude.ai: session and weekly bars, reset times, messages left, token count, and cache timer.

Not typed into the dashboard: it comes from `extensionDescription` in
`_locales/*/messages.json`. Edit it there, then update this copy, the
Firefox pack, and `package.json`.

## Listing fields
- Name: Claude Counter
- Description: paste `description.txt` (plain text, no Markdown)
- Category: Productivity / Tools
- Language: English. The package also localizes the name and summary in
  German, French, Spanish, Portuguese (pt_BR, pt_PT), and Japanese.
- Homepage: https://github.com/pauljones0/claude-counter
- Support URL: https://github.com/pauljones0/claude-counter/issues
- Support email: claudecounter@pauljones0.uk
- Privacy policy: https://github.com/pauljones0/claude-counter/blob/main/PRIVACY.md
- Mature content: no

Keep the copy natural. Google's spam FAQ advises fewer than five uses of
any one keyword, and no lists of brands or competing products.

## Images

- **Icon:** `icons/icon128.png` (128x128) is ready.
- **Screenshots and promo tiles:** none yet. The old drafts were deleted
  because they included a mock of claude.ai, repeated views, and tiles with
  no product UI. Capture five screenshots and two tiles by following
  [`docs/SCREENSHOT_SHOTLIST.md`](../../docs/SCREENSHOT_SHOTLIST.md), and
  save them in `store/chrome/assets/`.

## Single purpose

Show Claude usage limits, pace, and token/context estimates inside
claude.ai and the toolbar popup.

## Permission justifications

- **`storage`:** saves settings, the latest usage reading, and local usage
  history. The extension does not send them anywhere.
- **`notifications`** (optional): limit and reset alerts. Requested only
  when an alert is turned on, or a backup with alerts on is imported.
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
- No ads or sponsored content are shown in the extension.

## Reviewer notes
Needs a signed-in claude.ai account; no Claude Counter account exists. Open
any chat: the counter appears by the message box and the popup fills in. An
account that reports no limits shows a "no limits" message by design.
`src/vendor/o200k_base.js` is an unmodified, minified copy of a published
npm file; its version, URL, and checksum are in `THIRD_PARTY_NOTICES.md`.

## Pre-submit checklist

- [ ] Version bumped, changelog updated, `build.sh` run, SHA256SUMS checked
- [ ] Unzipped package loaded in Chrome: popup, badge, bars on claude.ai,
      token count, floating fallback
- [ ] All seven images captured and the shot list's final checks passed
- [ ] The privacy policy URL shows the same text as this release's
      `PRIVACY.md`, and the privacy answers match it
- [ ] README's "Published versions are older" note updated or removed
- [ ] Test message to the support email arrives
