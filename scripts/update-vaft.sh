#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="$ROOT_DIR/extension/injected/vaft.js"
META="$ROOT_DIR/extension/injected/upstream.txt"
REPO="Helli24/TwitchAdSolutions"
TMP_FILE="$(mktemp)"

cleanup() {
  rm -f "$TMP_FILE" "$TMP_FILE.js" "$TMP_FILE.js.rej"
}
trap cleanup EXIT

COMMIT="$(curl -fsSL "https://api.github.com/repos/$REPO/commits/master" | node -pe 'JSON.parse(require("fs").readFileSync(0)).sha')"
[[ "$COMMIT" =~ ^[a-f0-9]{40}$ ]]
URL="https://raw.githubusercontent.com/$REPO/$COMMIT/vaft/vaft.user.js"
curl -fsSL "$URL" -o "$TMP_FILE"
VERSION="$(awk '$2 == "@version" { print $3; exit }' "$TMP_FILE")"
[[ "$VERSION" =~ ^[0-9]+[.][0-9]+[.][0-9]+$ ]]

awk '
BEGIN { in_meta=0 }
/^\/\/ ==UserScript==/ { in_meta=1; next }
/^\/\/ ==\/UserScript==/ { in_meta=0; next }
in_meta { next }
{ print }
' "$TMP_FILE" > "$TMP_FILE.js"

patch -f -F 0 "$TMP_FILE.js" < "$ROOT_DIR/scripts/vaft.patch"
node --check "$TMP_FILE.js"
cat "$TMP_FILE.js" > "$TARGET"

{
  echo "source=$URL"
  echo "version=$VERSION"
  echo "commit=$COMMIT"
} > "$META"

echo "Updated VAFT engine"
echo "  version: $VERSION"
echo "  commit:  $COMMIT"
echo "  target:  $TARGET"
