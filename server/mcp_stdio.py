"""stdio -> Streamable HTTP adapter for the Recall Server's MCP endpoint (stdlib only).

For MCP clients that only launch local commands (e.g. Claude Desktop):
    python mcp_stdio.py [--url http://127.0.0.1:8765/mcp]
Reads newline-delimited JSON-RPC on stdin, POSTs each message to the Recall Server, writes replies to stdout.
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request

URL = os.environ.get("RECALL_MCP_URL") or f"http://127.0.0.1:{os.environ.get('BRIDGE_PORT', '8765')}/mcp"
if "--url" in sys.argv:
    URL = sys.argv[sys.argv.index("--url") + 1]


def post(msg: dict) -> dict | None:
    req = urllib.request.Request(URL, data=json.dumps(msg).encode(), method="POST",
                                 headers={"content-type": "application/json", "accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            body = r.read()
            return json.loads(body) if body.strip() else None
    except (urllib.error.URLError, OSError, ValueError) as e:
        if "id" not in msg:
            return None
        return {"jsonrpc": "2.0", "id": msg["id"], "error": {
            "code": -32000,
            "message": f"Recall Server not reachable at {URL} ({e}). Start it with `browser-recall start`."}}


def main() -> None:
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            out.write(json.dumps({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}) + "\n")
            out.flush()
            continue
        for m in (msg if isinstance(msg, list) else [msg]):
            resp = post(m)
            if resp is not None:
                out.write(json.dumps(resp) + "\n")
                out.flush()


if __name__ == "__main__":
    main()
