#!/bin/bash
# DUO – spustenie dvojklikom vo Finderi.
cd "$(dirname "$0")" || exit 1

# Finder spúšťa skript s krátkou cestou PATH. Pridaj bežné priečinky.
export PATH="$HOME/.local/bin:$HOME/.claude/local:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
# Načítaj nvm, ak existuje.
if ! command -v node >/dev/null 2>&1 && [ -s "$HOME/.nvm/nvm.sh" ]; then
  . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js sa nenašiel. Nainštaluj Node.js 18 alebo novší (https://nodejs.org) a spusti DUO znova."
  read -r -p "Stlač Enter na zatvorenie okna…"
  exit 1
fi

MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$MAJOR" -lt 18 ]; then
  echo "DUO potrebuje Node.js 18 alebo novší. Teraz máš $(node -v)."
  read -r -p "Stlač Enter na zatvorenie okna…"
  exit 1
fi

exec node server.js
