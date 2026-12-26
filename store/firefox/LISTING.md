# Firefox Add-ons (AMO) listing pack

Upload `dist/claude-counter-<version>-firefox.xpi`. Submitting is a manual
step; nothing in this repository publishes to AMO.

The listing is live and still describes 0.4.2 (checked 2026-12-24). When
uploading a newer version, replace its summary, description, privacy
policy, and image too. The old text says cache reads are free and that the
bars beat Claude's own usage page; both claims were withdrawn.

## Summary (<=250 chars)
See your Claude usage limits on claude.ai: session and weekly bars, reset times, messages left, token count, and cache timer.

## Listing fields
- Name: Claude Counter
- Description: paste `description.txt`. AMO supports bold, italics, links,
  and lists, but not Markdown headings.
- Other languages: run `node scripts/amo-descriptions.mjs`, then paste
  `dist/amo/description.*.txt` as they are. The script takes the shared
  texts in `store/locales/`, makes the headings bold, and adds the translated
  background-page line. Do not paste from `store/locales/` directly.
- Categories: Alerts & Updates. The live listing also has Web Development
  and Tabs; drop them, since the add-on does neither.
- Tags (AMO offers a fixed list): `chat`, `privacy`. Skip loosely related
  ones such as `word counter`.
- Homepage: https://github.com/pauljones0/claude-counter
- Support site: https://github.com/pauljones0/claude-counter/issues
- Support email: claudecounter@pauljones0.uk
- Privacy policy: paste the text of `PRIVACY.md`
- License: MIT

## Images
Use the five screenshots from
[`docs/SCREENSHOT_SHOTLIST.md`](../../docs/SCREENSHOT_SHOTLIST.md), in
order, each with its caption in AMO's caption field. Chrome captures show
Chrome's toolbar, so retake them in Firefox and save them in
`store/firefox/assets/`, under the same file names. AMO does not use the
promo tiles.

## Data collection and permissions
- `data_collection_permissions: none`: nothing leaves the browser except
  requests to claude.ai itself.
- `storage`: saves settings, the latest usage reading, and up to 90 days of
  usage history on the device.
- `https://claude.ai/*`: draws the counter. Reads usage numbers, the open
  chat and the draft to count tokens, and the `lastActiveOrg` cookie to
  pick the right account.
- `notifications` (optional): limit and reset alerts. Requested only when
  an alert is turned on, or a backup with alerts on is imported.

## Compatibility
- `strict_min_version` 142.0: the first release where both desktop and
  Android Firefox understand `data_collection_permissions`.
- Desktop only. The manifest has no `gecko_android` key; add it only after
  testing on a real Android device.

## Reviewer notes
- No build step or minification of our own code: `build.sh` copies files.
- `src/vendor/o200k_base.js` is the one third-party bundle: the unmodified,
  minified `dist/o200k_base.js` from `gpt-tokenizer` 2.8.1 (MIT).
  SHA-256 `5a15785de2e276c283545b7c86924f656c77d50566e0e7366532199bc4af126f`,
  same as https://unpkg.com/gpt-tokenizer@2.8.1/dist/o200k_base.js
- Testing needs a signed-in claude.ai account; there is no Claude Counter
  account. Open any chat: usage bars appear under the message box, and the
  token count and download icon appear at the top of the chat.
- The download icon is on by default. On click it asks
  claude.ai for the open chat again and saves it as a Markdown file on the
  device. Nothing is uploaded.
- The add-on reads one claude.ai cookie, `lastActiveOrg` (an account ID), to
  ask claude.ai for the right account's usage. It uses no `cookies`
  permission: it finds that one in `document.cookie` and ignores the rest.
- No ads or sponsored content.

## Pre-submit checklist
- [ ] Version bump + changelog, build.sh, SHA256SUMS verified
- [ ] Temporary add-on smoke in Firefox: popup, badge, composer UI, alerts
- [ ] Summary, description, categories, and privacy policy replaced
- [ ] Screenshots current, no real account data, no Anthropic branding
- [ ] Reviewer notes pasted into the version's "Notes to Reviewer"
- [ ] README's "Published versions are older" note updated or removed
