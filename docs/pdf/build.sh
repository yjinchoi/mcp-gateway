#!/usr/bin/env bash
# Builds docs/PROTOCOL.pdf from docs/PROTOCOL.md (requires pandoc and Google Chrome).
set -euo pipefail
cd "$(dirname "$0")/.."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
pandoc PROTOCOL.md -f gfm -t html5 --standalone --toc --toc-depth=2 \
  --metadata pagetitle="MCP Gateway 프로토콜 명세" --metadata lang=ko \
  --css "file://$PWD/pdf/print.css" -o "$TMP/protocol.html"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
"$CHROME" --headless=new --disable-gpu --no-pdf-header-footer --allow-file-access-from-files \
  --print-to-pdf="$PWD/PROTOCOL.pdf" "file://$TMP/protocol.html" 2>/dev/null
echo "wrote docs/PROTOCOL.pdf"
