# Chrome Web Store listing pack (prep only — not submitted)

Independent tool, not affiliated with Anthropic. Do not use Anthropic logos.

## Assets (store/chrome/assets/)
- icon128: `icons/icon128.png` (128x128)
- Screenshots 1280x800 x5: limits / pace+history / attribution / settings / privacy (demo fixture data, labelled)
- Small promo tile 440x280, marquee 1400x560
- Regenerate screenshots after UI changes; verify dimensions before upload.

## Summary (<=132 chars)
Shows messages left, session/weekly usage bars, token count, and cache timer on claude.ai. Local only.

## Single purpose
Show Claude usage limits, pace, and token/context estimates inside claude.ai and the toolbar popup.

## Permission justifications
- `storage`: settings, local usage history, snapshot for popup. Never leaves browser.
- `notifications` (optional, requested only on opt-in): limit/reset alerts.
- Host `https://claude.ai/*` (content script): inject usage UI, read usage responses on that site only.
- No remote code: all JS packaged; tokenizer is a packaged web-accessible resource loaded locally.
- Data use: no collection, no sale, no third-party transfer. Privacy policy: PRIVACY.md (publish at a stable URL before submitting).

## Pre-submit checklist
- [ ] Version bump + changelog, build.sh, SHA256SUMS verified
- [ ] Load-unpacked smoke in Chrome: popup, badge, composer UI, lazy tokenizer, floating fallback
- [ ] Screenshots current, no real account data, no Anthropic branding
- [ ] Privacy Practices tab matches PRIVACY.md; sponsored slot disclosed as disabled (enable only with disclosure update)
- [ ] Support email + privacy URL reachable
