#!/bin/bash
# DUO – start by double-clicking in Finder.
cd "$(dirname "$0")" || exit 1

# Finder runs the script with a short PATH. Add the common folders.
export PATH="$HOME/.local/bin:$HOME/.claude/local:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
# Load nvm if present.
if ! command -v node >/dev/null 2>&1 && [ -s "$HOME/.nvm/nvm.sh" ]; then
  . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js was not found. Install Node.js 18 or newer (https://nodejs.org) and start DUO again."
  read -r -p "Press Enter to close the window…"
  exit 1
fi

MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$MAJOR" -lt 18 ]; then
  echo "DUO needs Node.js 18 or newer. You have $(node -v)."
  read -r -p "Press Enter to close the window…"
  exit 1
fi

exec node server.js
