#!/bin/bash
# Install the native host, browser registrations, cb, skill and manager.
set -euo pipefail
REPO="$(cd "$(dirname "$0")" && pwd)"
SETUP="$REPO/plugin/setup.js"
if [ ! -r "$SETUP" ]; then
  echo "Missing installer: $SETUP. Restore the complete plugin checkout." >&2
  exit 1
fi
NODE_BIN="${DSH_BRIDGE_NODE:-$(command -v node || true)}"
if [ ! -x "$NODE_BIN" ]; then
  for candidate in /usr/local/bin/node /opt/homebrew/bin/node "$HOME/.local/bin/node"; do
    if [ -x "$candidate" ]; then NODE_BIN="$candidate"; break; fi
  done
fi
if [ ! -x "$NODE_BIN" ]; then
  echo "Node.js not found. Set DSH_BRIDGE_NODE to its executable." >&2
  exit 1
fi
"$NODE_BIN" --input-type=module - "$SETUP" "${1:-}" <<'JS'
import { pathToFileURL } from 'node:url'
const setup = await import(pathToFileURL(process.argv[2]))
const result = process.argv[3] === '--uninstall' ? setup.uninstall() : setup.ensureInstalled({ force: process.argv[3] === '--sync' })
if (!result.ok) { console.error(result.reason); process.exit(1) }
JS
if [ "${1:-}" = "--uninstall" ]; then
  echo "Bridge removed. Remove the extension in chrome://extensions."
  exit 0
fi
# bridge update only needs the shared installer.
if [ "${1:-}" = "--sync" ]; then exit 0; fi
manager="$HOME/.dsh/bin/dsh-chrome-bridge"
mkdir -p "$HOME/.dsh/bin" "$HOME/.local/bin"
printf '#!/bin/bash\nexec %q "$@"\n' "$REPO/bridge" > "$manager"
chmod +x "$manager"
link="$HOME/.local/bin/dsh-chrome-bridge"
if [ ! -e "$link" ] && [ ! -L "$link" ]; then ln -s "$manager" "$link"; fi
echo "Installed. Load $HOME/dsh-bridge-extension at chrome://extensions and verify with cb status."
