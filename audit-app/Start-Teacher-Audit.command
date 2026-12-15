#!/bin/sh
# Teacher Audit (Best Take) - macOS launcher.
# Standard library only; no PowerShell, no CLI package installs.
# Restart loop: the app exits with code 42 after applying a signed
# update (see updater.py); any other exit code stops the loop.
cd "$(dirname "$0")" || exit 1
PY=python3
command -v "$PY" >/dev/null 2>&1 || { echo "Python 3 is required (https://www.python.org/downloads/)"; read -r _; exit 1; }
while :; do
  "$PY" web.py --port 8766
  code=$?
  [ "$code" -eq 42 ] || break
  echo "Update applied - restarting Teacher Audit..."
done
echo "Teacher Audit stopped (exit $code)."
