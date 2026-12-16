#!/usr/bin/env sh
set -eu

PLUGIN_NAME="antigravity-pi"
SOURCE_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PLUGINS_ROOT="${HOME}/.gemini/config/plugins"
TARGET_DIR="${PLUGINS_ROOT}/${PLUGIN_NAME}"
SETTINGS_FILE="${HOME}/.gemini/config/antigravity-pi-settings.json"

case "${1:-}" in
  --status|-s)
    echo "antigravity-pi status"
    if [ -d "$TARGET_DIR" ]; then
      echo "  plugin:   installed -> $TARGET_DIR"
    else
      echo "  plugin:   not installed -> $TARGET_DIR"
    fi
    if [ -f "$SETTINGS_FILE" ]; then
      echo "  settings: present -> $SETTINGS_FILE"
    else
      echo "  settings: defaults -> $SETTINGS_FILE"
    fi
    exit 0
    ;;
  --uninstall|-u)
    if [ -d "$TARGET_DIR" ]; then
      rm -rf "$TARGET_DIR"
      echo "Uninstalled $PLUGIN_NAME from $TARGET_DIR"
    else
      echo "$PLUGIN_NAME is not installed at $TARGET_DIR"
    fi
    exit 0
    ;;
esac

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 20 is required." >&2
  exit 1
fi

mkdir -p "$PLUGINS_ROOT" "$TARGET_DIR"
rm -f "$TARGET_DIR/mcp_config.json" "$TARGET_DIR/src/mcp-server.mjs"

for item in plugin.json package.json README.md rules src skills sidecars; do
  if [ -e "$SOURCE_DIR/$item" ]; then
    cp -Rf "$SOURCE_DIR/$item" "$TARGET_DIR/"
  fi
done

echo "Installed/Updated $PLUGIN_NAME in $TARGET_DIR"
echo "Reload plugins or restart Antigravity to apply changes."
