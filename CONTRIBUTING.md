# Contributing

Thanks for helping. Small, focused pull requests are easiest to merge.

## Setup

No dependencies and no build step for development:

1. Clone the repo.
2. **Chrome/Edge:** `chrome://extensions` → Developer mode → Load
   unpacked → pick the repo folder (rename `manifest_chrome.json` to
   `manifest.json` first, or load a `bash build.sh chrome` package).
3. **Firefox:** `about:debugging` → This Firefox → Load Temporary
   Add-on → pick `manifest.json`.

## Before you open a PR

```bash
node --test "test/*.test.mjs"   # unit tests for shared helpers
bash build.sh                   # both store packages build cleanly
```

CI runs the same checks plus syntax and manifest validation.

## Guidelines

- Keep the privacy story intact: no new network requests, no tracking,
  no remote code. New permissions need a strong reason and a README +
  PRIVACY.md update in the same PR.
- Pure logic goes in `src/shared/usage.js` with a test; DOM work stays
  in `src/content/ui.js`; popup/background stay thin.
- Match the existing style: tabs, `cc-` prefixed classes, comments that
  explain why.
- Original code only — do not copy code from other extensions.
- Credit upstream (she_llac) stays prominent; this is a fork.
