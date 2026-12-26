#!/usr/bin/env sh
# Cutfile (.cut) one-command installer
# Usage (from inside cloned repo):
#   ./install.sh
# Usage (standalone one-liner):
#   curl -fsSL https://raw.githubusercontent.com/internetvin/cutfile/main/install.sh | sh
set -eu

REPO_URL="${CUTFILE_REPO_URL:-https://github.com/internetvin/cutfile.git}"
INSTALL_DIR="${CUTFILE_HOME:-$HOME/.cutfile}"

# Detect if running from inside an existing cutfile checkout
SCRIPT_DIR=""
if [ -n "${0:-}" ] && [ -f "$0" ]; then
  SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
fi

if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/bin/cutfile.mjs" ]; then
  TARGET_DIR="$SCRIPT_DIR"
else
  if ! command -v git >/dev/null 2>&1; then
    echo "Error: git is required to clone Cutfile (or install via 'npm install -g @cutfile/cli')." >&2
    exit 1
  fi
  if [ -d "$INSTALL_DIR/.git" ]; then
    echo "Updating existing Cutfile checkout in $INSTALL_DIR..."
    git -C "$INSTALL_DIR" fetch origin
    # If this checkout shares no history with origin/main it can't be updated in
    # place. Keep it, edits included, in a backup folder and install a fresh copy.
    RELATED=0
    if [ "$(git -C "$INSTALL_DIR" rev-parse --abbrev-ref '@{upstream}' 2>/dev/null)" = "origin/main" ]; then
      git -C "$INSTALL_DIR" merge-base HEAD origin/main >/dev/null 2>&1 || RELATED=$?
    fi
    if [ "$RELATED" -eq 1 ]; then
      STAMP="$(date +%Y%m%d-%H%M%S)-$$"
      FRESH_DIR="$INSTALL_DIR.new-$STAMP"
      BACKUP_DIR="$INSTALL_DIR.backup-$STAMP"
      git clone "$(git -C "$INSTALL_DIR" remote get-url origin)" "$FRESH_DIR"
      mv "$INSTALL_DIR" "$BACKUP_DIR"
      if ! mv "$FRESH_DIR" "$INSTALL_DIR"; then
        mv "$BACKUP_DIR" "$INSTALL_DIR"
        echo "Error: could not replace $INSTALL_DIR. Your existing copy is unchanged." >&2
        exit 1
      fi
      echo "Installed a fresh copy. Your previous copy, with any edits, is in:"
      echo "  $BACKUP_DIR"
    else
      git -C "$INSTALL_DIR" pull --ff-only
    fi
  else
    echo "Cloning Cutfile into $INSTALL_DIR..."
    git clone "$REPO_URL" "$INSTALL_DIR"
  fi
  TARGET_DIR="$INSTALL_DIR"
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22.13 is required." >&2
  echo "  macOS:   brew install node ffmpeg" >&2
  echo "  Linux:   https://nodejs.org (or nvm install 22)" >&2
  echo "  Windows: winget install OpenJS.NodeJS Gyan.FFmpeg" >&2
  exit 1
fi

NODE_OK="$(node -e 'const [M,m]=process.versions.node.split(".").map(Number); console.log(M>22||(M===22&&m>=13)?"ok":"old")')"
if [ "$NODE_OK" != "ok" ]; then
  echo "Error: Node.js >= 22.13 is required (found $(node -v))." >&2
  echo "  Upgrade via https://nodejs.org, 'brew upgrade node', or 'nvm install 22'." >&2
  exit 1
fi

exec node --no-warnings "$TARGET_DIR/bin/cutfile.mjs" setup "$@"
