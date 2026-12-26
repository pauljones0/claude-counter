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
- Description: paste `description.txt` (plain text, no Markdown). Other
  languages: `store/locales/description.*.txt`; use `pt` for both pt_BR and
  pt_PT.
- Category: Productivity / Tools
- Language: English. The package also localizes the name and summary in
  German, French, Spanish, Portuguese (pt_BR, pt_PT), and Japanese.
- Homepage: https://github.com/pauljones0/claude-counter
- Support URL: https://github.com/pauljones0/claude-counter/issues
- Support email: claudecounter@pauljones0.uk
- Privacy policy: https://github.com/pauljones0/claude-counter/blob/main/PRIVACY.md
- Mature content: no

Keep the copy natural. Google's
[spam FAQ](https://developer.chrome.com/docs/webstore/program-policies/spam-faq)
advises against repeating a word more than five times in the description
unless its use is critical, and against long lists of brands. It names no
exemption for product names or URLs. In `description.txt`, "Claude" as a word
appears only in the first line and the product name; the other matches are the
site address, the source link, and the support email. Keep it that way;
`test/distribution.test.mjs` fails above five uses of "Claude" or "usage",
links included.

## Images

- **Icon:** `icons/icon128.png` (128x128) is ready.
- **Screenshots and promo tiles:** none yet. The old drafts were deleted
  because they included a mock of claude.ai, repeated views, and tiles with
  no product UI. Capture five screenshots and two tiles by following
  [`docs/SCREENSHOT_SHOTLIST.md`](../../docs/SCREENSHOT_SHOTLIST.md), and
  save them in `store/chrome/assets/`. Chrome requires only the icon and one
  screenshot, but lists extensions without a small tile after those with one.

## Single purpose

Help you keep track of your Claude usage and the chat you have open on
claude.ai: limits, pace, and token/context estimates on the page and in the
toolbar popup, with local copies of that data (usage history, or the open
chat as Markdown) when you ask for them.

## Permission justifications

- **`storage`:** saves settings, the latest usage reading, and local usage
  history. The extension does not send them anywhere.
- **`notifications`** (optional): limit and reset alerts. Requested only
  when an alert is turned on, or a backup with alerts on is imported.
- **Host access, `https://claude.ai/*`:** draws the usage UI. Reads usage
  responses, the open chat, and the current draft to count tokens, and the
  `lastActiveOrg` cookie to pick the right account. The download button
  saves the open chat as a Markdown file. Requests go to claude.ai only.
- **Remote code:** none. All scripts, including the tokenizer, ship in the
  package.

## Data use answers

- Nothing is sent to the developer or any third party. No sale, no ads, no
  analytics.
- Google counts data handled only on the device, so do not answer "accesses
  no user data".
- Suggested answers by category. Check each against the form's current
  names and definitions, and match `PRIVACY.md`:

  | Category | Answer | Why |
  |---|---|---|
  | Website content | Yes | Open chat, draft, and usage numbers on claude.ai |
  | Personal communications | Yes | Chat text is read, in memory only |
  | Personally identifiable information | Yes | Account and chat IDs, project names |
  | User activity | Yes | Reads claude.ai's own network responses; keeps usage history |
  | Financial and payment information | Yes, to be safe | Credits and API spending if the account has them; optional plan price |
  | Authentication information | No | Uses the existing login; reads only the `lastActiveOrg` cookie, an account ID |
  | Health, location, web history | No | Not read |

- Limited Use: Google requires a public statement on the homepage or one
  click from it. It is in `PRIVACY.md` under "Limited Use", linked from the
  README. Re-read it before certifying.
- No ads or sponsored content are shown in the extension.

## Reviewer notes
Needs a signed-in claude.ai account; no Claude Counter account exists. Open
any chat: usage bars appear under the message box, the token count and
download icon appear at the top of the chat, and the popup fills in. An
account that reports no limits shows a "no limits" message by design.
The download icon is on by default (Settings can hide it). On click it asks
claude.ai for the open chat again and saves it as a Markdown file through a
local blob URL. It needs no `downloads` permission, and the file is not
uploaded anywhere.
`src/vendor/o200k_base.js` is an unmodified, minified copy of a published
npm file; its version, URL, and checksum are in `THIRD_PARTY_NOTICES.md`.
No ads or sponsored content are shown. The source has an unused module for a
sponsored line, switched off by a constant (`SPONSORED.enabled: false` in
`src/shared/usage.js`). No setting or remote value can turn it on.

## Pre-submit checklist

- [ ] Version bumped, changelog updated, `build.sh` run, SHA256SUMS checked
- [ ] Unzipped package loaded in Chrome: popup, badge, bars on claude.ai,
      token count, floating fallback
- [ ] Five screenshots and any tiles made, and the shot list's final checks passed
- [ ] The privacy policy URL shows the same text as this release's
      `PRIVACY.md`, and the privacy answers match it
- [ ] README's "Published versions are older" note updated or removed
- [ ] Test message to the support email arrives
