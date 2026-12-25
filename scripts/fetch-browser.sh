#!/usr/bin/env bash
# fetch-browser.sh — Download one pinned Linux x64 browser for the smoke
# tests, check its SHA-256, unpack it and print the path of its binary.
# The -min versions are the oldest the manifests claim to support.
#
# Usage: scripts/fetch-browser.sh <chrome|chrome-min|firefox|firefox-min> <new-dir>
set -euo pipefail

NAME="${1:-}"
DIR="${2:-}"
CHROME=https://storage.googleapis.com/chrome-for-testing-public
CHROMIUM=https://commondatastorage.googleapis.com/chromium-browser-snapshots
FIREFOX=https://archive.mozilla.org/pub/firefox/releases
case "$NAME" in
  chrome) # 159.0.8154.112
    URL="$CHROME/159.0.8154.112/linux64/chrome-linux64.zip"
    SHA=6b10f4a9d82f26bff4c2ad4884f3ff955245de7cd8c9ec0745eee485fdd2f4eb
    BIN=chrome-linux64/chrome ;;
  chrome-min) # Chromium 105.0.5195.0; Chrome for Testing starts at 113
    URL="$CHROMIUM/Linux_x64/1027016/chrome-linux.zip"
    SHA=15e9487c82db42d3f022c53a27f7fea526122314c2e5960960b34acf8a1d605b
    BIN=chrome-linux/chrome ;;
  firefox)
    URL="$FIREFOX/162.0.2/linux-x86_64/en-US/firefox-162.0.2.tar.xz"
    SHA=3d49013a713e8b3d17782bfc691fc1990f8a29b95c6548b6916b9c7a15106a31
    BIN=firefox/firefox ;;
  firefox-min)
    URL="$FIREFOX/142.0/linux-x86_64/en-US/firefox-142.0.tar.xz"
    SHA=da8897a6a618e73878e6022a2bece76af509c304c73ae5c53dc523d35cb7bae6
    BIN=firefox/firefox ;;
  *) DIR="" ;;
esac
if [ -z "$DIR" ]; then
  echo "Usage: $0 <chrome|chrome-min|firefox|firefox-min> <new-dir>" >&2
  exit 1
fi

mkdir "$DIR" # must be new: never unpack over existing files
ARCHIVE="$DIR/${URL##*/}"
curl -fsSL --retry 3 --max-time 300 -o "$ARCHIVE" "$URL"
echo "$SHA  $ARCHIVE" | sha256sum -c - >&2
case "$ARCHIVE" in
  *.zip) unzip -q "$ARCHIVE" -d "$DIR" ;;
  *) python3 -I -c 'import sys, tarfile; tarfile.open(sys.argv[1]).extractall(sys.argv[2], filter="data")' "$ARCHIVE" "$DIR" ;;
esac
rm "$ARCHIVE"
echo "$DIR/$BIN"
