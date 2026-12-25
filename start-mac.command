#!/bin/bash
# Double-click to start healwright on a Mac (also works on Linux).
cd "$(dirname "$0")" || exit 1
export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin"
if ! command -v node >/dev/null; then
  echo "healwright needs Node.js, which is free. Install it from https://nodejs.org (the LTS version), then double-click this file again."
  command -v open >/dev/null && open "https://nodejs.org"
else
  node scripts/easy-start.mjs
fi
echo
read -r -p "Press Enter to close this window."
