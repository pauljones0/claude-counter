#!/usr/bin/env bash
# bump-version.sh — Sync a new version across every place it lives:
# the three manifests, package.json, package-lock.json, companion/lib.mjs, and the
# CHANGELOG ([Unreleased], or an open "[X.Y.Z] - Unreleased" section, becomes
# [X.Y.Z] - <date>).
#
# Usage: scripts/bump-version.sh 0.5.0
# Does not commit, tag, or publish anything.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

VERSION="${1:-}"
if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Usage: $0 <MAJOR.MINOR.PATCH>" >&2
  exit 1
fi

python3 - "$VERSION" <<'PY'
import json, re, sys
from datetime import date

version = sys.argv[1]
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
open_heading = f"## [{version}] - Unreleased\n"
if open_heading in changelog:
    fresh = "" if "## [Unreleased]" in changelog else "## [Unreleased]\n\n"
    pending["CHANGELOG.md"] = changelog.replace(
        open_heading, f"{fresh}## [{version}] - {date.today().isoformat()}\n", 1)
    notes.append(f"CHANGELOG.md: [{version}] dated today")
elif f"## [{version}]" in changelog:
    notes.append("CHANGELOG.md: entry already present, left as-is")
elif "## [Unreleased]" in changelog:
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
