"""Start the Recall Server for autostart (systemd / launchd / Windows Task Scheduler).

Same as `python server.py`, plus:
  * loads ~/.config/browser-recall/service.env (KEY=VALUE lines, optional) into the environment;
  * with --log (used by autostart), stdout/stderr go to ~/.local/share/browser-recall/server.log
    (rotated at 5 MB), which also keeps `pythonw.exe` on Windows from failing on a missing console.
"""
from __future__ import annotations

import os
import runpy
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent

# Optional KEY=VALUE overrides for the server (e.g. STT_BASE_URL / STT_MODEL / STT_API_KEY for voice in Brave,
# OPENAI_API_KEY, PATH so the codex/agy CLIs are found), like a systemd EnvironmentFile on every OS.
ENV_FILE = Path(os.environ.get("BROWSER_RECALL_ENV", Path.home() / ".config/browser-recall/service.env"))
if ENV_FILE.is_file():
    for raw in ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.removeprefix("export ").split("=", 1)
            if k.strip():
                os.environ[k.strip()] = os.path.expandvars(v.strip().strip('"').strip("'"))

if "--log" in sys.argv:
    sys.argv.remove("--log")
    log = Path(os.environ.get("BROWSER_RECALL_LOG", Path.home() / ".local/share/browser-recall/server.log"))
    log.parent.mkdir(parents=True, exist_ok=True)
    if log.exists() and log.stat().st_size > 5_000_000:
        log.replace(log.with_suffix(".log.1"))
    sys.stdout = sys.stderr = open(log, "a", buffering=1, encoding="utf-8", errors="replace")

os.chdir(HERE)
sys.path.insert(0, str(HERE))
runpy.run_path(str(HERE / "server.py"), run_name="__main__")
