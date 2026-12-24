# Firefox Add-ons (AMO) listing pack

Upload `dist/claude-counter-<version>-firefox.xpi`. Submitting is a manual
step; nothing in this repository publishes to AMO.

## Summary (<=250 chars)
See your Claude usage limits on claude.ai: session and weekly bars, reset times, messages left, token count, and cache timer.

## Listing fields
- Description: paste `description.txt`. AMO supports bold, italics, links,
  and lists, but not Markdown headings.
- Localized descriptions: `store/locales/description.<de|fr|es|pt|ja>.txt`,
  added per language on the listing page. Drafts: have a fluent speaker
  read each one first.
- Categories: Alerts & Updates, Web Development. The live listing also has
  Tabs; remove it, since the add-on does nothing with tabs.
- Homepage: https://github.com/pauljones0/claude-counter
- Support site: https://github.com/pauljones0/claude-counter/issues
- Support email: claudecounter@pauljones0.uk
- Privacy policy: paste PRIVACY.md
- License: MIT
- Tags (AMO offers a fixed list): `chat`, `privacy`. Skip loosely related
  ones such as `word counter`.

When uploading 0.6.0 or later, replace the old description too. The 0.4.2
text says cache reads are free and that the bars beat Claude's own usage
page; both claims were withdrawn (see CHANGELOG.md).

## Compatibility
- `strict_min_version` 142.0, the same as the published 0.4.2. Desktop
  Firefox has understood `data_collection_permissions` since 140, but
  Android only since 142, and Mozilla's linter warns about Android below
  that even for a desktop-only add-on.
- `data_collection_permissions: none`: nothing leaves the browser except
  requests to claude.ai itself.
- Desktop only. The manifest has no `gecko_android` key; add it only after
  testing on a real Android device.

## Reviewer notes
- No build step or minification of our own code: `build.sh` copies files.
- `src/vendor/o200k_base.js` is the one third-party bundle, and is
  minified: `gpt-tokenizer` 2.8.1 (MIT), byte for byte the published file.
  - Download: https://unpkg.com/gpt-tokenizer@2.8.1/dist/o200k_base.js
  - SHA-256: `5a15785de2e276c283545b7c86924f656c77d50566e0e7366532199bc4af126f`
  - Source: https://github.com/niieani/gpt-tokenizer
- The linter's one warning, `UNSAFE_VAR_ASSIGNMENT` in
  `src/content/tokenizer-loader.js`, is the `import()` that loads that
  packaged file through its extension URL. No remote code is loaded.
- Testing needs a signed-in claude.ai account.

## Screenshots
AMO takes the same 1280x800 files as Chrome, in this order, each with its
caption. The current files are old drafts; do not upload them until they
are replaced ([shot list](../../docs/SCREENSHOT_SHOTLIST.md)).

| File in `store/chrome/assets/` | Caption |
|---|---|
| `screenshot-1-1280x800.png` | Session and weekly limits, right under the message box. |
| `screenshot-2-1280x800.png` | About how many messages you have left, and when limits reset. |
| `screenshot-3-1280x800.png` | Up to 90 days of usage history, kept in your browser. |
| `screenshot-4-1280x800.png` | Choose what to show. Settings stay in your browser. |
| `screenshot-5-1280x800.png` | Light and dark, on the page and in the popup. |

AMO has no promo tiles.

## Pre-submit checklist
- [ ] `npx addons-linter@10.18.0 dist/*-firefox.xpi`: 0 errors, no new warnings
- [ ] Version bump + changelog, build.sh, SHA256SUMS verified
- [ ] Temporary add-on smoke in Firefox: popup, badge, composer UI, alerts
- [ ] Screenshots current, no real account data, no Anthropic branding
