"""Register the Recall Server's MCP endpoint with AI agents (Linux, macOS, Windows).

    browser-recall mcp install [CLIENT ...]     default: every client found on this machine
    browser-recall mcp uninstall [CLIENT ...]
    browser-recall mcp status

Clients: antigravity, claude-code, codex, cursor, gemini-cli, vscode, windsurf, claude-desktop.
Uses each tool's own CLI when it has one (claude, codex); otherwise edits its JSON config, keeping every other entry
and writing a .browser-recall.bak copy first. Files that are not plain JSON (e.g. with comments) are never rewritten.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

NAME = "browser-recall"
HOME = Path.home()
HERE = Path(__file__).resolve().parent
IS_WIN, IS_MAC = os.name == "nt", sys.platform == "darwin"


def _appdata() -> Path:
    if IS_WIN:
        return Path(os.environ.get("APPDATA", HOME / "AppData/Roaming"))
    if IS_MAC:
        return HOME / "Library/Application Support"
    return Path(os.environ.get("XDG_CONFIG_HOME") or HOME / ".config")


def mcp_url(port: str | int | None = None) -> str:
    return f"http://127.0.0.1:{port or os.environ.get('BRIDGE_PORT') or 8765}/mcp"


# ------------------------------------------------------------------------------------------ JSON config helpers
class ConfigError(Exception):
    pass


def _read_json(path: Path) -> dict:
    if not path.exists() or not path.read_text(encoding="utf-8").strip():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as e:
        raise ConfigError(f"{path} is not plain JSON ({e}); add the entry by hand") from None
    if not isinstance(data, dict):
        raise ConfigError(f"{path} does not contain a JSON object")
    return data


def _write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and path.stat().st_size:
        shutil.copy2(path, path.with_name(path.name + ".browser-recall.bak"))
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def _json_set(path: Path, section: str, entry: dict | None) -> None:
    data = _read_json(path)
    servers = data.setdefault(section, {})
    if entry is None:
        if NAME not in servers:
            return
        servers.pop(NAME)
    else:
        servers[NAME] = entry
    _write_json(path, data)


def _json_has(path: Path, section: str) -> bool:
    try:
        return NAME in _read_json(path).get(section, {})
    except ConfigError:
        return False


def _run(*argv: str) -> tuple[int, str]:
    try:
        p = subprocess.run(list(argv), capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
        return p.returncode, (p.stdout + p.stderr).strip()
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, str(e)


# ------------------------------------------------------------------------------------------ clients
class Client:
    key = ""
    label = ""

    def detected(self) -> bool: ...
    def install(self, url: str) -> str: ...
    def uninstall(self) -> str: ...
    def installed(self) -> bool: ...


class JsonClient(Client):
    """A tool configured by a JSON file with a `section` map of servers."""
    section = "mcpServers"

    def path(self) -> Path: ...
    def entry(self, url: str) -> dict: ...
    def marker(self) -> Path:  # a directory/file whose presence means the tool is installed
        return self.path().parent

    def detected(self) -> bool:
        return self.marker().exists()

    def install(self, url: str) -> str:
        _json_set(self.path(), self.section, self.entry(url))
        return f"added to {self.path()}"

    def uninstall(self) -> str:
        _json_set(self.path(), self.section, None)
        return f"removed from {self.path()}"

    def installed(self) -> bool:
        return _json_has(self.path(), self.section)


class Antigravity(JsonClient):
    key, label = "antigravity", "Antigravity"
    def path(self): return HOME / ".gemini/config/mcp_config.json"
    def marker(self): return HOME / ".gemini/antigravity"
    def detected(self): return self.marker().exists() or (HOME / ".gemini/config").exists() or bool(shutil.which("agy"))
    def entry(self, url): return {"url": url}


class Cursor(JsonClient):
    key, label = "cursor", "Cursor"
    def path(self): return HOME / ".cursor/mcp.json"
    def detected(self): return self.marker().exists() or bool(shutil.which("cursor") or shutil.which("cursor-agent"))
    def entry(self, url): return {"url": url}


class GeminiCli(JsonClient):
    key, label = "gemini-cli", "Gemini CLI"
    def path(self): return HOME / ".gemini/settings.json"
    def detected(self): return bool(shutil.which("gemini"))
    def entry(self, url): return {"httpUrl": url}


class VSCode(JsonClient):
    key, label, section = "vscode", "VS Code", "servers"
    def path(self): return _appdata() / "Code/User/mcp.json"
    def detected(self): return self.marker().exists() or bool(shutil.which("code"))
    def entry(self, url): return {"type": "http", "url": url}


class Windsurf(JsonClient):
    key, label = "windsurf", "Windsurf"
    def path(self): return HOME / ".codeium/windsurf/mcp_config.json"
    def detected(self): return self.marker().exists() or bool(shutil.which("windsurf"))
    def entry(self, url): return {"serverUrl": url}


class ClaudeDesktop(JsonClient):
    """Claude Desktop only launches local commands, so it runs mcp_stdio.py (stdio -> HTTP)."""
    key, label = "claude-desktop", "Claude Desktop"
    def path(self): return _appdata() / "Claude/claude_desktop_config.json"
    def entry(self, url):
        py = Path(sys.executable)
        if IS_WIN and py.name.lower() == "pythonw.exe":
            py = py.with_name("python.exe")
        return {"command": str(py), "args": [str(HERE / "mcp_stdio.py"), "--url", url]}


class ClaudeCode(Client):
    key, label = "claude-code", "Claude Code"

    @property
    def cfg(self) -> Path:
        return HOME / ".claude.json"

    def detected(self): return bool(shutil.which("claude")) or self.cfg.exists() or (HOME / ".claude").exists()

    def install(self, url):
        exe = shutil.which("claude")
        if exe:
            _run(exe, "mcp", "remove", "--scope", "user", NAME)
            rc, out = _run(exe, "mcp", "add", "--scope", "user", "--transport", "http", NAME, url)
            if rc == 0:
                return "added with `claude mcp add --scope user`"
            raise ConfigError(f"claude mcp add failed: {out[-300:]}")
        _json_set(self.cfg, "mcpServers", {"type": "http", "url": url})
        return f"added to {self.cfg}"

    def uninstall(self):
        exe = shutil.which("claude")
        if exe:
            _run(exe, "mcp", "remove", "--scope", "user", NAME)
        if self.cfg.exists() and _json_has(self.cfg, "mcpServers"):
            _json_set(self.cfg, "mcpServers", None)
        return "removed"

    def installed(self): return _json_has(self.cfg, "mcpServers")


class Codex(Client):
    key, label = "codex", "Codex"

    def cfg(self) -> Path:
        return Path(os.environ.get("CODEX_HOME") or HOME / ".codex") / "config.toml"

    def detected(self): return bool(shutil.which("codex")) or self.cfg().parent.exists()

    def _strip(self, text: str) -> str:  # drop our [mcp_servers.browser-recall] table (and its sub-tables)
        pat = re.compile(rf"^\[mcp_servers\.(\"?){re.escape(NAME)}\1(\.[^\]]*)?\]\s*$")
        out, skip = [], False
        for line in text.splitlines(keepends=True):
            if line.lstrip().startswith("["):
                skip = bool(pat.match(line.strip()))
            if not skip:
                out.append(line)
        return "".join(out)

    def install(self, url):
        exe = shutil.which("codex")
        if exe:
            _run(exe, "mcp", "remove", NAME)
            rc, out = _run(exe, "mcp", "add", NAME, "--url", url)
            if rc == 0:
                return "added with `codex mcp add`"
        cfg = self.cfg()
        text = self._strip(cfg.read_text(encoding="utf-8")) if cfg.exists() else ""
        cfg.parent.mkdir(parents=True, exist_ok=True)
        if cfg.exists():
            shutil.copy2(cfg, cfg.with_name(cfg.name + ".browser-recall.bak"))
        cfg.write_text(text.rstrip() + ("\n\n" if text.strip() else "") + f'[mcp_servers.{NAME}]\nurl = "{url}"\n',
                       encoding="utf-8")
        return f"added to {cfg}"

    def uninstall(self):
        exe = shutil.which("codex")
        if exe:
            _run(exe, "mcp", "remove", NAME)
        cfg = self.cfg()
        if cfg.exists() and self.installed():
            cfg.write_text(self._strip(cfg.read_text(encoding="utf-8")), encoding="utf-8")
        return "removed"

    def installed(self):
        cfg = self.cfg()
        return cfg.exists() and f"[mcp_servers.{NAME}]" in cfg.read_text(encoding="utf-8")


CLIENTS: dict[str, Client] = {c.key: c for c in (
    Antigravity(), ClaudeCode(), Codex(), Cursor(), GeminiCli(), VSCode(), Windsurf(), ClaudeDesktop())}


# ------------------------------------------------------------------------------------------ commands
def _pick(names: list[str], default_detected: bool) -> list[Client]:
    if not names or names == ["detected"]:
        return [c for c in CLIENTS.values() if c.detected()] if default_detected else list(CLIENTS.values())
    if names == ["all"]:
        return list(CLIENTS.values())
    bad = [n for n in names if n not in CLIENTS]
    if bad:
        raise SystemExit(f"unknown client(s): {', '.join(bad)}. Choose from: {', '.join(CLIENTS)}, all")
    return [CLIENTS[n] for n in names]


def install(names: list[str], url: str) -> int:
    targets = _pick(names, default_detected=True)
    if not targets:
        print("No supported AI agents found. Later run: browser-recall mcp install <client>")
        print(f"Clients: {', '.join(CLIENTS)}. MCP URL: {url}")
        return 0
    failed = 0
    for c in targets:
        try:
            print(f"  {c.label:<15} {c.install(url)}")
        except Exception as e:  # noqa: BLE001 - keep going for the other clients
            failed += 1
            print(f"  {c.label:<15} FAILED: {e}")
    print(f"MCP server '{NAME}' -> {url}. Restart open agent sessions to pick it up.")
    return 1 if failed else 0


def uninstall(names: list[str]) -> int:
    for c in _pick(names, default_detected=False):
        try:
            if c.installed() or names:
                print(f"  {c.label:<15} {c.uninstall()}")
        except Exception as e:  # noqa: BLE001
            print(f"  {c.label:<15} FAILED: {e}")
    return 0


def status() -> int:
    for c in CLIENTS.values():
        state = "registered" if c.installed() else ("found, not registered" if c.detected() else "not found")
        print(f"  {c.label:<15} {state}")
    return 0


def main(argv: list[str], port: str | int | None = None) -> int:
    cmd, rest = (argv[0], argv[1:]) if argv else ("status", [])
    url = mcp_url(port)
    if "--url" in rest:
        i = rest.index("--url")
        url, rest = rest[i + 1], rest[:i] + rest[i + 2:]
    if cmd == "install":
        return install(rest, url)
    if cmd in ("uninstall", "remove"):
        return uninstall(rest)
    if cmd in ("status", "list"):
        return status()
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
