#!/usr/bin/env bash
# build.sh — Package Claude Counter for Chrome/Edge (.zip) and Firefox AMO (.xpi)
#
# Usage:
#   ./build.sh          Build both Chrome and Firefox packages
#   ./build.sh chrome   Build Chrome package only
#   ./build.sh edge     Same as chrome: Edge Add-ons takes the same .zip
#   ./build.sh firefox  Build Firefox package only
#
# ALLOW_ZLIB_NG=1 builds with a Python that uses zlib-ng. The packages work,
# but their checksums cannot match the published ones.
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
  src/shared/transfer.js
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

# Write a reproducible archive straight from the working tree. Everything
# that varies between machines is pinned: entry order (byte-sorted),
# timestamps, permissions (so umask cannot leak in), host OS and
# compression level. There is one writer on purpose: Info-ZIP and Python
# compress differently, so a fallback would change SHA256SUMS.
# Classic zlib gives the same bytes across the releases we have compared;
# zlib-ng does not, so record the toolchain and refuse zlib-ng unless asked.
# Other zlib builds (vendor patches, hardware deflate) are caught by what
# they produce: a fixed input must compress to the known bytes.
RELEASE_PYTHON="3.13.18" # same pin as the workflows
python3 - "$RELEASE_PYTHON" <<'PY'
import hashlib, os, platform, sys, zlib
runtime = zlib.ZLIB_RUNTIME_VERSION
print(f"  toolchain: Python {platform.python_version()}, zlib {runtime}")
if "ng" in runtime or hasattr(zlib, "ZLIBNG_VERSION"):
    problem = "zlib-ng compresses differently; checksums will not match the published ones"
    if os.environ.get("ALLOW_ZLIB_NG") != "1":
        sys.exit(f"build.sh: {problem}. Use a Python with classic zlib, "
                 "or set ALLOW_ZLIB_NG=1 for a local build.")
    print(f"  warning: {problem}", file=sys.stderr)
else:
    probe = b"".join(b"%d,%x;" % (i * i, i * 7919 % 65521) for i in range(20000))
    deflate = zlib.compressobj(9, zlib.DEFLATED, -15)
    digest = hashlib.sha256(deflate.compress(probe) + deflate.flush()).hexdigest()
    if digest != "9500838b796b69138d2a8344dd0c062b7b8456996c5c4909c7af2145dbd54433":
        print("  warning: this zlib compresses differently from the release toolchain; "
              "checksums will not match the published ones", file=sys.stderr)
if platform.python_version() != sys.argv[1]:
    print(f"  note: releases are built with Python {sys.argv[1]}", file=sys.stderr)
PY
create_archive() {
  local manifest="$1"
  local output_path="$2"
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

# Verify an archive contains every file its manifest references (content
# scripts, web-accessible resources, icons, popup, background), every
# locale, and everything its HTML pages load, and that the manifest has
# the version in the archive's name.
verify_archive() {
  local archive="$1"
  python3 - "$archive" "$VERSION" <<'PY'
import json, os, posixpath, sys, zipfile
from html.parser import HTMLParser

class Subresources(HTMLParser):
    """Local files a page loads or links to."""
    def __init__(self):
        super().__init__()
        self.urls = []
    def handle_starttag(self, tag, attrs):
        self.urls += [v for k, v in attrs if k in ("src", "href") and v
                      and ":" not in v and not v.startswith("#")]

archive, version = sys.argv[1:]
with zipfile.ZipFile(archive) as zf:
    names = set(zf.namelist())
    manifest = json.loads(zf.read("manifest.json"))
    pages = {n: zf.read(n).decode() for n in names if n.endswith(".html")}
if manifest["version"] != version:
    sys.exit(f"{archive}: its manifest says version {manifest['version']}, but manifest.json says {version} "
             "(run scripts/bump-version.sh)")
refs = list(manifest.get("icons", {}).values())
refs.append(manifest["action"]["default_popup"])
refs += manifest["action"].get("default_icon", {}).values()
bg = manifest.get("background", {})
refs += bg.get("scripts", []) + ([bg["service_worker"]] if "service_worker" in bg else [])
for cs in manifest.get("content_scripts", []):
    refs += cs.get("js", []) + cs.get("css", [])
for war in manifest.get("web_accessible_resources", []):
    refs += war.get("resources", [])
refs += [f"_locales/{loc}/messages.json" for loc in sorted(os.listdir("_locales"))]
refs.append("src/welcome/welcome.html")  # opened by background.js, not the manifest
for page, html in sorted(pages.items()):
    parser = Subresources()
    parser.feed(html)
    refs += [posixpath.normpath(posixpath.join(posixpath.dirname(page), url.split("#")[0].split("?")[0]))
             for url in parser.urls]
missing = sorted({r for r in refs if r not in names})
if missing:
    sys.exit(f"{archive}: referenced files missing from package: {missing}")
print(f"  verified {posixpath.basename(archive)}: {len(names)} files, all {len(set(refs))} references present")
PY
}

BUILT=() # archives from this run; leftovers in dist/ are never attested

# Archives and checksums are staged, then renamed into place, so dist/
# never holds a truncated package or checksums for a different build.
package() {
  local manifest="$1" output_path="$2"
  local staged
  staged="${STAGE_DIR}/$(basename "$output_path")"
  create_archive "$manifest" "$staged"
  verify_archive "$staged"
  mv -f "$staged" "$output_path"
}

build_chrome() {
  local OUT="${DIST_DIR}/claude-counter-${VERSION}-chrome.zip"
  echo "  Packaging Chrome extension..."
  # Chrome-specific manifest (service worker, no gecko settings)
  package manifest_chrome.json "$OUT"
  BUILT+=("$OUT")
  echo "  -> $OUT"
}

build_firefox() {
  # Firefox .xpi is just a zip with a different extension
  local OUT="${DIST_DIR}/claude-counter-${VERSION}-firefox.xpi"
  echo "  Packaging Firefox extension..."
  package manifest_firefox.json "$OUT"
  BUILT+=("$OUT")
  echo "  -> $OUT"
}

TARGET="${1:-all}"
case "$TARGET" in
  chrome|edge|firefox|all) ;;
  *)
    echo "Usage: $0 [chrome|edge|firefox|all]" >&2
    exit 1
    ;;
esac

CHECKSUMS="${DIST_DIR}/SHA256SUMS.txt"
rm -f "$CHECKSUMS" # a failed build must not leave older checksums behind
STAGE_DIR="$(mktemp -d "${DIST_DIR}/.staging.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT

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
esac

# Only what this run built: a leftover archive must not be re-attested.
for archive in "${BUILT[@]}"; do
  if command -v sha256sum &>/dev/null; then
    (cd "$DIST_DIR" && sha256sum "$(basename "$archive")") >> "${STAGE_DIR}/SHA256SUMS.txt"
  else
    (cd "$DIST_DIR" && shasum -a 256 "$(basename "$archive")") >> "${STAGE_DIR}/SHA256SUMS.txt"
  fi
done
mv -f "${STAGE_DIR}/SHA256SUMS.txt" "$CHECKSUMS"
echo "  -> $CHECKSUMS"
cat "$CHECKSUMS"

echo "Done!"
