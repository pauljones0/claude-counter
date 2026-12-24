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
  src/popup/details-text.js
  src/popup/popup.css
  src/popup/popup.html
  src/popup/popup.js
  src/shared/core.js
  src/shared/usage.js
  src/shared/i18n.js
  src/shared/i18n-extension.js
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
  THIRD_PARTY_NOTICES.md
)

# Write a reproducible archive straight from the working tree. Everything
# that varies between machines is pinned: entry order (byte-sorted),
# timestamps, permissions (so umask cannot leak in), host OS and
# compression level. There is one writer on purpose: Info-ZIP and Python
# compress differently, so a fallback would change SHA256SUMS.
# (A Python linked against a different zlib may still compress differently.)
create_archive() {
  local manifest="$1"
  local output_path="$2"
  rm -f "$output_path"
  python3 - "$manifest" "$output_path" "${COMMON_FILES[@]}" <<'PY'
import sys, zipfile
manifest, output, *files = sys.argv[1:]
entries = {name: name for name in files}
if len(entries) != len(files):
    sys.exit("build.sh: duplicate entry in COMMON_FILES")
entries["manifest.json"] = manifest
if manifest == "manifest_chrome.json":
    for loc in ("pt_BR", "pt_PT"):
        entries[f"_locales/{loc}/messages.json"] = "_locales/pt/messages.json"
with zipfile.ZipFile(output, "w") as zf:
    for name in sorted(entries):
        info = zipfile.ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
        info.create_system = 3  # Unix, even when built on Windows
        info.external_attr = 0o100644 << 16
        info.compress_type = zipfile.ZIP_DEFLATED
        with open(entries[name], "rb") as f:
            zf.writestr(info, f.read(), compresslevel=9)
PY
}

BUILT=()

build_chrome() {
  local OUT="${DIST_DIR}/claude-counter-${VERSION}-chrome.zip"
  echo "  Packaging Chrome extension..."
  # Chrome-specific manifest (service worker, no gecko settings)
  create_archive manifest_chrome.json "$OUT"
  BUILT+=("$OUT")
  echo "  -> $OUT"
}

build_firefox() {
  # Firefox .xpi is just a zip with a different extension
  local OUT="${DIST_DIR}/claude-counter-${VERSION}-firefox.xpi"
  echo "  Packaging Firefox extension..."
  create_archive manifest_firefox.json "$OUT"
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
# Chrome has no plain "pt" locale; its package needs both regional copies.
if "browser_specific_settings" not in manifest:
    refs += [f"_locales/{loc}/messages.json" for loc in ("pt_BR", "pt_PT")]
refs += ["LICENSE", "THIRD_PARTY_NOTICES.md"]
refs += ["src/welcome/welcome.html", "src/welcome/welcome.js", "src/welcome/welcome.css"]
import re
popup = popup_html
for src in re.findall(r'<script src="([^"]+)"', popup):
    refs.append("src/popup/" + src if not src.startswith("../") else "src/" + src[3:])
missing = [r for r in refs if r not in names]
if missing:
    sys.exit(f"{archive}: required files missing from package: {missing}")
print(f"  verified {archive}: {len(names)} files, all {len(refs)} required refs present")
PY
}

CHECKSUMS="${DIST_DIR}/SHA256SUMS.txt"
: > "$CHECKSUMS"
# Only what this run built: a leftover archive must not be re-attested.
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
