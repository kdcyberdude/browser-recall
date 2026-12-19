#!/usr/bin/env bash
# Browser Recall one-step installer for Linux and macOS.
#
#   curl -fsSL https://raw.githubusercontent.com/kdcyberdude/browser-recall/main/install.sh | bash
#
# Installs the Recall Server (records the browser into the Recall DB, serves MCP + the extension) and the Recall Extension into
# ~/.browser-recall, starts the server on every login (systemd user service / macOS LaunchAgent), asks for the AI
# provider API key, then opens the two browser pages that need one click each (Chrome does not let scripts do these).
# Re-running it updates an existing install and keeps your recordings and settings.
#
# Options (environment variables):
#   BR_HOME=~/.browser-recall      install directory (the extension is loaded from $BR_HOME/extension)
#   BR_REPO=kdcyberdude/browser-recall   BR_REF=main   GitHub repo and branch/tag to install
#   BR_SOURCE=/path/to/checkout    install from a local checkout instead of downloading
#   BR_PORT=8765                   server port (the extension's default is 8765)
#   BR_PROVIDER, BR_API_KEY, BR_MODEL, BR_BASE_URL   set the AI provider without prompting
#   BR_MCP=claude-code,codex       which AI agents get the MCP server (default: every one found; BR_NO_MCP=1 for none)
#   BR_BROWSER=brave|chrome|chromium   only set up this browser (default: every one installed)
#   BR_NO_AUTOSTART=1  BR_NO_BROWSER=1  BR_SERVICE_NAME=browser-recall
set -euo pipefail

BR_HOME="${BR_HOME:-$HOME/.browser-recall}"
BR_REPO="${BR_REPO:-kdcyberdude/browser-recall}"
BR_REF="${BR_REF:-main}"
BR_PORT="${BR_PORT:-8765}"
BR_SERVICE_NAME="${BR_SERVICE_NAME:-browser-recall}"
LABEL="com.browserrecall.$BR_SERVICE_NAME"
LOG="${BROWSER_RECALL_LOG:-$HOME/.local/share/browser-recall/server.log}"
OS="$(uname -s)"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
step() { printf '\n\033[1;36m==>\033[0m \033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
fetch() { if have curl; then curl -fsSL "$1"; elif have wget; then wget -qO- "$1"; else die "need curl or wget"; fi; }

case "$OS" in Linux|Darwin) ;; *) die "unsupported OS '$OS' (on Windows run install.ps1)";; esac
have tar || die "need tar"

# ------------------------------------------------------------------------------------------------ 1. uv (Python)
step "Checking uv (Python package manager)"
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
if ! have uv; then
  echo "Installing uv..."
  fetch https://astral.sh/uv/install.sh | sh >/dev/null
  have uv || die "uv install failed; see https://docs.astral.sh/uv/getting-started/installation/"
fi
echo "uv $(uv --version | awk '{print $2}')"

# ------------------------------------------------------------------------------------------------ 2. code
UNIT_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$BR_SERVICE_NAME.service"
PLIST_FILE="$HOME/Library/LaunchAgents/$LABEL.plist"
ours() {  # ours FILE: true if FILE is absent or was written by this installer for this BR_HOME
  [ ! -e "$1" ] || grep -qF "$BR_HOME/server/launch.py" "$1"
}
if [ -z "${BR_NO_AUTOSTART:-}" ]; then
  for f in "$UNIT_FILE" "$PLIST_FILE"; do
    ours "$f" || die "$f already exists and was not created by this installer for $BR_HOME.
  Remove it, or install under another name: BR_SERVICE_NAME=browser-recall-2 (and BR_PORT=8766 if it uses 8765)."
  done
fi

stop_server() {  # only stops an autostart entry that this installer created
  if [ "$OS" = Darwin ]; then
    if [ -f "$PLIST_FILE" ] && ours "$PLIST_FILE"; then launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true; fi
  elif have systemctl && [ -f "$UNIT_FILE" ] && ours "$UNIT_FILE"; then
    systemctl --user stop "$BR_SERVICE_NAME.service" >/dev/null 2>&1 || true
  fi
  [ -f "$BR_HOME/server.pid" ] && kill "$(cat "$BR_HOME/server.pid")" >/dev/null 2>&1 || true
}

step "Getting Browser Recall into $BR_HOME"
if [ -z "${BR_SOURCE:-}" ]; then
  here="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
  [ -n "$here" ] && [ -f "$here/server/server.py" ] && [ -f "$here/extension/manifest.json" ] && BR_SOURCE="$here"
fi
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/browser-recall.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
if [ -n "${BR_SOURCE:-}" ]; then
  echo "from local checkout $BR_SOURCE"
  mkdir -p "$STAGE/src"
  (cd "$BR_SOURCE" && tar cf - --exclude=.git --exclude=node_modules --exclude=.venv --exclude=__pycache__ \
      --exclude=.pytest_cache .) | (cd "$STAGE/src" && tar xf -)
else
  echo "downloading github.com/$BR_REPO ($BR_REF)"
  fetch "https://codeload.github.com/$BR_REPO/tar.gz/$BR_REF" | tar xzf - -C "$STAGE"
  mv "$STAGE"/*/ "$STAGE/src"
fi
[ -f "$STAGE/src/server/server.py" ] || die "download does not contain server/server.py (wrong BR_REPO/BR_REF?)"

stop_server
if [ -d "$BR_HOME/server/.venv" ]; then mv "$BR_HOME/server/.venv" "$STAGE/src/server/.venv"; fi
for keep in .env server/.env; do [ -f "$BR_HOME/$keep" ] && cp -p "$BR_HOME/$keep" "$STAGE/src/$keep"; done
mkdir -p "$(dirname "$BR_HOME")"
rm -rf "$BR_HOME.old"; [ -d "$BR_HOME" ] && mv "$BR_HOME" "$BR_HOME.old"
mv "$STAGE/src" "$BR_HOME"
rm -rf "$BR_HOME.old"
echo "installed $(cd "$BR_HOME" && find extension server -type f | wc -l | tr -d ' ') files"

# ------------------------------------------------------------------------------------------------ 3. Python deps
step "Installing server dependencies (Python 3.11+ is downloaded if needed)"
uv sync --project "$BR_HOME/server" --frozen --no-dev --quiet
PY="$BR_HOME/server/.venv/bin/python"
[ -x "$PY" ] || die "virtualenv missing at $BR_HOME/server/.venv"

# ------------------------------------------------------------------------------------------------ 4. AI provider
step "AI provider for the Browser Recall agent"
if [ -r /dev/tty ] && [ -z "${BR_API_KEY:-}" ] && { : </dev/tty; } 2>/dev/null; then
  (cd "$BR_HOME/server" && "$PY" setup_provider.py --if-unset </dev/tty) || warn "provider setup failed; use the extension's Settings"
else
  (cd "$BR_HOME/server" && "$PY" setup_provider.py --if-unset </dev/null) || warn "provider setup failed; use the extension's Settings"
fi

# ------------------------------------------------------------------------------------------------ 5. autostart
ENV_VARS=(BRIDGE_PORT="$BR_PORT")
for v in BROWSER_RECALL_DB BROWSER_RECALL_SETTINGS BROWSER_RECALL_CACHE BROWSER_RECALL_LOG CDP_ENDPOINT; do
  [ -n "${!v:-}" ] && ENV_VARS+=("$v=${!v}")
done
mkdir -p "$(dirname "$LOG")"
AUTOSTART=""

start_detached() {  # exec: the background job *is* the server (right PID, no shell holding our stdout open)
  (cd "$BR_HOME/server" && exec env "${ENV_VARS[@]}" nohup "$PY" "$BR_HOME/server/launch.py" --log) </dev/null >/dev/null 2>&1 &
  echo $! >"$BR_HOME/server.pid"
}

if [ -n "${BR_NO_AUTOSTART:-}" ]; then
  step "Starting the server (autostart skipped: BR_NO_AUTOSTART)"
  start_detached; AUTOSTART="none (started once)"; KIND=none
elif [ "$OS" = Darwin ]; then
  step "Adding a LaunchAgent so the server starts at login"
  PLIST="$PLIST_FILE"
  mkdir -p "$(dirname "$PLIST")"
  {
    echo '<?xml version="1.0" encoding="UTF-8"?>'
    echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    echo '<plist version="1.0"><dict>'
    echo "  <key>Label</key><string>$LABEL</string>"
    echo "  <key>ProgramArguments</key><array><string>$PY</string><string>$BR_HOME/server/launch.py</string><string>--log</string></array>"
    echo "  <key>WorkingDirectory</key><string>$BR_HOME/server</string>"
    echo '  <key>EnvironmentVariables</key><dict>'
    for kv in "${ENV_VARS[@]}"; do echo "    <key>${kv%%=*}</key><string>${kv#*=}</string>"; done
    echo '  </dict>'
    echo '  <key>RunAtLoad</key><true/>'
    echo '  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>'
    echo '  <key>ThrottleInterval</key><integer>10</integer>'
    echo "  <key>StandardOutPath</key><string>$LOG</string>"
    echo "  <key>StandardErrorPath</key><string>$LOG</string>"
    echo '</dict></plist>'
  } >"$PLIST"
  launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || launchctl load -w "$PLIST"
  AUTOSTART="LaunchAgent $PLIST"; KIND=launchd
elif have systemctl && systemctl --user show-environment >/dev/null 2>&1; then
  step "Adding a systemd user service so the server starts at login"
  UNIT="$UNIT_FILE"
  mkdir -p "$(dirname "$UNIT")"
  {
    echo "[Unit]"
    echo "Description=Browser Recall Server (recorder, MCP, extension hub)"
    echo "After=network.target"
    echo
    echo "[Service]"
    echo "WorkingDirectory=$BR_HOME/server"
    for kv in "${ENV_VARS[@]}"; do echo "Environment=\"$kv\""; done
    echo "ExecStart=\"$PY\" \"$BR_HOME/server/launch.py\" --log"
    echo "Restart=on-failure"
    echo "RestartSec=5"
    echo
    echo "[Install]"
    echo "WantedBy=default.target"
  } >"$UNIT"
  systemctl --user daemon-reload
  systemctl --user enable "$BR_SERVICE_NAME.service" >/dev/null 2>&1
  systemctl --user restart "$BR_SERVICE_NAME.service"
  AUTOSTART="systemd user service $BR_SERVICE_NAME (systemctl --user status $BR_SERVICE_NAME)"; KIND=systemd
else
  step "Adding a desktop autostart entry (no systemd user session found)"
  DESK="${XDG_CONFIG_HOME:-$HOME/.config}/autostart/$BR_SERVICE_NAME.desktop"
  mkdir -p "$(dirname "$DESK")"
  {
    echo "[Desktop Entry]"
    echo "Type=Application"
    echo "Name=Browser Recall Server"
    echo "Exec=env ${ENV_VARS[*]} \"$PY\" \"$BR_HOME/server/launch.py\" --log"
    echo "Path=$BR_HOME/server"
    echo "NoDisplay=true"
    echo "X-GNOME-Autostart-enabled=true"
  } >"$DESK"
  start_detached
  AUTOSTART="desktop autostart $DESK"; KIND=desktop
fi

# ------------------------------------------------------------------------------------------------ 6. CLI
"$PY" - "$BR_HOME/install.json" "$BR_PORT" "$BR_SERVICE_NAME" "$KIND" "$LABEL" "$LOG" <<'PYEOF'
import json, sys
out, port, service, kind, label, log = sys.argv[1:]
json.dump({"port": port, "service": service, "autostart": kind, "label": label, "log": log}, open(out, "w"), indent=2)
PYEOF
mkdir -p "$BR_HOME/bin" "$HOME/.local/bin"
CLI="$BR_HOME/bin/browser-recall"
printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$PY" "$BR_HOME/server/cli.py" >"$CLI"
chmod +x "$CLI"
CLI_NAME="browser-recall"; [ "$BR_SERVICE_NAME" != browser-recall ] && CLI_NAME="$BR_SERVICE_NAME"
ln -sf "$CLI" "$HOME/.local/bin/$CLI_NAME"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) warn "$HOME/.local/bin is not on your PATH; open a new terminal or run $CLI";; esac

# ------------------------------------------------------------------------------------------------ 7. health
step "Waiting for the server on http://127.0.0.1:$BR_PORT"
ok=""
for _ in $(seq 1 40); do
  if fetch "http://127.0.0.1:$BR_PORT/health" 2>/dev/null | grep -q '"ok":true'; then ok=1; break; fi
  sleep 0.5
done
if [ -n "$ok" ]; then echo "server is running"; else warn "server did not answer yet; check the log: $LOG"; fi

# ------------------------------------------------------------------------------------------------ 8. MCP for AI agents
if [ -z "${BR_NO_MCP:-}" ]; then
  step "Registering the MCP server with your AI agents"
  MCP_ARGS="${BR_MCP:-}"
  # shellcheck disable=SC2086
  "$PY" "$BR_HOME/server/cli.py" mcp install ${MCP_ARGS//,/ } || warn "some MCP registrations failed; retry with: $CLI_NAME mcp install <client>"
fi

# ------------------------------------------------------------------------------------------------ 9. browsers
# Every installed Brave / Chrome / Chromium gets its two setup pages (BR_BROWSER=brave|chrome|chromium to pick one).
# Entries: "Name|url-scheme|launcher" (launcher: a macOS app name, or a Linux command that takes a URL).
EXT="$BR_HOME/extension"
BROWSERS=()
if [ "$OS" = Darwin ]; then
  for e in "Brave|brave|Brave Browser" "Chrome|chrome|Google Chrome" "Chromium|chrome|Chromium"; do
    app="${e##*|}"
    if [ -d "/Applications/$app.app" ] || [ -d "$HOME/Applications/$app.app" ]; then BROWSERS+=("$e"); fi
  done
else
  pick() { for c in "$@"; do if have "${c%% *}"; then echo "$c"; return 0; fi; done; return 0; }
  flat() { if have flatpak && flatpak info "$1" >/dev/null 2>&1; then echo "flatpak run $1"; fi; return 0; }
  b=$(pick brave-browser brave-browser-stable brave); [ -z "$b" ] && b=$(flat com.brave.Browser)
  [ -n "$b" ] && BROWSERS+=("Brave|brave|$b")
  b=$(pick google-chrome google-chrome-stable); [ -z "$b" ] && b=$(flat com.google.Chrome)
  [ -n "$b" ] && BROWSERS+=("Chrome|chrome|$b")
  b=$(pick chromium chromium-browser); [ -z "$b" ] && b=$(flat org.chromium.Chromium)
  [ -n "$b" ] && BROWSERS+=("Chromium|chrome|$b")
fi
if [ -n "${BR_BROWSER:-}" ]; then
  keep=(); for e in ${BROWSERS[@]+"${BROWSERS[@]}"}; do
    n="${e%%|*}"; [ "$(printf '%s' "$n" | tr 'A-Z' 'a-z')" = "$(printf '%s' "$BR_BROWSER" | tr 'A-Z' 'a-z')" ] && keep+=("$e")
  done; BROWSERS=(${keep[@]+"${keep[@]}"})
fi

open_url() {  # open_url LAUNCHER URL: chrome:// and brave:// pages must go to the browser itself, not xdg-open/open
  if [ "$OS" = Darwin ]; then open -a "$1" "$2" >/dev/null 2>&1 || true
  else
    # shellcheck disable=SC2086
    nohup $1 "$2" >/dev/null 2>&1 &
  fi
}

if [ -z "${BR_NO_BROWSER:-}" ]; then
  if [ "$OS" = Darwin ]; then printf '%s' "$EXT" | pbcopy 2>/dev/null || true
  elif have wl-copy; then printf '%s' "$EXT" | wl-copy 2>/dev/null || true
  elif have xclip; then printf '%s' "$EXT" | xclip -selection clipboard 2>/dev/null || true
  fi
  for e in ${BROWSERS[@]+"${BROWSERS[@]}"}; do
    IFS='|' read -r _ scheme launcher <<<"$e"
    open_url "$launcher" "$scheme://inspect/#remote-debugging"; sleep 1
    open_url "$launcher" "$scheme://extensions"; sleep 1
  done
fi

NAMES=""; for e in ${BROWSERS[@]+"${BROWSERS[@]}"}; do NAMES="${NAMES:+$NAMES and }${e%%|*}"; done
SETUP=""
for e in ${BROWSERS[@]+"${BROWSERS[@]}"}; do
  IFS='|' read -r name scheme _ <<<"$e"
  SETUP+="  $name:  $scheme://inspect/#remote-debugging   and   $scheme://extensions"$'\n'
done
[ -n "$SETUP" ] || SETUP="  (no Brave, Chrome or Chromium found: install one, then use brave:// or chrome:// below)"$'\n'

cat <<EOF

$(bold "Browser Recall is installed.")
  Recall Server: http://127.0.0.1:$BR_PORT  (autostart: $AUTOSTART)
  MCP:           http://127.0.0.1:$BR_PORT/mcp  (tools: query, request)
  Log:           $LOG
  Recall DB:     ~/.local/share/browser-recall/capture.db
  Settings:      ~/.config/browser-recall/settings.json

$(bold "Two one-time clicks in ${NAMES:-your browser}") (browsers do not let scripts do these):
$SETUP
  1. On the inspect page turn on remote debugging, then click Allow when the browser asks to let Browser Recall
     connect. This is how the server records your browsing (one browser at a time; Brave is tried first).
  2. On the extensions page turn on Developer mode, click "Load unpacked" and choose:
       $EXT
     (the path is on your clipboard if a clipboard tool was found)

Then press Alt+Shift+K (Cmd+Shift+K on Mac) on any page.

  $CLI_NAME status              check everything          $CLI_NAME mcp install codex   add MCP to one agent
  $CLI_NAME provider            change AI provider/key    $CLI_NAME logs -f             follow the server log
Update: run this installer again.   Uninstall: $CLI_NAME uninstall  (or bash "$BR_HOME/uninstall.sh")
EOF
