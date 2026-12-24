#!/usr/bin/env bash
# build.sh — Package Claude Counter for Chrome/Edge (.zip) and Firefox AMO (.xpi)
#
# Usage:
#   ./build.sh          Build both Chrome and Firefox packages
#   ./build.sh chrome   Build Chrome package only
#   ./build.sh edge     Same as chrome: Edge Add-ons takes the same .zip
#   ./build.sh firefox  Build Firefox package only
#
# Output:
#   dist/claude-counter-<version>-chrome.zip
#   dist/claude-counter-<version>-firefox.xpi

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# Read version from the shared manifest
VERSION=$(grep -o '"version": *"[^"]*"' manifest.json | head -1 | grep -o '"[^"]*"$' | tr -d '"')

if [ -z "$VERSION" ]; then
  echo "Error: Could not read version from manifest.json"
  exit 1
fi

echo "Building Claude Counter v${VERSION}"

DIST_DIR="dist"
mkdir -p "$DIST_DIR"

# Files common to both builds
COMMON_FILES=(
  icons/icon.png
  icons/icon128.png
  icons/icon16.png
  icons/icon256.png
  icons/icon32.png
  icons/icon48.png
  icons/icon96.png
  src/content/bridge-client.js
  src/content/constants.js
  src/content/dom-watch.js
  src/content/early-bridge.js
  src/content/main.js
  src/content/tokenizer-loader.js
  src/content/tokens.js
  src/content/ui-floating.js
  src/content/ui.js
  src/background.js
  src/injected/bridge.js
  src/popup/popup.css
  src/popup/popup.html
  src/popup/popup.js
  src/shared/core.js
  src/shared/usage.js
  src/shared/i18n.js
  src/shared/analytics.js
  src/shared/advanced.js
  src/shared/reliability.js
  src/shared/storage.js
  src/shared/events.js
  src/welcome/welcome.css
  src/welcome/welcome.html
  src/welcome/welcome.js
  _locales/en/messages.json
  _locales/ja/messages.json
  _locales/pt/messages.json
  _locales/es/messages.json
  _locales/fr/messages.json
  _locales/de/messages.json
  src/styles.css
  src/vendor/o200k_base.js
  LICENSE
)

# Create a zip archive with forward-slash paths (required by Firefox addon linter).
# Uses zip if available, otherwise falls back to Python (cross-platform).
# PowerShell's Compress-Archive writes backslash paths on Windows, which Firefox rejects.
create_archive() {
  local staging_dir="$1"
  local output_path="$2"
  # Reproducible archives: normalize mtimes so SHA256SUMS attests
  # content, not build time.
  find "$staging_dir" -exec touch -t 202001010000 {} +

  if command -v zip &>/dev/null; then
    (cd "$staging_dir" && find . -type f | LC_ALL=C sort | zip -X -q "$(cd "$SCRIPT_DIR" && pwd)/$output_path" -@)
  else
    # Cross-platform fallback using Python's zipfile (guarantees forward slashes)
    python3 -c "
import zipfile, os, sys
staging = sys.argv[1]
output = sys.argv[2]
with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(staging):
        dirs.sort()
        for f in sorted(files):
            abs_path = os.path.join(root, f)
            arc_name = os.path.relpath(abs_path, staging).replace(os.sep, '/')
            zf.write(abs_path, arc_name)
" "$staging_dir" "$SCRIPT_DIR/$output_path"
  fi
}

build_chrome() {
  local OUT="${DIST_DIR}/claude-counter-${VERSION}-chrome.zip"
  local STAGING="${DIST_DIR}/_chrome_staging"

  echo "  Packaging Chrome extension..."
  rm -rf "$STAGING"
  mkdir -p "$STAGING"

  for f in "${COMMON_FILES[@]}"; do
    mkdir -p "$STAGING/$(dirname "$f")"
    cp "$f" "$STAGING/$f"
  done

  # Chrome lists pt_BR and pt_PT as supported locales, not plain pt, and
  # ignores unsupported ones. Ship the one translation under both names.
  for loc in pt_BR pt_PT; do
    mkdir -p "$STAGING/_locales/$loc"
    cp _locales/pt/messages.json "$STAGING/_locales/$loc/messages.json"
  done

  # Use Chrome-specific manifest (no gecko settings)
  cp manifest_chrome.json "$STAGING/manifest.json"

  rm -f "$OUT"
  create_archive "$STAGING" "$OUT"

  rm -rf "$STAGING"
  BUILT+=("$OUT")
  echo "  -> $OUT"
}

build_firefox() {
  local OUT="${DIST_DIR}/claude-counter-${VERSION}-firefox.xpi"
  local STAGING="${DIST_DIR}/_firefox_staging"

  echo "  Packaging Firefox extension..."
  rm -rf "$STAGING"
  mkdir -p "$STAGING"

  for f in "${COMMON_FILES[@]}"; do
    mkdir -p "$STAGING/$(dirname "$f")"
    cp "$f" "$STAGING/$f"
  done

  # Use Firefox-specific manifest (with gecko settings)
  cp manifest_firefox.json "$STAGING/manifest.json"

  # Firefox .xpi is just a zip with a different extension
  rm -f "$OUT"
  create_archive "$STAGING" "$OUT"

  rm -rf "$STAGING"
  BUILT+=("$OUT")
  echo "  -> $OUT"
}

TARGET="${1:-all}"
BUILT=() # archives from this run; leftovers in dist/ are never attested

case "$TARGET" in
  chrome|edge)
    build_chrome
    ;;
  firefox)
    build_firefox
    ;;
  all)
    build_chrome
    build_firefox
    ;;
  *)
    echo "Usage: $0 [chrome|edge|firefox|all]"
    exit 1
    ;;
esac

# Verify each archive contains every file its manifest references
# (content scripts, web-accessible resources, icons, popup, background),
# then emit SHA256SUMS.txt for whatever was built.
verify_archive() {
  local archive="$1"
  python3 - "$archive" <<'PY'
import json, os, sys, zipfile
archive = sys.argv[1]
with zipfile.ZipFile(archive) as zf:
    names = set(zf.namelist())
    manifest = json.loads(zf.read("manifest.json"))
    popup_html = zf.read(manifest["action"]["default_popup"]).decode()
refs = list(manifest.get("icons", {}).values())
refs.append(manifest["action"]["default_popup"])
bg = manifest.get("background", {})
refs += bg.get("scripts", []) + ([bg["service_worker"]] if "service_worker" in bg else [])
for cs in manifest.get("content_scripts", []):
    refs += cs.get("js", []) + cs.get("css", [])
for war in manifest.get("web_accessible_resources", []):
    refs += war.get("resources", [])
# Beyond manifest refs: locales, welcome page, popup subresources.
for loc in sorted(os.listdir("_locales")):
    refs.append(f"_locales/{loc}/messages.json")
refs += ["src/welcome/welcome.html", "src/welcome/welcome.js", "src/welcome/welcome.css"]
import re
popup = popup_html
for src in re.findall(r'<script src="([^"]+)"', popup):
    refs.append("src/popup/" + src if not src.startswith("../") else "src/" + src[3:])
missing = [r for r in refs if r not in names]
if missing:
    sys.exit(f"{archive}: manifest references missing from package: {missing}")
print(f"  verified {archive}: {len(names)} files, all {len(refs)} manifest refs present")
PY
}

CHECKSUMS="${DIST_DIR}/SHA256SUMS.txt"
: > "$CHECKSUMS"
for archive in "${BUILT[@]}"; do
  verify_archive "$archive"
  if command -v sha256sum &>/dev/null; then
    (cd "$DIST_DIR" && sha256sum "$(basename "$archive")") >> "$CHECKSUMS"
  else
    (cd "$DIST_DIR" && shasum -a 256 "$(basename "$archive")") >> "$CHECKSUMS"
  fi
done
echo "  -> $CHECKSUMS"
cat "$CHECKSUMS"

echo "Done!"
