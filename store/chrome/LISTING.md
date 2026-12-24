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
- Localized descriptions: pick each language in the dashboard and paste
  `store/locales/description.<de|fr|es|pt|ja>.txt` (`pt` for both
  Portuguese entries). They are drafts: have a fluent speaker read each
  one before it goes live.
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
- Chrome's user data FAQ requires disclosure "even when data is processed
  or stored locally", so do not leave every box empty or say the extension
  "accesses no user data".

Proposed answers. The form's wording can change, so read its current
definitions first, and match `PRIVACY.md`:

| Data type | Answer | Why |
|---|---|---|
| Website content | Yes | Open chat and draft text, in memory only; project names |
| Personal communications | Yes | The open chat is a message thread |
| Personally identifiable information | Yes | Claude account ID codes are saved on the device |
| Financial and payment information | Yes | Plan name, credits, and API spending, when the account reports them |
| User activity | Yes | Usage history, up to 90 days, on the device |
| Authentication information | No | Uses the existing login; reads only `lastActiveOrg`, not the session cookie |
| Health, location, web history | No | Never read |

Certifications: data is not sold or passed to third parties, not used for
anything beyond the single purpose, and not used for credit or lending.
All three are true of the current code.

- No ads or sponsored content are shown in the extension.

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
- [ ] Owner has added Chrome's Limited Use statement to `PRIVACY.md` (the
      user data FAQ asks for it on the homepage or one click away)
- [ ] Test message to the support email arrives
