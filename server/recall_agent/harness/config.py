"""Harness settings that decide what the model sees each turn (context use). Defaults live here; a sweep or an
ablation overrides them for one process:

  RECALL_HARNESS='{"max_context_chars": 80000, "diff_snapshots": true}' python -m recall_agent.eval ...

Every eval/rollout row records the settings it ran with (`harness`).
"""
from __future__ import annotations

import json
import os
from dataclasses import asdict, dataclass, fields, replace


@dataclass(frozen=True)
class HarnessConfig:
    max_context_chars: int = 40000  # compaction starts once the conversation text passes this (about 10k tokens)
    keep_snapshots: int = 2         # newest page snapshots left whole when compacting; older ones become a digest
    digest_text_chars: int = 0      # page text kept in a digest, after its title, url and ids (0 = none)
    # hard token budget of every request (agent.compact): context_window - (max_tokens or reply_reserve) - budget_margin
    context_window: int = 32768     # the serving window (vLLM max_model_len) in Inkling tokens
    reply_reserve: int = 4096       # tokens left for the reply when the request sets no max_tokens
    budget_margin: int = 256        # slack for the per-message token estimate (it over-counts; see agent.request_tokens)
    keep_reasoning_turns: int = 2   # over budget: the newest K assistant turns keep their reasoning, older ones lose it first
    max_elements: int = 150         # interactive elements per snapshot part (the largest sim page, /network, has 93)
    max_text: int = 4000            # chars of page text per snapshot part (long forum threads passed 2500)
    max_resp_get: int = 3000        # chars returned from a replayed GET (a list page)
    diff_snapshots: bool = False    # after click/type/select on the same page, return only what changed
    # recall layer: "cdp" (pure-CDP SQLite capture + 2-tool MCP query/request), "browser_recall" (legacy Node daemon
    # serving recall_lookup / recall_replay), or "python" (harness/recorder.py + replay.py).
    recall_backend: str = "cdp"


def load(env: str | None = None) -> HarnessConfig:
    raw = json.loads(env if env is not None else os.environ.get("RECALL_HARNESS") or "{}")
    unknown = set(raw) - {f.name for f in fields(HarnessConfig)}
    if unknown:
        raise ValueError(f"unknown harness settings: {sorted(unknown)}")
    cfg = replace(HarnessConfig(), **raw)
    if cfg.recall_backend not in ("cdp", "browser_recall", "python"):
        raise ValueError(f"recall_backend must be 'cdp', 'browser_recall' or 'python', not {cfg.recall_backend!r}")
    return cfg


CFG = load()


def as_dict() -> dict:
    return asdict(CFG)
