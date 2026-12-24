# Firefox Add-ons (AMO) listing pack

Upload `dist/claude-counter-<version>-firefox.xpi`. Submitting is a manual
step; nothing in this repository publishes to AMO.

## Summary (<=250 chars)
See your Claude usage limits on claude.ai: session and weekly bars, reset times, messages left, token count, and cache timer.

## Listing fields
- Description: paste `description.txt`. AMO supports bold, italics, links,
  and lists, but not Markdown headings.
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
- `strict_min_version` 142.0: the first release where both desktop and
  Android Firefox understand `data_collection_permissions`.
- `data_collection_permissions: none`: nothing leaves the browser except
  requests to claude.ai itself.
- Desktop only. The manifest has no `gecko_android` key; add it only after
  testing on a real Android device.

## Reviewer notes
- No build step or minification of our own code: `build.sh` copies files.
- `src/vendor/o200k_base.js` is the one third-party bundle: the
  `gpt-tokenizer` o200k_base build (MIT, see THIRD_PARTY_NOTICES.md).
- Testing needs a signed-in claude.ai account.

## Pre-submit checklist
- [ ] Version bump + changelog, build.sh, SHA256SUMS verified
- [ ] Temporary add-on smoke in Firefox: popup, badge, composer UI, alerts
- [ ] Screenshots current, no real account data, no Anthropic branding
