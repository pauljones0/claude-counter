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

CI runs the same checks plus syntax, shellcheck and manifest validation
(`node scripts/check-manifests.mjs`), Mozilla's addons-linter, `npm test` on
macOS, and a build on a second Ubuntu/Python version whose checksums must
match. The macOS build must hold the same files, but may be compressed
differently (`scripts/compare-packages.mjs`). `build.sh` warns when the
local zlib would give other checksums than the published ones.

The packages are then used in four pinned browsers: current Chrome and
Firefox, and the oldest version each manifest supports
(`scripts/fetch-browser.sh`; update those pins by hand). On claude.ai they
get a stand-in page and API answers from `scripts/smoke-site.mjs`.

Coverage counts all of `src/` except the vendored tokenizer, and
`companion/`; load sources in tests with `runSource()` so they are measured.

## Releasing

1. Update the "Published versions are older" note near the top of
   `README.md`, all of it:
   - the date, the latest GitHub release (the version you are about to
     tag), and the Firefox Add-ons version;
   - the sentence on what older versions lack: it must name the last version
     it is true for ("Versions 0.4.3 and older have only ..."), never the
     one you are tagging;
   - the title and the advice to build from source: the new release has
     everything on the page, so point to it instead.

   Remove the note once nothing published is older.
2. Set the version and date the changelog section:

   ```bash
   scripts/bump-version.sh X.Y.Z
   ```

3. Check the result. This fails if a version field disagrees, or if the
   README note names an older GitHub release, says the new version lacks
   features, or still advises building from source:

   ```bash
   node scripts/check-versions.mjs --release X.Y.Z
   ```

4. Commit, tag, and push:

   ```bash
   git commit -am "vX.Y.Z: ..."
   git tag vX.Y.Z
   git push origin main vX.Y.Z
   ```

5. Open the next version, and commit that too:

   ```bash
   scripts/bump-version.sh --next X.Y.Z
   ```

   This turns the empty `[Unreleased]` section into `[X.Y.Z] - Unreleased`,
   where new entries go. Builds from source then report a different version
   from the published one.
6. Submit to the stores by hand, using the files from the GitHub Release and
   the checklists in `store/*/LISTING.md`. Nothing here publishes to a
   store. When a store version goes live, update the README note again.

**Which version to use:** the next release is the changelog section at the
top marked `Unreleased`. Never tag `v0.5.0` or `v0.6.0`: those sections are
old milestones, and a tag would publish the wrong notes.

**What the tag does:** `.github/workflows/release.yml`

- runs the whole Test workflow;
- checks that the tag is on `main` and matches every version field;
- takes the release notes from the version's CHANGELOG section, and fails if
  it is empty, has no date, or `[Unreleased]` still has entries;
- rebuilds the Chrome `.zip` and Firefox `.xpi` and checks they are
  byte-identical to the tested ones;
- creates a GitHub Release with both packages, `SHA256SUMS.txt`, and a
  provenance attestation (`gh attestation verify <file> --repo
  pauljones0/claude-counter`).

Published files are never replaced: a re-run that builds different bytes
fails.

## Guidelines

- Keep the privacy story intact: no new network requests, no tracking,
  no remote code. New permissions need a strong reason and a README +
  PRIVACY.md update in the same PR.
- Pure logic goes in the matching `src/shared/` module with a test
  (load order: core -> usage -> i18n -> analytics -> advanced -> reliability
  -> storage -> transfer -> events; `i18n-extension.js` follows i18n outside
  claude.ai pages; see ARCHITECTURE.md).
- DOM work stays in `src/content/ui.js`; storage merge semantics belong in
  `src/shared/storage.js`, never inline at a call site.
- Docs and store copy describe what the code does today. Label estimates
  as estimates, and update `store/*/description.txt`, `store/locales/`, and
  README together.
- Never mock up claude.ai in an image. Real captures follow
  `docs/SCREENSHOT_SHOTLIST.md`; `node scripts/screenshots.mjs` only
  renders popup and welcome drafts with demo data into `dist/` (add
  `--readme` to refresh `screenshot.png`).
- Match the existing style: tabs, `cc-` prefixed classes, comments that
  explain why.
- Original code only — do not copy code from other extensions.
- Credit upstream (she_llac) stays prominent; this is a fork.
