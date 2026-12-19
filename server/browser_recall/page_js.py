"""The in-page JS shared by the recorder's snapshots, Halo's eval harness and the Node daemon's replay.

One source file: replay-page-js.json next to this module (daemon/replay-page-js.js reads the same file).
"""
from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

PAGE_JS_FILE = Path(__file__).with_name("replay-page-js.json")


@lru_cache(maxsize=None)
def page_js() -> dict[str, str]:
    """PAGE_JS (snapshot/render text rules), TOKEN_JS, FORM_JS, FETCH_JS, RENDER_JS (PAGE_JS embedded) and CSP."""
    d = json.loads(PAGE_JS_FILE.read_text(encoding="utf-8"))
    d["RENDER_JS"] = d["RENDER_JS"].replace("__PAGE_JS__", d["PAGE_JS"])
    return d
