"""Tests for the browser-recall installer pieces that live only in this repo: MCP registration and /mcp access rules."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

import mcp_install

URL = "http://127.0.0.1:8765/mcp"


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setattr(mcp_install, "HOME", tmp_path)
    monkeypatch.setenv("APPDATA", str(tmp_path / "AppData"))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / ".config"))
    monkeypatch.delenv("CODEX_HOME", raising=False)
    monkeypatch.setattr(mcp_install.shutil, "which", lambda _name: None)  # no agent CLIs: exercise the file paths
    return tmp_path


def test_json_clients_keep_other_servers_and_round_trip(home):
    cur = home / ".cursor/mcp.json"
    cur.parent.mkdir(parents=True)
    cur.write_text(json.dumps({"mcpServers": {"dart": {"command": "dart"}}, "other": 1}))
    ag = home / ".gemini/config/mcp_config.json"
    ag.parent.mkdir(parents=True)
    ag.write_text("")  # Antigravity ships an empty file

    assert mcp_install.install(["cursor", "antigravity"], URL) == 0
    assert json.loads(cur.read_text()) == {"mcpServers": {"dart": {"command": "dart"}, "browser-recall": {"url": URL}}, "other": 1}
    assert json.loads(ag.read_text()) == {"mcpServers": {"browser-recall": {"url": URL}}}
    assert (home / ".cursor/mcp.json.browser-recall.bak").exists()
    assert mcp_install.CLIENTS["cursor"].installed() and mcp_install.CLIENTS["antigravity"].installed()

    mcp_install.uninstall(["cursor", "antigravity"])
    assert json.loads(cur.read_text()) == {"mcpServers": {"dart": {"command": "dart"}}, "other": 1}
    assert not mcp_install.CLIENTS["antigravity"].installed()


def test_client_specific_shapes(home):
    mcp_install.install(["gemini-cli", "vscode", "windsurf", "claude-desktop", "claude-code"], URL)
    assert json.loads((home / ".gemini/settings.json").read_text())["mcpServers"]["browser-recall"] == {"httpUrl": URL}
    vs = mcp_install.CLIENTS["vscode"].path()
    assert json.loads(vs.read_text())["servers"]["browser-recall"] == {"type": "http", "url": URL}
    assert json.loads((home / ".codeium/windsurf/mcp_config.json").read_text())["mcpServers"]["browser-recall"] == {"serverUrl": URL}
    cd = json.loads(mcp_install.CLIENTS["claude-desktop"].path().read_text())["mcpServers"]["browser-recall"]
    assert cd["args"][0].endswith("mcp_stdio.py") and cd["args"][-1] == URL
    assert json.loads((home / ".claude.json").read_text())["mcpServers"]["browser-recall"] == {"type": "http", "url": URL}


def test_invalid_json_is_never_overwritten(home):
    p = home / ".cursor/mcp.json"
    p.parent.mkdir(parents=True)
    p.write_text('{ // my comment\n "mcpServers": {} }')
    assert mcp_install.install(["cursor"], URL) == 1
    assert p.read_text() == '{ // my comment\n "mcpServers": {} }'


def test_codex_toml_fallback_replaces_only_our_table(home):
    cfg = home / ".codex/config.toml"
    cfg.parent.mkdir(parents=True)
    cfg.write_text('model = "x"\n\n[mcp_servers.browser-recall]\nurl = "http://old"\n\n[mcp_servers.other]\ncommand = "y"\n')
    mcp_install.install(["codex"], URL)
    text = cfg.read_text()
    assert text.count("[mcp_servers.browser-recall]") == 1 and f'url = "{URL}"' in text and "http://old" not in text
    assert '[mcp_servers.other]\ncommand = "y"' in text and text.startswith('model = "x"')
    mcp_install.uninstall(["codex"])
    assert "browser-recall" not in cfg.read_text() and "[mcp_servers.other]" in cfg.read_text()


def test_detected_only_registers_found_clients(home):
    (home / ".cursor").mkdir()
    mcp_install.install([], URL)
    assert (home / ".cursor/mcp.json").exists()
    assert not (home / ".codeium").exists() and not (home / ".gemini/settings.json").exists()


def test_mcp_endpoint_rejects_web_pages(tmp_path, monkeypatch):
    monkeypatch.setenv("BROWSER_RECALL_SETTINGS", str(tmp_path / "settings.json"))
    monkeypatch.setenv("CDP_ENDPOINT", "ws://127.0.0.1:1/none")
    from fastapi.testclient import TestClient

    import capture
    import providers
    import server

    srv = server.RecallServer(store=capture.Store(tmp_path / "c.db"), settings=providers.Settings(tmp_path / "s.json"),
                              cache_dir=tmp_path / "cache", start_cdp=False)
    app = server.create_app(srv)
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
    with TestClient(app, base_url="http://127.0.0.1:8765") as tc:
        ok = tc.post("/mcp", json=body)
        assert ok.status_code == 200 and [t["name"] for t in ok.json()["result"]["tools"]] == ["query", "request"]
        assert tc.post("/mcp", json=body, headers={"origin": "https://evil.example"}).status_code == 403
        assert tc.post("/mcp", content=json.dumps(body), headers={"content-type": "text/plain"}).status_code == 415
        assert tc.post("/mcp", json=body, headers={"host": "evil.example:8765"}).status_code == 403  # DNS rebinding
        assert tc.post("/mcp", json=body, headers={"origin": "chrome-extension://abc"}).status_code == 200


def test_brave_voice_uses_openai_key_saved_in_settings(tmp_path, monkeypatch):
    """Brave has no Web Speech service: transcription falls back to the OpenAI key the installer saved."""
    import asyncio

    import capture
    import providers
    import server

    for v in ("STT_BASE_URL", "STT_API_KEY", "OPENAI_API_KEY"):
        monkeypatch.delenv(v, raising=False)
    st = providers.Settings(tmp_path / "s.json")
    st.set_endpoint("openai", None, "sk-saved", None)
    seen = {}

    class FakeOpenAI:
        def __init__(self, base_url, api_key):
            seen.update(base_url=base_url, api_key=api_key)

            async def create(**kw):
                return type("R", (), {"text": "hello"})()
            self.audio = type("A", (), {"transcriptions": type("T", (), {"create": staticmethod(create)})()})()

    monkeypatch.setattr(server, "AsyncOpenAI", FakeOpenAI)
    srv = server.RecallServer(store=capture.Store(tmp_path / "c.db"), settings=st, cache_dir=tmp_path / "cache",
                              start_cdp=False)
    assert asyncio.run(srv.transcribe(b"x", "audio/webm")) == "hello"
    assert seen == {"base_url": "https://api.openai.com/v1", "api_key": "sk-saved"}


def test_recorder_looks_for_brave_first_on_every_platform():
    from browser_recall import recorder

    files = [str(f) for f in recorder.DEVTOOLS_PORT_FILES]
    assert "Brave-Browser" in files[0]
    for frag in ("snap/brave", ".var/app/com.brave.Browser", "Library/Application Support/BraveSoftware/Brave-Browser"):
        assert any(frag in f for f in files), frag
