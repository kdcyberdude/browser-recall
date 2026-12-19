"""Start the Browser Recall Server for autostart (systemd / launchd / Windows Task Scheduler).

Same as `python server.py`, plus:
  * BROWSER_RECALL_DIR points at this checkout (the shared page JS lives in daemon/replay-page-js.json);
  * with --log (used by autostart), stdout/stderr go to ~/.local/share/browser-recall/server.log
    (rotated at 5 MB), which also keeps `pythonw.exe` on Windows from failing on a missing console.
"""
from __future__ import annotations

import os
import runpy
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
os.environ.setdefault("BROWSER_RECALL_DIR", str(HERE.parent))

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
