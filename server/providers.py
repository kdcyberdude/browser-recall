"""Model providers for the Recall Server: which model drives a task, and how it is reached.

  openai     OpenAI API (GPT-6 / GPT-5 / GPT-4.1 / o-series) — Responses API for GPT-5+/6+/o*, Chat Completions for GPT-4*.
  anthropic  Anthropic API (Claude Sonnet / Opus / Haiku) — native Messages API with tool calling.
  codex      ChatGPT login, through the official `codex` CLI (sign in once with `codex login`).
  api        Any OpenAI-compatible hosted API (Mistral, OpenRouter, Gemini OpenAI-compat, ...).
  agy        Antigravity login, through the official `agy` CLI (sign in once with `agy login`).
  local      An OpenAI-compatible server you run (vLLM etc.): the trained Halo model. Defaults come from RECALL_* env.

Settings live in ~/.config/browser-recall/settings.json (mode 600). API keys are write-only: never sent back to
the extension.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import tempfile
from pathlib import Path
from types import SimpleNamespace

import httpx
from openai import AsyncOpenAI


def load_dotenv() -> None:
    """Load key=value pairs from server/.env and the checkout root .env without overwriting existing env vars."""
    here = Path(__file__).resolve().parent
    for cand in (here / ".env", here.parent / ".env"):  # server/.env, then the checkout root
        if not cand.is_file():
            continue
        try:
            for raw in cand.read_text().splitlines():
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k and v:
                    os.environ.setdefault(k, v)
        except Exception:
            pass


load_dotenv()

SETTINGS_PATH = Path(os.environ.get("BROWSER_RECALL_SETTINGS", Path.home() / ".config/browser-recall/settings.json"))
CLI_TIMEOUT_S = 240

NAMES = {
    "openai": "OpenAI",
    "anthropic": "Anthropic · Claude",
    "codex": "ChatGPT · Codex",
    "api": "OpenAI-compatible API",
    "agy": "Antigravity",
    "local": "Halo (local server)",
}
SUBTITLES = {
    "openai": "GPT-6, GPT-5, GPT-4.1 via OpenAI API",
    "anthropic": "Claude Sonnet, Opus, Haiku via Anthropic API",
    "codex": "Sign in with ChatGPT",
    "api": "Mistral, OpenRouter, Gemini, or any compatible API",
    "agy": "Sign in with Antigravity",
    "local": "Your own OpenAI-compatible server",
}
ORDER = ["openai", "anthropic", "codex", "api", "agy", "local"]
ENDPOINT_PROVIDERS = ("openai", "anthropic", "api", "local")
KEYED_PROVIDERS = ("openai", "anthropic", "api")

OPENAI_NON_CHAT_RE = re.compile(
    r"(audio|tts|whisper|transcribe|realtime|image|dall-e|sora|embedding|moderation|babbage|davinci|omni-moderation|codex-mini)",
    re.I,
)
OPENAI_PREFERRED = [
    "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.4", "gpt-5.5", "gpt-5.2",
    "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.1-sol", "gpt-4.1-mini", "gpt-4.1", "gpt-4o-mini", "gpt-4o",
]
ANTHROPIC_PREFERRED = [
    "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5",
    "claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5",
]


def _provider_defaults(pid: str) -> dict:
    if pid == "openai":
        return {
            "base_url": os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1"),
            "model": os.environ.get("OPENAI_MODEL", "gpt-5.4-mini"),
            "api_key": os.environ.get("OPENAI_API_KEY", ""),
        }
    if pid == "anthropic":
        return {
            "base_url": os.environ.get("ANTHROPIC_BASE_URL", "https://api.anthropic.com"),
            "model": os.environ.get("ANTHROPIC_MODEL", "claude-sonnet-5-5"),
            "api_key": os.environ.get("ANTHROPIC_API_KEY", ""),
        }
    if pid == "api":
        if os.environ.get("MISTRAL_API_KEY"):
            return {
                "base_url": "https://api.mistral.ai/v1",
                "model": os.environ.get("MISTRAL_MODEL", "mistral-medium-latest"),
                "api_key": os.environ.get("MISTRAL_API_KEY", ""),
            }
        return {"base_url": "https://openrouter.ai/api/v1", "model": "", "api_key": ""}
    return {
        "base_url": os.environ.get("RECALL_BASE_URL", "http://127.0.0.1:8000/v1"),
        "model": os.environ.get("RECALL_MODEL", "inkling-2-mini"),
        "api_key": os.environ.get("RECALL_API_KEY", "EMPTY"),
    }


def _default_selection() -> dict:
    """Choose the best working provider automatically when no selection has been saved yet."""
    if os.environ.get("RECALL_BASE_URL"):
        return {"provider": "local", "model": os.environ.get("RECALL_MODEL", "inkling-2-mini")}
    if os.environ.get("OPENAI_API_KEY"):
        return {"provider": "openai", "model": os.environ.get("OPENAI_MODEL", "gpt-5.4-mini")}
    if os.environ.get("ANTHROPIC_API_KEY"):
        return {"provider": "anthropic", "model": os.environ.get("ANTHROPIC_MODEL", "claude-sonnet-5-5")}
    if os.environ.get("MISTRAL_API_KEY"):
        return {"provider": "api", "model": os.environ.get("MISTRAL_MODEL", "mistral-medium-latest")}
    if shutil.which("codex"):
        ms = codex_models()
        return {"provider": "codex", "model": ms[0]["id"] if ms else "gpt-5.6-luna"}
    return {"provider": "local", "model": os.environ.get("RECALL_MODEL", "inkling-2-mini")}


# ------------------------------------------------------------------------------------------- settings
class Settings:
    def __init__(self, path: Path = SETTINGS_PATH):
        self.path = path
        self.data: dict = {}
        try:
            self.data = json.loads(path.read_text())
        except Exception:
            pass
        self.data.setdefault("selected", _default_selection())
        self.data.setdefault("endpoints", {})
        self.data.setdefault("record_incognito", False)
        self.data.setdefault("recording_paused", False)
        self.data.setdefault("cdp_declined", False)

    def save(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, indent=2))
        os.chmod(tmp, 0o600)
        tmp.replace(self.path)

    @property
    def record_incognito(self) -> bool:
        return bool(self.data.get("record_incognito", False))

    def set_record_incognito(self, enabled: bool) -> bool:
        self.data["record_incognito"] = bool(enabled)
        self.save()
        return self.record_incognito

    @property
    def recording_paused(self) -> bool:
        return bool(self.data.get("recording_paused", False))

    def set_recording_paused(self, paused: bool) -> bool:
        self.data["recording_paused"] = bool(paused)
        self.save()
        return self.recording_paused

    @property
    def cdp_declined(self) -> bool:
        return bool(self.data.get("cdp_declined", False))

    def set_cdp_declined(self, declined: bool) -> bool:
        self.data["cdp_declined"] = bool(declined)
        self.save()
        return self.cdp_declined

    @property
    def selected(self) -> dict:
        return self.data["selected"]

    def select(self, provider: str, model: str):
        if provider not in NAMES:
            raise ValueError(f"unknown provider {provider!r}")
        self.data["selected"] = {"provider": provider, "model": model}
        self.save()

    def endpoint(self, pid: str) -> dict:
        defaults = _provider_defaults(pid)
        saved = self.data["endpoints"].get(pid, {})
        out = dict(defaults)
        # Never forward an env default key (e.g. MISTRAL_API_KEY) to a different custom base_url
        if saved.get("base_url") and saved["base_url"].rstrip("/") != (defaults.get("base_url") or "").rstrip("/"):
            out["api_key"] = ""
        out.update({k: v for k, v in saved.items() if v})
        if saved.get("api_key"):
            out["key_source"] = "saved"
        elif out.get("api_key") and out["api_key"] != "EMPTY":
            out["key_source"] = "env"
        else:
            out["key_source"] = ""
        return out

    def set_endpoint(self, pid: str, base_url: str | None, api_key: str | None, model: str | None):
        if pid not in ENDPOINT_PROVIDERS:
            raise ValueError("not an endpoint provider")
        ep = self.data["endpoints"].setdefault(pid, {})
        if base_url is not None:
            ep["base_url"] = base_url.strip()
        if api_key:  # blank keeps the stored key
            ep["api_key"] = api_key.strip()
        if model is not None:
            ep["model"] = model.strip()
        self.save()

    def clear_key(self, pid: str):
        self.data["endpoints"].get(pid, {}).pop("api_key", None)
        self.save()


# ------------------------------------------------------------------------------------------- CLI helpers
async def _run(*argv: str, timeout: float = 20, stdin: bytes | None = None) -> tuple[int, str, str]:
    proc = await asyncio.create_subprocess_exec(
        *argv,
        stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(stdin), timeout)
    except BaseException:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        raise
    return proc.returncode, out.decode(errors="replace"), err.decode(errors="replace")


async def codex_status() -> tuple[bool, str]:
    if not shutil.which("codex"):
        return False, "Codex CLI not installed"
    try:
        rc, out, err = await _run("codex", "login", "status")
    except Exception as e:
        return False, str(e)
    text = (out + err).strip().splitlines()
    return rc == 0, (text[-1] if text else "")


def codex_models() -> list[dict]:
    try:
        d = json.loads((Path(os.environ.get("CODEX_HOME", Path.home() / ".codex")) / "models_cache.json").read_text())
        ms = [m for m in d.get("models", []) if m.get("visibility", "list") == "list"]
        if ms:
            return [{"id": m["slug"], "name": m.get("display_name") or m["slug"]} for m in ms]
    except Exception:
        pass
    return [{"id": "gpt-5.6-luna", "name": "GPT-5.6-Luna"}]


async def agy_status() -> tuple[bool, str]:
    if not shutil.which("agy"):
        return False, "Antigravity CLI not installed"
    try:
        rc, out, err = await _run("agy", "login", "--status")
    except Exception as e:
        return False, str(e)
    text = (out + err).strip().splitlines()
    return rc == 0, (text[-1] if text else "")


async def agy_models() -> list[dict]:
    try:
        rc, out, _ = await _run("agy", "models", timeout=30)
    except Exception:
        return []
    if rc != 0:
        return []
    ms = []
    for line in out.splitlines():
        line = line.strip().lstrip("-*• ").strip()
        if not line or line.lower().startswith(("fetching", "available", "model")):
            continue
        mid = re.split(r"\s{2,}|\s[-–—(]", line)[0].strip()
        ms.append({"id": mid, "name": line if len(line) < 60 else mid})
    return ms


async def start_login(pid: str) -> str:
    """Start the vendor sign-in (opens the browser). Returns immediately; the status is polled by the UI."""
    if pid == "agy":
        exe, argv = shutil.which("agy"), ["login"]
    elif pid == "codex":
        exe, argv = shutil.which("codex"), ["login"]
    else:
        raise ValueError("this provider has no sign-in")
    if not exe:
        raise RuntimeError(f"`{pid}` CLI not found on PATH")
    await asyncio.create_subprocess_exec(
        exe, *argv,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL,
        start_new_session=True,
    )
    return "Finish signing in in the browser window that opened."


async def logout(pid: str):
    exe = shutil.which({"agy": "agy", "codex": "codex"}.get(pid, ""))
    if exe:
        await _run(exe, "logout", timeout=20)


# ------------------------------------------------------------------------------------------- catalog
def _rank_models(ids: list[str], preferred: list[str]) -> list[str]:
    pref_idx = {m: i for i, m in enumerate(preferred)}
    return sorted(ids, key=lambda m: (0, pref_idx[m]) if m in pref_idx else (1, m))


async def _fetch_endpoint_models(pid: str, ep: dict) -> list[dict]:
    base_url = (ep.get("base_url") or "").rstrip("/")
    api_key = ep.get("api_key") or ""
    if pid == "anthropic":
        try:
            async with httpx.AsyncClient(timeout=5.0) as hc:
                r = await hc.get(
                    f"{base_url}/v1/models",
                    headers={"x-api-key": api_key, "anthropic-version": "2023-06-01"},
                )
                if r.status_code == 200:
                    data = r.json().get("data") or []
                    by_id = {m["id"]: m.get("display_name") or m["id"] for m in data if m.get("id")}
                    ranked = _rank_models(list(by_id), ANTHROPIC_PREFERRED)[:40]
                    return [{"id": mid, "name": by_id[mid]} for mid in ranked]
        except Exception:
            pass
        return [{"id": m, "name": m} for m in ANTHROPIC_PREFERRED[:4]]

    try:
        cli = AsyncOpenAI(base_url=base_url, api_key=api_key or "EMPTY", timeout=4, max_retries=0)
        ids = [m.id for m in (await cli.models.list()).data if getattr(m, "id", None)]
        if pid == "openai" or "api.openai.com" in base_url:
            ids = [
                mid for mid in ids
                if mid.startswith(("gpt-4", "gpt-5", "gpt-6", "o1", "o3", "o4"))
                and not OPENAI_NON_CHAT_RE.search(mid)
            ]
            ids = _rank_models(ids, OPENAI_PREFERRED)
        return [{"id": mid, "name": mid} for mid in ids[:60]]
    except Exception:
        return []


async def catalog(st: Settings) -> list[dict]:
    """Every provider with its connection state and models, for the picker."""
    async def endpoint(pid: str):
        ep = st.endpoint(pid)
        needs_key = pid in KEYED_PROVIDERS
        has_key = bool(ep["api_key"]) and ep["api_key"] != "EMPTY"
        ok = bool(ep["base_url"]) and (not needs_key or has_key)
        models = await _fetch_endpoint_models(pid, ep) if ok else []
        if ep["model"] and ep["model"] not in [m["id"] for m in models]:
            models.insert(0, {"id": ep["model"], "name": ep["model"]})
        if pid == "local" and ok:
            # Verify local server is actually reachable so we don't mark a dead :8000 as Ready
            try:
                async with httpx.AsyncClient(timeout=1.5) as hc:
                    r = await hc.get(ep["base_url"].rstrip("/") + "/models")
                    ok = r.status_code < 500
            except Exception:
                ok = False
        detail = ep["base_url"] if ok else ("Add an API key" if needs_key else "Local server not running")
        return {
            "id": pid,
            "connected": ok,
            "base_url": ep["base_url"],
            "has_key": has_key,
            "needs_key": needs_key,
            "key_source": ep.get("key_source", ""),
            "models": models,
            "detail": detail,
        }

    (cx_ok, cx_d), (ag_ok, ag_d) = await asyncio.gather(codex_status(), agy_status())
    ag_models, oai, ant, api, loc = await asyncio.gather(
        agy_models() if ag_ok else asyncio.sleep(0, []),
        endpoint("openai"),
        endpoint("anthropic"),
        endpoint("api"),
        endpoint("local"),
    )
    out = {
        "openai": oai,
        "anthropic": ant,
        "codex": {"id": "codex", "connected": cx_ok, "detail": cx_d, "models": codex_models() if cx_ok else [], "login": True},
        "api": api,
        "agy": {"id": "agy", "connected": ag_ok, "detail": ag_d, "models": ag_models, "login": True},
        "local": loc,
    }
    for pid, p in out.items():
        p.update(name=NAMES[pid], subtitle=SUBTITLES[pid])
    return [out[k] for k in ORDER]


# ------------------------------------------------------------------------------------------- client
def make_client(st: Settings):
    """(client, model, label) for the selected provider. Raises RuntimeError with a plain message if unusable."""
    pid, model = st.selected["provider"], st.selected["model"]
    if pid in ENDPOINT_PROVIDERS:
        ep = st.endpoint(pid)
        model = model or ep["model"]
        if not model:
            raise RuntimeError("Choose a model first.")
        if pid in KEYED_PROVIDERS and not ep["api_key"]:
            raise RuntimeError(f"Add your {NAMES[pid]} API key in Browser Recall settings.")
        if pid == "anthropic":
            return AnthropicMessagesClient(base_url=ep["base_url"], api_key=ep["api_key"]), model, f"{NAMES[pid]} · {model}"
        cli = AsyncOpenAI(base_url=ep["base_url"], api_key=ep["api_key"] or "EMPTY")
        if "api.openai.com" in (ep["base_url"] or "") and re.match(r"^(gpt-5|gpt-6|o[134])", model):
            cli = OpenAIResponsesClient(cli)
        return cli, model, f"{NAMES[pid]} · {model}"
    if pid in ("codex", "agy"):
        if not model:
            raise RuntimeError("Choose a model first.")
        return CLIAgentClient(pid), model, f"{NAMES[pid]} · {model}"
    raise RuntimeError(f"unknown provider {pid!r}")


REPLY_SCHEMA = {
    "type": "object", "additionalProperties": False, "required": ["content", "tool_calls"],
    "properties": {
        "content": {"type": "string"},
        "tool_calls": {
            "type": "array",
            "items": {
                "type": "object", "additionalProperties": False, "required": ["name", "arguments"],
                "properties": {"name": {"type": "string"}, "arguments": {"type": "string"}},
            },
        },
    },
}


def render_prompt(messages: list[dict], tools: list[dict]) -> str:
    spec = []
    for t in tools or []:
        f = t.get("function", t)
        spec.append(f"- {f['name']}: {f.get('description', '')}\n  parameters (JSON schema): {json.dumps(f.get('parameters', {}))}")
    system = "\n\n".join(m["content"] for m in messages if m.get("role") == "system" and isinstance(m.get("content"), str))
    convo = []
    for m in messages:
        role, content = m.get("role"), m.get("content")
        if role == "system":
            continue
        if isinstance(content, list):
            content = "\n".join(p.get("text", "") for p in content if isinstance(p, dict))
        if role == "user":
            convo.append(f"[user]\n{content}")
        elif role == "assistant":
            calls = [f"  call {tc['function']['name']}({tc['function']['arguments']})  id={tc['id']}" for tc in m.get("tool_calls") or []]
            convo.append("[assistant]\n" + (content or "") + ("\n" + "\n".join(calls) if calls else ""))
        elif role == "tool":
            convo.append(f"[tool result id={m.get('tool_call_id')}]\n{content}")
    return (
        "You are the reasoning engine of a browser agent. Do NOT run commands, read files or use any tools of your own: "
        "you only decide the next step.\n\n"
        f"# Agent instructions\n{system}\n\n# Tools you may request\n" + "\n".join(spec) + "\n\n"
        "# Conversation so far\n" + "\n\n".join(convo) + "\n\n"
        "# Your reply\nRespond with ONE JSON object and nothing else: "
        '{"content": "<short note, or the final answer when no tool is needed>", '
        '"tool_calls": [{"name": "<tool>", "arguments": "<JSON-encoded arguments string>"}]}. '
        "Request at most one tool call per turn unless the instructions say otherwise. "
        "When the task is finished, call the finishing tool if there is one; otherwise return no tool_calls."
    )


def parse_reply(text: str) -> dict:
    text = text.strip()
    m = re.search(r"\{.*\}", text, re.S)
    try:
        d = json.loads(m.group(0) if m else text)
        if isinstance(d, dict):
            return d
    except Exception:
        pass
    return {"content": text, "tool_calls": []}


class CLIAgentClient:
    """Chat-completions-shaped client over a vendor CLI (`codex exec` / `agy -p`). One CLI call per agent turn."""

    def __init__(self, pid: str):
        self.pid = pid
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))
        self._n = 0

    async def _create(self, *, model, messages, tools=None, **_):
        prompt = render_prompt(messages, tools)
        with tempfile.TemporaryDirectory(prefix="recall-cli-") as tmp:
            if self.pid == "codex":
                schema, last = Path(tmp, "schema.json"), Path(tmp, "last.txt")
                schema.write_text(json.dumps(REPLY_SCHEMA))
                argv = [
                    "codex", "exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-C", tmp, "-m", model,
                    "--output-schema", str(schema), "-o", str(last), "-",
                ]
                rc, out, err = await _run(*argv, timeout=CLI_TIMEOUT_S, stdin=prompt.encode())
                text = last.read_text() if last.exists() else out
            else:
                argv = ["agy", "-p", "--model", model, "--output-format", "text", "--mode", "plan"]
                rc, out, err = await _run(*argv, prompt, timeout=CLI_TIMEOUT_S)
                text = out
            if rc != 0 and not text.strip():
                raise RuntimeError((err.strip().splitlines() or [f"{self.pid} exited with {rc}"])[-1])
        d = parse_reply(text)
        calls = []
        for tc in d.get("tool_calls") or []:
            args = tc.get("arguments", "{}")
            args = args if isinstance(args, str) else json.dumps(args)
            self._n += 1
            calls.append(SimpleNamespace(id=f"call_{self._n}", type="function", function=SimpleNamespace(name=tc.get("name", ""), arguments=args)))
        msg = SimpleNamespace(role="assistant", content=d.get("content") or "", tool_calls=calls or None, reasoning_content=None)
        n_in, n_out = len(prompt) // 4, len(text) // 4
        return SimpleNamespace(
            choices=[SimpleNamespace(message=msg, finish_reason="tool_calls" if calls else "stop")],
            usage=SimpleNamespace(prompt_tokens=n_in, completion_tokens=n_out),
        )


class AnthropicMessagesClient:
    """Chat-completions-shaped adapter over Anthropic's `/v1/messages` API with full multi-turn tool calling."""

    def __init__(self, base_url: str, api_key: str):
        self.base_url = (base_url or "https://api.anthropic.com").rstrip("/")
        self.api_key = api_key
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    async def _create(self, *, model, messages, tools=None, max_tokens=None, **_):
        system_parts: list[str] = []
        ant_msgs: list[dict] = []

        for m in messages:
            role = m.get("role")
            content = m.get("content")
            if role == "system":
                if isinstance(content, str) and content.strip():
                    system_parts.append(content)
                continue
            if role == "user":
                text = content if isinstance(content, str) else json.dumps(content)
                if ant_msgs and ant_msgs[-1]["role"] == "user" and isinstance(ant_msgs[-1]["content"], list):
                    ant_msgs[-1]["content"].append({"type": "text", "text": text})
                else:
                    ant_msgs.append({"role": "user", "content": text})
            elif role == "assistant":
                blocks: list[dict] = []
                if isinstance(content, str) and content.strip():
                    blocks.append({"type": "text", "text": content})
                for tc in m.get("tool_calls") or []:
                    fn = tc.get("function") or {}
                    raw_args = fn.get("arguments")
                    if isinstance(raw_args, str):
                        try:
                            inp_obj = json.loads(raw_args) if raw_args.strip() else {}
                        except Exception:
                            inp_obj = {}
                    elif isinstance(raw_args, dict):
                        inp_obj = raw_args
                    else:
                        inp_obj = {}
                    blocks.append({
                        "type": "tool_use",
                        "id": tc.get("id") or "toolu_0",
                        "name": fn.get("name") or "",
                        "input": inp_obj,
                    })
                if blocks:
                    ant_msgs.append({"role": "assistant", "content": blocks})
            elif role == "tool":
                block = {
                    "type": "tool_result",
                    "tool_use_id": m.get("tool_call_id") or "toolu_0",
                    "content": content if isinstance(content, str) else json.dumps(content),
                }
                if ant_msgs and ant_msgs[-1]["role"] == "user" and isinstance(ant_msgs[-1]["content"], list):
                    ant_msgs[-1]["content"].append(block)
                else:
                    ant_msgs.append({"role": "user", "content": [block]})

        ant_tools = []
        for t in tools or []:
            f = t.get("function", t)
            schema = f.get("parameters") or {"type": "object", "properties": {}}
            ant_tools.append({
                "name": f["name"],
                "description": f.get("description") or "",
                "input_schema": schema,
            })

        payload: dict = {
            "model": model,
            "max_tokens": int(max_tokens or 4096),
            "messages": ant_msgs,
        }
        if system_parts:
            payload["system"] = "\n\n".join(system_parts)
        if ant_tools:
            payload["tools"] = ant_tools

        async with httpx.AsyncClient(timeout=180.0) as hc:
            r = await hc.post(
                f"{self.base_url}/v1/messages",
                headers={
                    "x-api-key": self.api_key,
                    "anthropic-version": "2023-06-01",
                    "content-type": "application/json",
                },
                json=payload,
            )
            if r.status_code >= 400:
                try:
                    err = r.json().get("error", {}).get("message") or r.text[:300]
                except Exception:
                    err = r.text[:300]
                raise RuntimeError(f"Anthropic API {r.status_code}: {err}")
            data = r.json()

        text_parts: list[str] = []
        calls = []
        for blk in data.get("content") or []:
            btype = blk.get("type")
            if btype == "text" and blk.get("text"):
                text_parts.append(blk["text"])
            elif btype == "tool_use":
                calls.append(SimpleNamespace(
                    id=blk.get("id") or "toolu_0",
                    type="function",
                    function=SimpleNamespace(
                        name=blk.get("name") or "",
                        arguments=json.dumps(blk.get("input") or {}, ensure_ascii=False),
                    ),
                ))

        msg = SimpleNamespace(
            role="assistant",
            content="\n".join(text_parts),
            tool_calls=calls or None,
            reasoning_content=None,
        )
        u = data.get("usage") or {}
        usage = SimpleNamespace(
            prompt_tokens=int(u.get("input_tokens") or 0),
            completion_tokens=int(u.get("output_tokens") or 0),
        )
        return SimpleNamespace(
            choices=[SimpleNamespace(message=msg, finish_reason="tool_calls" if calls else "stop")],
            usage=usage,
        )


class OpenAIResponsesClient:
    """Chat-completions-shaped adapter over OpenAI's `/v1/responses` API (required for gpt-5/6/o* + function tools)."""

    def __init__(self, inner: AsyncOpenAI):
        self.inner = inner
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    async def _create(self, *, model, messages, tools=None, max_tokens=None, **_):
        instructions = []
        inp = []
        for m in messages:
            role = m.get("role")
            content = m.get("content")
            if role == "system":
                if isinstance(content, str) and content.strip():
                    instructions.append(content)
                continue
            if role == "user":
                inp.append({"role": "user", "content": content if isinstance(content, str) else json.dumps(content)})
            elif role == "assistant":
                if isinstance(content, str) and content.strip():
                    inp.append({"role": "assistant", "content": content})
                for tc in m.get("tool_calls") or []:
                    fn = tc.get("function") or {}
                    inp.append({
                        "type": "function_call",
                        "call_id": tc.get("id") or "call_0",
                        "name": fn.get("name") or "",
                        "arguments": fn.get("arguments") if isinstance(fn.get("arguments"), str) else json.dumps(fn.get("arguments") or {}),
                    })
            elif role == "tool":
                inp.append({
                    "type": "function_call_output",
                    "call_id": m.get("tool_call_id") or "call_0",
                    "output": content if isinstance(content, str) else json.dumps(content),
                })

        r_tools = []
        for t in tools or []:
            f = t.get("function", t)
            r_tools.append({
                "type": "function",
                "name": f["name"],
                "description": f.get("description") or "",
                "parameters": f.get("parameters") or {"type": "object", "properties": {}},
            })

        kw = {"model": model, "input": inp}
        if instructions:
            kw["instructions"] = "\n\n".join(instructions)
        if r_tools:
            kw["tools"] = r_tools
        if max_tokens:
            kw["max_output_tokens"] = max_tokens

        resp = await self.inner.responses.create(**kw)
        text_parts, calls = [], []
        for item in resp.output or []:
            itype = getattr(item, "type", "")
            if itype == "function_call":
                calls.append(SimpleNamespace(
                    id=getattr(item, "call_id", None) or getattr(item, "id", "call_0"),
                    type="function",
                    function=SimpleNamespace(name=item.name, arguments=item.arguments or "{}"),
                ))
            elif itype == "message":
                for part in getattr(item, "content", None) or []:
                    if getattr(part, "text", None):
                        text_parts.append(part.text)

        msg = SimpleNamespace(
            role="assistant",
            content="\n".join(text_parts),
            tool_calls=calls or None,
            reasoning_content=None,
        )
        u = getattr(resp, "usage", None)
        usage = SimpleNamespace(
            prompt_tokens=getattr(u, "input_tokens", 0) or 0,
            completion_tokens=getattr(u, "output_tokens", 0) or 0,
        )
        return SimpleNamespace(
            choices=[SimpleNamespace(message=msg, finish_reason="tool_calls" if calls else "stop")],
            usage=usage,
        )
