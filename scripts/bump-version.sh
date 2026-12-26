#!/usr/bin/env bash
# bump-version.sh — Sync a new version across every place it lives:
# the three manifests, package.json, package-lock.json, companion/lib.mjs, and the
# CHANGELOG ([Unreleased] becomes [X.Y.Z] - <date>).
#
# The userscript is left alone: it is a frozen 0.4.x fork.
#
# Usage: scripts/bump-version.sh X.Y.Z          to release that version
#        scripts/bump-version.sh --next X.Y.Z   after a release, to start the
#                                               next: its section stays "Unreleased"
# Does not commit, tag, or publish anything.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

NEXT=""
if [ "${1:-}" = "--next" ]; then
  NEXT=1
  shift
fi
VERSION="${1:-}"
if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Usage: $0 [--next] <MAJOR.MINOR.PATCH>" >&2
  exit 1
fi

python3 - "$VERSION" "$NEXT" <<'PY'
import json, re, sys
from datetime import date

version = sys.argv[1]
opening = bool(sys.argv[2])
# Work everything out first and write last: a missing pattern must not
# leave the tree half bumped.
pending = {}
notes = []

for name in ["manifest.json", "manifest_chrome.json", "manifest_firefox.json", "package.json"]:
    with open(name) as f:
        data = json.load(f)
    data["version"] = version
    pending[name] = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    notes.append(f"{name}: {version}")

# The lockfile repeats the version at the top level and for the root package.
with open("package-lock.json") as f:
    lock = json.load(f)
lock["version"] = lock["packages"][""]["version"] = version
pending["package-lock.json"] = json.dumps(lock, indent=2, ensure_ascii=False) + "\n"
notes.append(f"package-lock.json: {version}")

with open("companion/lib.mjs") as f:
    lib = f.read()
lib, n = re.subn(r"(serverInfo: \{ name: 'claude-counter', version: ')[^']+(' \})",
                 rf"\g<1>{version}\g<2>", lib)
if n != 1:
    sys.exit("companion/lib.mjs: version pattern not found exactly once")
pending["companion/lib.mjs"] = lib
notes.append(f"companion/lib.mjs: {version}")

with open("CHANGELOG.md") as f:
    changelog = f.read()
m = re.search(r"^## \[Unreleased\][^\n]*\n(.*?)(?=^## \[|\Z)", changelog, re.M | re.S)
# Sub-headings alone are not entries.
unreleased = bool(m) and any(line.strip() and not line.startswith("#")
                             for line in m.group(1).splitlines())
open_heading = f"## [{version}] - Unreleased\n"
if opening:
    still_open = re.search(r"^## \[\d[^\]]*\] - Unreleased$", changelog, re.M)
    if still_open:
        sys.exit(f"CHANGELOG.md: '{still_open.group()}' is still open; release it first")
    if f"## [{version}]" in changelog:
        sys.exit(f"CHANGELOG.md: [{version}] already exists; pick a new version")
    # Rename [Unreleased] rather than add below it, so one open section is left.
    changelog, n = re.subn(r"^## \[Unreleased\][^\n]*\n", lambda _: open_heading, changelog, count=1, flags=re.M)
    if not n:
        sys.exit("CHANGELOG.md: no [Unreleased] section to rename")
    pending["CHANGELOG.md"] = changelog
    notes.append(f"CHANGELOG.md: [Unreleased] -> [{version}] - Unreleased")
elif open_heading in changelog:
    fresh = "" if "## [Unreleased]" in changelog else "## [Unreleased]\n\n"
    pending["CHANGELOG.md"] = changelog.replace(open_heading, f"{fresh}## [{version}] - {date.today().isoformat()}\n", 1)
    notes.append(f"CHANGELOG.md: [{version}] dated today")
elif f"## [{version}]" in changelog:
    if unreleased:
        sys.exit(f"CHANGELOG.md: [{version}] already exists but [Unreleased] still has "
                 "entries; merge them by hand or pick a new version")
    notes.append("CHANGELOG.md: entry already present, left as-is")
elif m and not unreleased:
    sys.exit("CHANGELOG.md: [Unreleased] is empty, so there is nothing to release")
elif m:
    changelog = changelog.replace(
        "## [Unreleased]",
        f"## [Unreleased]\n\n## [{version}] - {date.today().isoformat()}", 1)
    pending["CHANGELOG.md"] = changelog
    notes.append(f"CHANGELOG.md: [Unreleased] -> [{version}]")
else:
    sys.exit("CHANGELOG.md: no [Unreleased] section to promote")

for name, text in pending.items():
    with open(name, "w") as f:
        f.write(text)
print("\n".join(notes))
PY

echo "Version $VERSION synced. Review the diff, run tests, then commit."
if [ -z "$NEXT" ]; then
  echo "Before tagging, update README's published-version note, then run:"
  echo "  node scripts/check-versions.mjs --release $VERSION"
fi
