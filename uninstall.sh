#!/usr/bin/env bash
# Remove Browser Recall (Linux / macOS): autostart entry, server, installed files.
#   bash ~/.browser-recall/uninstall.sh            keep recordings and settings
#   bash ~/.browser-recall/uninstall.sh --purge    also delete recordings (capture.db), settings and cache
# Remove the extension yourself on chrome://extensions (or brave://extensions).
set -uo pipefail

BR_HOME="${BR_HOME:-$HOME/.browser-recall}"
BR_SERVICE_NAME="${BR_SERVICE_NAME:-browser-recall}"
LABEL="com.browserrecall.$BR_SERVICE_NAME"

# MCP registrations first (needs the installed Python), unless only reinstalling
if [ -x "$BR_HOME/server/.venv/bin/python" ] && [ -f "$BR_HOME/server/cli.py" ]; then
  echo "Removing the MCP server from AI agents:"
  "$BR_HOME/server/.venv/bin/python" "$BR_HOME/server/cli.py" mcp uninstall
fi

ours() { [ -f "$1" ] && grep -qF "$BR_HOME/server/launch.py" "$1"; }  # only touch entries this installer wrote
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$BR_SERVICE_NAME.service"
DESK="${XDG_CONFIG_HOME:-$HOME/.config}/autostart/$BR_SERVICE_NAME.desktop"
if [ "$(uname -s)" = Darwin ]; then
  if ours "$PLIST"; then
    launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || launchctl unload "$PLIST" >/dev/null 2>&1
    rm -f "$PLIST"
  fi
else
  if ours "$UNIT" && command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now "$BR_SERVICE_NAME.service" >/dev/null 2>&1
    rm -f "$UNIT"
    systemctl --user daemon-reload >/dev/null 2>&1
  fi
  ours "$DESK" && rm -f "$DESK"
fi
[ -f "$BR_HOME/server.pid" ] && kill "$(cat "$BR_HOME/server.pid")" >/dev/null 2>&1
pkill -f "$BR_HOME/server/launch.py" >/dev/null 2>&1
for l in "$HOME/.local/bin/browser-recall" "$HOME/.local/bin/$BR_SERVICE_NAME"; do
  [ -L "$l" ] && [ "$(readlink "$l")" = "$BR_HOME/bin/browser-recall" ] && rm -f "$l"
done

rm -rf "$BR_HOME"
echo "Removed the server, its autostart entry and $BR_HOME."
if [ "${1:-}" = "--purge" ]; then
  rm -rf "$HOME/.local/share/browser-recall" "$HOME/.config/browser-recall" "$HOME/.cache/browser-recall"
  echo "Deleted recordings, settings and cache."
else
  echo "Kept recordings (~/.local/share/browser-recall) and settings (~/.config/browser-recall); use --purge to delete."
fi
echo "Remove the extension on chrome://extensions (or brave://extensions)."
