"""Thin wrapper around the unified SQLite capture store (`browser_recall.store`)."""
from __future__ import annotations

import json
import sys

from browser_recall.store import DEFAULT_PATH, SCHEMA, Store

__all__ = ["DEFAULT_PATH", "SCHEMA", "Store"]

if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "stats"
    s = Store()
    if cmd == "stats":
        print(json.dumps(s.stats(), indent=2))
    elif cmd == "optimize":
        print(json.dumps(s.optimize(vacuum="--no-vacuum" not in sys.argv), indent=2))
    elif cmd == "clear":
        s.clear(sys.argv[2] if len(sys.argv) > 2 else None)
        print("cleared")
    elif cmd == "export":
        args = sys.argv[2:]
        dest = args[0] if args and not args[0].startswith("--") else "-"
        opt = lambda f: args[args.index(f) + 1] if f in args else None
        with (sys.stdout if dest == "-" else open(dest, "w")) as f:
            n = s.export(f, float(opt("--since") or 0), opt("--origin"))
        print(f"exported {n} requests", file=sys.stderr)
    else:
        sys.exit("usage: capture.py [stats | optimize [--no-vacuum] | clear [HOST] | export OUT.jsonl [--since EPOCH] [--origin ORIGIN]]")
