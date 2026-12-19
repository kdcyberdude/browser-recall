#!/usr/bin/env bash
# Copy the Browser Recall extension + server from a Halo workspace into this repo.
#
#   scripts/sync-from-halo.sh [HALO_DIR]      (default: the directory that contains this checkout)
#
# Sources (in the Halo workspace)          ->  destination (here)
#   demo/extension/                          ->  extension/
#   demo/bridge/*.py, demo/bridge/tests/     ->  server/
#   recall_agent/recall_agent/harness/       ->  server/recall_agent/harness/
#
# server/pyproject.toml, uv.lock, launch.py, cli.py, mcp_install.py, mcp_stdio.py, setup_provider.py and
# tests/test_install.py belong to this repo and are never overwritten.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HALO="${1:-$(dirname "$ROOT")}"
[ -f "$HALO/demo/bridge/server.py" ] || { echo "not a Halo workspace: $HALO (no demo/bridge/server.py)" >&2; exit 1; }

copy_dir() {  # copy_dir SRC DST [keep]: mirror SRC into DST (deleting stale files unless keep), skipping caches
  [ "${3:-}" = keep ] || rm -rf "$2"
  mkdir -p "$2"
  (cd "$1" && find . -type f ! -path '*/__pycache__/*' ! -path '*/.pytest_cache/*' ! -name '*.pyc' -print0) |
    while IFS= read -r -d '' f; do mkdir -p "$2/$(dirname "$f")"; cp -p "$1/$f" "$2/$f"; done
}

copy_dir "$HALO/demo/extension" "$ROOT/extension"
mkdir -p "$ROOT/server"
cp -p "$HALO"/demo/bridge/*.py "$ROOT/server/"
copy_dir "$HALO/demo/bridge/tests" "$ROOT/server/tests" keep   # keep: server/tests/test_install.py lives only here
copy_dir "$HALO/recall_agent/recall_agent/harness" "$ROOT/server/recall_agent/harness"
cp -p "$HALO/recall_agent/recall_agent/__init__.py" "$ROOT/server/recall_agent/__init__.py"

echo "synced from $HALO"
git -C "$ROOT" status --short -- extension server
