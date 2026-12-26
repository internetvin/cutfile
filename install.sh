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
    git -C "$INSTALL_DIR" pull --ff-only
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
