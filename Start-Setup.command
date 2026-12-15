#!/bin/sh
# Best Take Setup Wizard (macOS) - double-click to start.
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 18 or newer is required but was not found."
  echo "Please install it from https://nodejs.org/ and then double-click this file again."
  read -r -p "Press Enter to close." _
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "Node.js 18 or newer is required; found $(node -v)."
  echo "Please update it from https://nodejs.org/ and then double-click this file again."
  read -r -p "Press Enter to close." _
  exit 1
fi
exec node scripts/setup-wizard.mjs "$@"
