#!/usr/bin/env bash
# Best Take fresh-account bootstrap script
# Sets up custom-skills, moves user configs, sets permissions, renders hooks, and runs unit tests.
set -euo pipefail

# 1. Verify dependencies: node (>= 18), jq, curl
if ! command -v node >/dev/null 2>&1; then
  echo "Error: node is required but not installed or not in PATH." >&2
  exit 1
fi

NODE_VER="$(node -v 2>/dev/null || echo "")"
NODE_MAJOR="$(echo "$NODE_VER" | sed 's/^v//' | cut -d. -f1)"
if [ -z "$NODE_MAJOR" ] || [ "$NODE_MAJOR" -lt 18 ]; then
  echo "Error: node >= 18 is required (found ${NODE_VER:-none})." >&2
  exit 1
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "Error: jq is required but not installed or not in PATH." >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "Error: curl is required but not installed or not in PATH." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CUSTOM_SKILLS_DIR="${HOME}/workspace/custom-skills"
mkdir -p "$CUSTOM_SKILLS_DIR"

# 2. Copy skills without overwriting existing config.json
copy_skill() {
  local skill_name="$1"
  local src="$SCRIPT_DIR/$skill_name"
  local dst="$CUSTOM_SKILLS_DIR/$skill_name"

  if [ ! -d "$src" ]; then
    echo "Error: Source skill directory not found: $src" >&2
    exit 1
  fi

  mkdir -p "$dst"

  local saved_config=""
  if [ -f "$dst/config.json" ]; then
    saved_config="$(mktemp)"
    cp -p "$dst/config.json" "$saved_config"
  fi

  cp -R "$src"/. "$dst"/

  if [ -n "$saved_config" ] && [ -f "$saved_config" ]; then
    mv -f "$saved_config" "$dst/config.json"
  fi
}

copy_skill "local-prompt-package-builder"
copy_skill "local-grading-poll"

# 3. Move user configs if present. Muse chat file attachments land in
# ~/workspace/user/files/, while manually staged configs may sit directly in
# ~/workspace/user/; check both, and leave no plaintext copy in either.
USER_DIR="${HOME}/workspace/user"
PKG_CONFIG="$CUSTOM_SKILLS_DIR/local-prompt-package-builder/config.json"
GRADE_CONFIG="$CUSTOM_SKILLS_DIR/local-grading-poll/config.json"

migrate_config() {
  local name="$1"
  local dest="$2"
  local src=""
  if [ -f "$USER_DIR/files/$name" ]; then
    src="$USER_DIR/files/$name"
  elif [ -f "$USER_DIR/$name" ]; then
    src="$USER_DIR/$name"
  fi
  if [ -n "$src" ]; then
    mkdir -p "$(dirname "$dest")"
    mv -f "$src" "$dest"
    chmod 600 "$dest"
    echo "Moved $src -> $dest"
  fi
  # Remove any duplicate plaintext copy left in the other location.
  rm -f "$USER_DIR/files/$name" "$USER_DIR/$name"
}

migrate_config "pkg-config.json" "$PKG_CONFIG"
migrate_config "grade-config.json" "$GRADE_CONFIG"

# 4. Enforce chmod 600 on any config.json present in either skill folder
if [ -f "$PKG_CONFIG" ]; then
  chmod 600 "$PKG_CONFIG"
fi
if [ -f "$GRADE_CONFIG" ]; then
  chmod 600 "$GRADE_CONFIG"
fi

# 5. Create ~/hooks/state/ and ~/hooks/state/grading-work/
mkdir -p "${HOME}/hooks/state/grading-work"

# 6. Render ~/hooks/scripts/grading-poll.sh from template
HOOKS_SCRIPTS_DIR="${HOME}/hooks/scripts"
mkdir -p "$HOOKS_SCRIPTS_DIR"
POLL_TEMPLATE="$SCRIPT_DIR/local-grading-poll/scripts/poll.sh.template"
POLL_TARGET="$HOOKS_SCRIPTS_DIR/grading-poll.sh"

if [ ! -f "$POLL_TEMPLATE" ]; then
  echo "Error: Poll template not found at $POLL_TEMPLATE" >&2
  exit 1
fi

sed "s|__CONFIG_PATH__|$GRADE_CONFIG|g" "$POLL_TEMPLATE" > "$POLL_TARGET"
chmod 700 "$POLL_TARGET"
echo "Rendered $POLL_TARGET"

# 7. Run both unit test suites and exit non-zero if any test fails
echo "Running pkg_admin unit test suite..."
node "$CUSTOM_SKILLS_DIR/local-prompt-package-builder/scripts/pkg_admin.test.mjs"

echo "Running grade_jobs unit test suite..."
node "$CUSTOM_SKILLS_DIR/local-grading-poll/scripts/grade_jobs.test.mjs"

echo "Bootstrap completed successfully."
