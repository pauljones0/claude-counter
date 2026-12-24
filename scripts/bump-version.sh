#!/usr/bin/env bash
# bump-version.sh — Sync a new version across every place it lives:
# the three manifests, package.json, package-lock.json, companion/lib.mjs, and the
# CHANGELOG ([Unreleased] becomes [X.Y.Z] - <date>).
#
# Usage: scripts/bump-version.sh 0.5.0
# Refuses to run if X.Y.Z already has a CHANGELOG section while
# [Unreleased] has entries: those would ship without release notes.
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

# Check before writing anything, so a refusal leaves the tree untouched.
with open("CHANGELOG.md") as f:
    changelog = f.read()
pending = re.search(r"^## \[Unreleased\][^\n]*\n(.*?)(?=^## \[|\Z)", changelog, re.M | re.S)
if f"## [{version}]" in changelog and pending and pending.group(1).strip():
    sys.exit(f"CHANGELOG.md already has [{version}] but [Unreleased] is not empty: "
             "pick a new version, or move those entries first")

for name in ["manifest.json", "manifest_chrome.json", "manifest_firefox.json", "package.json"]:
    with open(name) as f:
        data = json.load(f)
    data["version"] = version
    with open(name, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print(f"{name}: {version}")

# The lockfile repeats the version at the top level and for the root package.
with open("package-lock.json") as f:
    lock = json.load(f)
lock["version"] = lock["packages"][""]["version"] = version
with open("package-lock.json", "w") as f:
    json.dump(lock, f, indent=2, ensure_ascii=False)
    f.write("\n")
print(f"package-lock.json: {version}")

with open("companion/lib.mjs") as f:
    lib = f.read()
lib, n = re.subn(r"(serverInfo: \{ name: 'claude-counter', version: ')[^']+(' \})",
                 rf"\g<1>{version}\g<2>", lib)
if n != 1:
    sys.exit("companion/lib.mjs: version pattern not found exactly once")
with open("companion/lib.mjs", "w") as f:
    f.write(lib)
print(f"companion/lib.mjs: {version}")

if f"## [{version}]" in changelog:
    print("CHANGELOG.md: entry already present, left as-is")
elif "## [Unreleased]" in changelog:
    changelog = changelog.replace(
        "## [Unreleased]",
        f"## [Unreleased]\n\n## [{version}] - {date.today().isoformat()}", 1)
    with open("CHANGELOG.md", "w") as f:
        f.write(changelog)
    print(f"CHANGELOG.md: [Unreleased] -> [{version}]")
else:
    sys.exit("CHANGELOG.md: no [Unreleased] section to promote")
PY

echo "Version $VERSION synced. Review the diff, run tests, then commit."
