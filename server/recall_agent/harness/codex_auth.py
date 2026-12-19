"""OpenAI models through the owner's ChatGPT (Codex) subscription login, for `eval --harness pi --provider openai-codex`.

pi's built-in `openai-codex` provider speaks the Codex Responses API (chatgpt.com/backend-api/codex/responses). The
credential never enters pi or its bash: pi's models.json points the provider at CodexProxy (127.0.0.1, this process)
and gives it a placeholder key, an unsigned JWT that carries only the ChatGPT account id (pi reads the
chatgpt-account-id header from it). The proxy swaps in the real access token from the Codex CLI login
($CODEX_HOME/auth.json, default ~/.codex), refreshing it centrally when it is about to expire (written back in the
Codex CLI's format, so the CLI keeps working), and keeps the rate-limit headers of every answer (`rate_limits`).
pi uses SSE (settings transport "sse"): the proxy does not relay WebSockets.

No-refresh mode (CODEX_NO_REFRESH=1, for remote workers such as runs/calib/luna_modal.py): the proxy uses the access
token in auth.json as is and never refreshes or writes the file (OpenAI refresh tokens rotate, so a remote refresh
would log the owner's machine out); an expired token is an error.
"""
from __future__ import annotations

import asyncio
import base64
import contextlib
import datetime
import json
import random
import os
import time
from pathlib import Path

from .recall_client import free_port

UPSTREAM = "https://chatgpt.com/backend-api"
TOKEN_URL = "https://auth.openai.com/oauth/token"
CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"  # the Codex CLI's (and pi's) OAuth client
REFRESH_MARGIN_S = 600
_HOP = {"host", "authorization", "chatgpt-account-id", "content-length", "connection", "transfer-encoding",
        "keep-alive", "upgrade", "proxy-authorization", "te", "trailer"}


def _b64(d: dict) -> str:
    return base64.urlsafe_b64encode(json.dumps(d, separators=(",", ":")).encode()).decode().rstrip("=")


def jwt_claims(token: str) -> dict:
    try:
        p = token.split(".")[1]
        return json.loads(base64.urlsafe_b64decode(p + "=" * (-len(p) % 4)))
    except (IndexError, ValueError):
        return {}


def placeholder_key(account_id: str) -> str:
    """What pi gets as its openai-codex key: JWT-shaped, no signature, only the account id claim."""
    return ".".join([_b64({"alg": "none"}), _b64({"https://api.openai.com/auth": {"chatgpt_account_id": account_id}}), "x"])


def no_refresh() -> bool:
    return os.environ.get("CODEX_NO_REFRESH", "") not in ("", "0")


def codex_auth_path() -> Path:
    return Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "auth.json"


class CodexCredentials:
    """The Codex CLI's ChatGPT login: access token and account id, refreshed when it expires within REFRESH_MARGIN_S."""

    def __init__(self, path: Path | None = None):
        self.path = path or codex_auth_path()
        self._lock = asyncio.Lock()

    def _load(self) -> dict:
        try:
            d = json.loads(self.path.read_text())
        except (OSError, json.JSONDecodeError) as e:
            raise RuntimeError(f"no Codex login at {self.path} (run `codex login`): {type(e).__name__}") from None
        if not (d.get("tokens") or {}).get("access_token"):
            raise RuntimeError(f"{self.path} has no ChatGPT tokens (auth_mode {d.get('auth_mode')!r}; run `codex login`)")
        return d

    def account_id(self) -> str:
        t = self._load()["tokens"]
        return t.get("account_id") or jwt_claims(t["access_token"]).get("https://api.openai.com/auth", {}).get("chatgpt_account_id")

    async def access_token(self) -> str:
        async with self._lock:
            d = self._load()
            tok = d["tokens"]["access_token"]
            if jwt_claims(tok).get("exp", 0) - time.time() > REFRESH_MARGIN_S:
                return tok
            if no_refresh():
                if jwt_claims(tok).get("exp", 0) - time.time() > 30:
                    return tok
                raise RuntimeError("Codex access token expired (no-refresh mode: refresh on the owner's machine)")
            return await self._refresh(d)

    async def _refresh(self, d: dict) -> str:
        import httpx

        async with httpx.AsyncClient(timeout=60) as c:
            r = await c.post(TOKEN_URL, data={"grant_type": "refresh_token", "client_id": CLIENT_ID,
                                              "refresh_token": d["tokens"]["refresh_token"]})
        if r.status_code != 200:
            raise RuntimeError(f"Codex token refresh failed ({r.status_code}); run `codex login`")
        j = r.json()
        d["tokens"].update({k: j[v] for k, v in (("access_token", "access_token"), ("refresh_token", "refresh_token"),
                                                  ("id_token", "id_token")) if j.get(v)})
        d["last_refresh"] = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(d, indent=2))
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)
        return d["tokens"]["access_token"]


def _rate_headers(headers) -> dict:
    return {k.lower(): v for k, v in headers.items()
            if k.lower().startswith(("x-codex-", "x-ratelimit-", "retry-after")) and k.lower() != "x-codex-turn-state" or k.lower() == "openai-processing-ms"}


class CodexProxy:
    """127.0.0.1 relay to the Codex backend that adds the real credential. One per eval process (codex_proxy())."""

    def __init__(self, creds: CodexCredentials | None = None, upstream: str | None = None):
        self.creds = creds or CodexCredentials()
        self.upstream = (upstream or UPSTREAM).rstrip("/")
        self.port: int | None = None
        self.n_requests = self.n_429 = 0
        self.rate_limits: dict = {}  # the newest answer's rate-limit headers
        self._server = self._task = self._client = None

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    async def start(self) -> "CodexProxy":
        if self._task is not None:
            return self
        import httpx
        import uvicorn
        from starlette.applications import Starlette
        from starlette.routing import Route

        class _Server(uvicorn.Server):
            @contextlib.contextmanager
            def capture_signals(self):
                yield

        self._client = httpx.AsyncClient(timeout=httpx.Timeout(600, connect=30))
        app = Starlette(routes=[Route("/{path:path}", self._relay, methods=["POST", "GET"])])
        self.port = free_port()
        self._server = _Server(uvicorn.Config(app, host="127.0.0.1", port=self.port, log_level="warning",
                                              lifespan="off", access_log=False, ws="none"))
        self._task = asyncio.ensure_future(self._server.serve())
        for _ in range(500):
            if self._server.started:
                return self
            if self._task.done():
                self._task.result()
            await asyncio.sleep(0.01)
        raise RuntimeError("codex proxy did not start")

    async def stop(self):
        if self._server is not None:
            self._server.should_exit = True
            with contextlib.suppress(Exception):
                await asyncio.wait_for(self._task, 10)
        if self._client is not None:
            await self._client.aclose()
        self._server = self._task = self._client = None

    async def _relay(self, request):
        from starlette.background import BackgroundTask
        from starlette.responses import Response, StreamingResponse

        headers = {k: v for k, v in request.headers.items() if k.lower() not in _HOP}
        try:
            headers["authorization"] = f"Bearer {await self.creds.access_token()}"
            headers["chatgpt-account-id"] = self.creds.account_id()
        except RuntimeError as e:
            return Response(json.dumps({"error": {"message": str(e)}}), status_code=401, media_type="application/json")
        url = f"{self.upstream}/{request.path_params['path']}"
        body = await request.body()
        # Burst rate limits (429 with a short Retry-After, reported as "usage limit") are waited out here instead of
        # failing the episode: up to RETRY_429 tries, sleeping Retry-After (capped) plus jitter. Long waits pass through.
        for attempt in range(RETRY_429 + 1):
            req = self._client.build_request(request.method, url, headers=headers, content=body,
                                             params=request.query_params)
            r = await self._client.send(req, stream=True)
            self.n_requests += 1
            self.n_429 += r.status_code == 429
            wait = _retry_after(r.headers)
            if r.status_code != 429 or attempt == RETRY_429 or wait is None or wait > MAX_WAIT_429:
                break
            await r.aclose()
            await asyncio.sleep(wait + random.uniform(0, 1 + wait))
        if rl := _rate_headers(r.headers):
            self.rate_limits = rl
        out = {k: v for k, v in r.headers.items() if k.lower() not in _HOP}
        return StreamingResponse(r.aiter_raw(), status_code=r.status_code, headers=out, background=BackgroundTask(r.aclose))


RETRY_429, MAX_WAIT_429 = 8, 120


def _retry_after(h) -> float | None:
    try:
        return float(h.get("retry-after"))
    except (TypeError, ValueError):
        return None


_PROXY: CodexProxy | None = None


async def codex_proxy() -> CodexProxy:
    global _PROXY
    if _PROXY is None:
        _PROXY = CodexProxy()
    return await _PROXY.start()


async def stop_codex_proxy():
    global _PROXY
    if _PROXY is not None:
        await _PROXY.stop()
        _PROXY = None
