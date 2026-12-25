# Contributing

Thanks for helping. Small, focused pull requests are easiest to merge.

## Setup

No runtime dependencies and no build step for development. ESLint (with
its own `@eslint/js` rules) is the only dev tool; if you install it, use
`npm ci --ignore-scripts` so no install scripts run:

1. Clone the repo.
2. **Chrome/Edge:** `bash build.sh chrome`, unzip the package, then
   `chrome://extensions` → Developer mode → Load unpacked → pick the
   unzipped folder. (Repo-root `manifest.json` is the Firefox one.)
3. **Firefox:** `about:debugging` → This Firefox → Load Temporary
   Add-on → pick `manifest.json`.

## Before you open a PR

```bash
npm test                        # unit + DOM-shim + security-guard tests
npm run lint                    # ESLint flat config (if installed)
bash build.sh                   # packages + content verification + SHA256SUMS
npm run smoke                   # optional: use the built package in headless Chrome
npm run smoke:firefox           # optional: the same in headless Firefox (needs openssl)
npm run coverage                # optional, Node 22.8+: coverage, total and per-file minimums
```

CI runs the same checks plus syntax, shellcheck and manifest validation,
Mozilla's addons-linter, `npm test` on macOS, and a build on a second
Ubuntu/Python version whose checksums must match. `build.sh` warns when the
local zlib would give other checksums than the published ones. The packages are then used in four pinned
browsers: current Chrome and Firefox, and the oldest version each manifest
supports (`scripts/fetch-browser.sh`; update those pins by hand). Coverage
counts all of `src/` except the vendored tokenizer, and `companion/`; load
sources in tests with `runSource()` so they are measured.

## Releasing

Pushing a `vX.Y.Z` tag triggers `.github/workflows/release.yml`: it
runs the whole Test workflow, verifies the tag is on `main` and matches all
manifests/`package.json`/CHANGELOG, rebuilds the Chrome `.zip` and Firefox
`.xpi`, checks they are byte-identical to the tested ones, and creates a GitHub Release with both packages, `SHA256SUMS.txt`
and a provenance attestation (`gh attestation verify <file> --repo
pauljones0/claude-counter`). Published files are never replaced: a re-run
that builds different bytes fails. It does not
publish to the Chrome Web Store or Firefox AMO — store submission is
manual, using the release artifacts.

The notes come from the version's CHANGELOG section; the release fails if
it is empty, if its heading has no date, or if `[Unreleased]` still has
entries.

```bash
scripts/bump-version.sh X.Y.Z
git commit -am "vX.Y.Z: ..."
git tag vX.Y.Z
git push origin main vX.Y.Z
```

Release a new version number, never `v0.5.0` or `v0.6.0`: those changelog
sections are old milestones, and tagging one would publish the wrong notes.
The next release is the section at the top marked `Unreleased`; the script
fills in its date.

After a release, run `scripts/bump-version.sh --next X.Y.Z` with the next
version and commit it. It turns the empty `[Unreleased]` section into
`[X.Y.Z] - Unreleased`, where new entries go, and builds from source then
report a different version from the published one.

## Guidelines

- Keep the privacy story intact: no new network requests, no tracking,
  no remote code. New permissions need a strong reason and a README +
  PRIVACY.md update in the same PR.
- Pure logic goes in the matching `src/shared/` module with a test
  (load order: core -> usage -> i18n -> analytics -> advanced -> reliability
  -> storage -> transfer -> events; `i18n-extension.js` follows i18n outside claude.ai pages;
  see ARCHITECTURE.md). DOM work stays in
  `src/content/ui.js`; storage merge semantics belong in
  `src/shared/storage.js`, never inline at a call site.
- Docs and store copy describe what the code does today. Label estimates
  as estimates, and update `store/*/description.txt`, `store/locales/`, and README together.
- Never mock up claude.ai in an image. Real captures follow
  `docs/SCREENSHOT_SHOTLIST.md`; `node scripts/screenshots.mjs` only
  renders popup and welcome drafts with demo data into `dist/` (add
  `--readme` to refresh `screenshot.png`).
- Match the existing style: tabs, `cc-` prefixed classes, comments that
  explain why.
- Original code only — do not copy code from other extensions.
- Credit upstream (she_llac) stays prominent; this is a fork.
