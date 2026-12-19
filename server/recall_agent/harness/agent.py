"""Agent loop against an OpenAI-compatible endpoint, with snapshot compaction and per-episode stats."""
from __future__ import annotations

import re
import asyncio
import json
import time
from collections import Counter
from functools import lru_cache

from openai import APIConnectionError, APITimeoutError, AsyncOpenAI, InternalServerError, RateLimitError

from . import config
from .tools import BROWSER_TOOLS, TOOLS, ToolEnv

# Bumped when the harness changes what an episode does without changing the prompt, tools or settings (eval.harness_rev).
# 2: browser-recall daemon as the recall layer (cards and replay over MCP), ordered success check, unverified replays.
HARNESS_VERSION = "3"  # 3: a value echoed from a page's own URL query no longer counts as prefilled (filter params stay required)

SYSTEM_PROMPT = """You are a web agent. You work in a browser that is already logged in to a local web app.
Tools: browser_* drive the page by element refs from snapshots; recall_lookup / recall_replay reuse backend requests
recorded on earlier visits; python runs code; done ends the episode.
How to work:
1. In your first turn call recall_lookup(site, intent), together with any reads the task already names (snapshot,
   or browser_open of a page or search URL it points to). If a card clearly matches the needed action, call
   recall_replay with this task's values for its params, and check `check_passed`. Several actions may need several
   replays. Params marked req must be given; a param listing "one of" takes only those values; optional params you
   leave out are not sent (never copy a card's example values you do not mean to set). A GET card also accepts
   extra query params (e.g. page=2 or a filter).
2. If no card matches, or a replay fails, do the task in the browser (snapshot, click, type, select).
3. Never invent card ids, endpoints or facts. Use exact values from the task.
4. Turns are limited. Batch independent actions: one turn may hold several tool calls (for example one
   recall_replay per target item). Batch independent reads too: open every page you already know you need (detail
   pages, list pages, searches) in one turn. When you know a page's URL pattern, open the search/filter URL
   (e.g. ?q=word&page=2) instead of typing into a search box.
5. `check_passed: True` means the action succeeded: do not open pages to verify it. Reply to the user after the last
   replay batch, as soon as every target is handled.
6. Never re-open a page you already read. Old snapshots are shortened to a one-line digest (title, url, ids)
   marked "already read"; use what you learned from them.
7. When finished, reply to the user. For a question, give the requested answer.
8. If the task cannot be done as stated (for example the item or user it names does not exist), change nothing and
   explain why it is not possible in your reply."""

_DIGEST_IDS = re.compile(r"-> (/\S*\d\S*)|(?<![\w])#([\w-]*\d[\w-]*)")


def digest(content: str, max_ids: int = 300) -> str:
    """One line for an elided snapshot: title, url and the id-bearing links/element ids it showed."""
    content = content or ""
    head = " | ".join(content.splitlines()[:2])
    if not content.startswith("title:"):  # an error, not a page
        return f"[old snapshot elided] {head}"
    elements = content.split("\ntext:\n", 1)[0]
    ids = list(dict.fromkeys(m.group(1) or "#" + m.group(2) for m in _DIGEST_IDS.finditer(elements)))
    out = f"[old snapshot elided] already read, do not reopen: {head}"
    if ids:
        s = " ".join(ids)
        out += " | ids: " + (s if len(s) <= max_ids else s[:max_ids].rsplit(" ", 1)[0] + " …")
    n = config.CFG.digest_text_chars
    if n and "\ntext:\n" in content:
        text = re.sub(r"\s*\n\s*", " / ", content.split("\ntext:\n", 1)[1].strip())  # page text is one line per row
        out += " | text: " + (text if len(text) <= n else text[:n].rsplit(" ", 1)[0] + " …")
    return out


def digest_output(content: str, name: str | None) -> str:
    """A short form of an older non-snapshot tool result: a replay keeps its status line and the start of its
    response, a lookup keeps each card's id/endpoint and params, anything else its first few hundred chars."""
    content = content or ""
    if name == "recall_lookup" and content.startswith("card "):
        keep = [ln for ln in content.splitlines() if ln.startswith(("card ", "params: "))]
        return "[older lookup shortened: csrf/effect/check lines dropped]\n" + "\n".join(keep)
    n = 300
    if len(content) <= n + 80:
        return content
    what = "replay output" if name == "recall_replay" else "tool output"
    return f"[older {what} shortened, already read: {len(content) - n} of {len(content)} chars cut] " + content[:n] + " …"


# ---------------------------------------------------------------- token budget
TOKENIZER = "thinkingmachines/Inkling-2-Mini"
CHARS_PER_TOKEN = 2.0  # fallback without the tokenizer: below the densest content measured (2.3 chars/token)
MSG_OVERHEAD, CALL_OVERHEAD = 8, 24  # template tokens per message / per tool call, rounded up (measured: 3-5 / 12-18)
_tok_cache: dict[str, int] = {}


@lru_cache(1)
def _tokenizer():
    """The Inkling tokenizer (tokenizer.json from the Hugging Face cache, fetched once if missing), or None when it
    cannot be loaded; then a char estimate is used."""
    try:
        from huggingface_hub import hf_hub_download
        from tokenizers import Tokenizer
        try:
            path = hf_hub_download(TOKENIZER, "tokenizer.json", local_files_only=True)  # no hub round trip when cached
        except Exception:
            path = hf_hub_download(TOKENIZER, "tokenizer.json")
        return Tokenizer.from_file(path)
    except Exception:
        return None


def text_tokens(s: str) -> int:
    if not s:
        return 0
    n = _tok_cache.get(s)
    if n is None:
        tok = _tokenizer()
        n = len(tok.encode(s, add_special_tokens=False).ids) if tok is not None else int(len(s) / CHARS_PER_TOKEN) + 1
        if len(_tok_cache) > 50000:
            _tok_cache.clear()
        _tok_cache[s] = n
    return n


@lru_cache(1)
def tools_tokens() -> int:
    """Tokens the tool schemas and the template's fixed preamble add to every request (the template renders the
    schemas as JSON; measured: the JSON dump over-counts the rendered schemas by about 50 tokens)."""
    return text_tokens(json.dumps(TOOLS)) + 64


def message_tokens(m: dict) -> int:
    """Upper estimate of one message's rendered tokens: content, reasoning, tool-call names and arguments."""
    n = MSG_OVERHEAD + text_tokens(str(m.get("content") or "")) + text_tokens(m.get("reasoning_content") or "")
    for tc in m.get("tool_calls") or []:
        f = tc.get("function") or {}
        a = f.get("arguments")
        n += CALL_OVERHEAD + 2 * text_tokens(f.get("name") or "") + text_tokens(a if isinstance(a, str) else json.dumps(a))
    return n


def request_tokens(messages: list[dict]) -> int:
    """Rendered size of a request (tools + messages) in Inkling tokens; over-counts by a few tokens per message."""
    return tools_tokens() + sum(message_tokens(m) for m in messages)


def request_budget(max_tokens: int | None = None) -> int:
    """Most tokens a request may hold: the serving window minus the reply and a margin for the estimate."""
    c = config.CFG
    return c.context_window - (max_tokens or c.reply_reserve) - c.budget_margin


CUT_NOTICE = ("\n… [cut to fit the context window: this result is ~{n} tokens and {cut} more chars are not shown. "
              "This turn's results were too large to show whole. Read less per call: one page per turn, a search/filter "
              "URL or page=N, browser_snapshot with part=N, or a GET replay with filter params.]")


def _cut(content: str, keep_tokens: int, n: int) -> str:
    """content cut to about keep_tokens tokens, with an explicit notice of what was cut and how to read it."""
    keep = max(0, int(len(content) * keep_tokens / max(n, 1)))
    cut = content[:keep]
    if "\n" in cut[keep // 2:]:
        cut = cut[: cut.rfind("\n")]
    return cut + CUT_NOTICE.format(n=n, cut=len(content) - len(cut))


def compact(messages: list[dict], snap_idx: list[int], max_chars: int | None = None,
            budget: int | None = None) -> list[dict]:
    """The context sent to the model.

    1. Once the conversation text passes max_chars, all but the newest keep_snapshots snapshots become a one-line digest.
    2. The request must fit `budget` tokens (default: request_budget()). Over it, in this order:
       older assistant turns lose their reasoning (the newest keep_reasoning_turns keep it); older snapshots and replay
       outputs become digests, oldest first; then other older tool outputs; then the remaining older reasoning; and only
       then the results of the latest turn (which the model has not seen) are cut, each with an explicit notice.
    Tool results of the latest assistant turn otherwise always stay whole, however many pages that turn opened."""
    cfg = config.CFG
    max_chars = cfg.max_context_chars if max_chars is None else max_chars
    last = max((i for i, m in enumerate(messages) if m.get("role") == "assistant"), default=None)
    unseen = {i for i in snap_idx if last is not None and i > last}
    out = list(messages)
    if sum(len(str(m.get("content") or "")) for m in messages) > max_chars:
        keep = cfg.keep_snapshots
        for i in set(snap_idx[:-keep] if keep else snap_idx) - unseen:
            out[i] = {**out[i], "content": digest(out[i]["content"])}

    budget = request_budget() if budget is None else budget
    sizes = [message_tokens(m) for m in out]
    total = tools_tokens() + sum(sizes)

    def put(i: int, m: dict) -> bool:
        nonlocal total
        out[i] = m
        new = message_tokens(m)
        total += new - sizes[i]
        sizes[i] = new
        return total <= budget

    if total <= budget:
        return out
    asst = [i for i, m in enumerate(out) if m.get("role") == "assistant"]
    k = cfg.keep_reasoning_turns
    names = {tc.get("id"): (tc.get("function") or {}).get("name") for i in asst for tc in out[i].get("tool_calls") or []}
    fresh = [i for i, m in enumerate(out) if m.get("role") == "tool" and last is not None and i > last]
    old_tools = [i for i, m in enumerate(out) if m.get("role") == "tool" and i not in fresh]
    snaps = set(snap_idx)

    def drop_reasoning(idx):
        return any(put(i, {x: v for x, v in out[i].items() if x not in ("reasoning_content", "reasoning")})
                   for i in idx if out[i].get("reasoning_content") or out[i].get("reasoning"))

    def shorten(idx):
        for i in idx:
            c = str(out[i].get("content") or "")
            d = digest(c) if i in snaps else digest_output(c, names.get(out[i].get("tool_call_id")))
            if len(d) < len(c) and put(i, {**out[i], "content": d}):
                return True
        return False

    page_like = [i for i in old_tools if i in snaps or names.get(out[i].get("tool_call_id")) == "recall_replay"]
    if (drop_reasoning(asst[:-k] if k else asst) or shorten(page_like)
            or shorten([i for i in old_tools if i not in page_like]) or drop_reasoning(asst[:-1])):
        return out
    # the fresh batch alone is too large: give each result an equal share of what is left, cut those above it
    orig = {i: (str(out[i].get("content") or ""), sizes[i]) for i in fresh}
    for attempt in range(6):
        room = budget - (total - sum(sizes[i] for i in fresh))
        share = int(_fair_share([orig[i][1] for i in fresh], room) * 0.9 ** attempt)
        for i in fresh:
            c, n = orig[i]
            if n > share:
                put(i, {**out[i], "content": _cut(c, max(0, share - MSG_OVERHEAD - 100), n)})
        if total <= budget:
            return out
    # last resort (an over-long system prompt, task or assistant text): no reasoning, then halve the longest texts
    drop_reasoning(asst)
    while total > budget:
        i = max(range(len(out)), key=lambda j: len(str(out[j].get("content") or "")))
        c = str(out[i].get("content") or "")
        if len(c) < 400:
            break
        put(i, {**out[i], "content": c[: len(c) // 2] + " …[cut]"})
    return out


def _fair_share(sizes: list[int], room: int) -> int:
    """Largest per-item cap s such that sum(min(size, s)) <= room (water-filling)."""
    if not sizes:
        return room
    left, n = room, len(sizes)
    for x in sorted(sizes):
        if x * n > left:
            return max(0, left // n)
        left -= x
        n -= 1
    return max(sizes)


def reasoning_of(msg) -> str:
    """The turn's reasoning text from an OpenAI-compatible message (vLLM: `reasoning`; older servers/APIs:
    `reasoning_content`); "" if none."""
    for k in ("reasoning_content", "reasoning"):
        v = getattr(msg, k, None)
        if v is None and getattr(msg, "model_extra", None):
            v = msg.model_extra.get(k)
        if isinstance(v, str) and v:
            return v
    return ""


def to_wire(messages: list[dict]) -> list[dict]:
    """Messages as sent to the server. Inkling-2-Mini's chat template renders `reasoning_content` of every earlier
    assistant turn (it does not drop old reasoning), so each assistant turn's reasoning goes back with it: under
    `reasoning` (the field vLLM reads from requests and hands to the template as `reasoning_content`) and under
    `reasoning_content` (older servers/APIs)."""
    return [{**m, "reasoning": m["reasoning_content"]} if m.get("role") == "assistant" and m.get("reasoning_content") else m
            for m in messages]


MAX_NUDGES = 3
TEXT_DONE = re.compile(r'\bdone\s*(?:\(\s*)?(\{.*?\})?\s*\)?\s*\.?\s*$', re.S)  # Archived transcript parser.


async def run_episode(client: AsyncOpenAI, model: str, env: ToolEnv, user_prompt: str, *, temperature: float = 0.0,
                      seed: int | None = None, max_turns: int = 30, max_tokens: int | None = None,
                      max_context_chars: int | None = None, extra_body: dict | None = None) -> dict:
    messages = [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": user_prompt}]
    snap_idx: list[int] = []
    by_name: Counter = Counter()
    st = {"prompt_tokens": 0, "completion_tokens": 0, "reasoning_chars": 0, "model_time_s": 0.0, "n_turns": 0, "error": None,
          "max_request_tokens": 0}
    kw = {"temperature": temperature, **({"seed": seed} if seed is not None else {}),
          **({"max_tokens": max_tokens} if max_tokens else {}), **({"extra_body": extra_body} if extra_body else {})}
    nudges = 0
    for _ in range(max_turns):
        st["n_turns"] += 1
        resp = None
        for attempt in range(3):
            t0 = time.monotonic()
            try:
                sent = compact(messages, snap_idx, max_context_chars, budget=request_budget(max_tokens))
                st["max_request_tokens"] = max(st["max_request_tokens"], request_tokens(sent))
                resp = await client.chat.completions.create(model=model, messages=to_wire(sent), tools=TOOLS,
                                                            tool_choice="auto", **kw)
                break
            except Exception as e:
                st["error"] = f"model call failed: {type(e).__name__}: {str(e)[:300]}"
                if not isinstance(e, (APIConnectionError, APITimeoutError, InternalServerError, RateLimitError)):
                    break
                await asyncio.sleep(2 * (attempt + 1))
            finally:
                st["model_time_s"] += time.monotonic() - t0
        if resp is None or not resp.choices:
            st["error"] = st["error"] or "model returned no choices"
            break
        st["error"] = None
        if resp.usage:
            st["prompt_tokens"] += resp.usage.prompt_tokens or 0
            st["completion_tokens"] += resp.usage.completion_tokens or 0
        msg = resp.choices[0].message
        am = {"role": "assistant", "content": msg.content or ""}
        reasoning = reasoning_of(msg)
        if reasoning:  # logged in the trajectory, counted, and sent back with this turn (see to_wire)
            am["reasoning_content"] = reasoning
            st["reasoning_chars"] += len(reasoning)
        if msg.tool_calls:
            am["tool_calls"] = [{"id": tc.id, "type": "function",
                                 "function": {"name": tc.function.name, "arguments": tc.function.arguments or "{}"}}
                                for tc in msg.tool_calls]
        messages.append(am)
        if not msg.tool_calls:
            if resp.choices[0].finish_reason != "length" and am["content"].strip():
                env.answer, env.done = am["content"].strip(), True
                break
            nudges += 1
            if nudges >= MAX_NUDGES:
                st["error"] = f"no tool call in {MAX_NUDGES} consecutive turns"
                break
            messages.append({"role": "user", "content": "Continue."})
            continue
        nudges = 0
        for tc in am["tool_calls"]:
            name = tc["function"]["name"]
            if env.done:  # every tool call still gets a reply so the trajectory stays well-formed
                messages.append({"role": "tool", "tool_call_id": tc["id"], "content": "skipped: episode already finished"})
                continue
            by_name[name] += 1
            try:
                args = json.loads(tc["function"]["arguments"] or "{}")
                out = await env.call(name, args if isinstance(args, dict) else {})
            except json.JSONDecodeError as e:
                out = f"error: arguments are not valid JSON ({e})"
            if name in BROWSER_TOOLS:
                snap_idx.append(len(messages))
            messages.append({"role": "tool", "tool_call_id": tc["id"], "content": out})
        if env.done:
            break
    else:
        st["error"] = st["error"] or f"max turns ({max_turns}) reached"
    return {
        "answer": env.answer, "finished": env.done, **st,
        "n_tool_calls": sum(by_name.values()), "tool_calls_by_name": dict(by_name),
        "n_browser_actions": sum(v for k, v in by_name.items() if k in BROWSER_TOOLS),
        "n_replays": env.n_replays, "n_replay_failures": env.n_replay_failures,
        "trajectory": messages,
    }
