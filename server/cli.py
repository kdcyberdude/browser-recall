"""browser-recall: manage the installed Recall Server, its MCP registrations and the AI provider.

    browser-recall status                 server, browser (CDP) connection, AI provider, Recall DB, MCP registrations
    browser-recall start | stop | restart
    browser-recall logs [-f]              last lines of the server log (-f: follow)
    browser-recall optimize [--no-vacuum] clean noisy/polling rows, rebuild indexes & compact capture.db
    browser-recall connect                sync live Brave/Chrome CDP endpoint into service.env and restart server
    browser-recall grant-access           (macOS) open Full Disk Access settings and copy the Python binary path
    browser-recall provider               choose the AI provider / API key again
    browser-recall mcp install [CLIENT ...]    register the MCP server with AI agents (default: all found)
    browser-recall mcp uninstall [CLIENT ...]
    browser-recall mcp status
    browser-recall extension              print the folder to pick in "Load unpacked"
    browser-recall uninstall [--purge]

MCP clients: antigravity, claude-code, codex, cursor, gemini-cli, vscode, windsurf, claude-desktop.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))

import mcp_install  # noqa: E402

IS_WIN, IS_MAC = os.name == "nt", sys.platform == "darwin"


def info() -> dict:
    try:
        d = json.loads((ROOT / "install.json").read_text(encoding="utf-8-sig"))
    except Exception:
        d = {}
    d.setdefault("port", os.environ.get("BRIDGE_PORT", "8765"))
    d.setdefault("service", "browser-recall")
    d.setdefault("autostart", "none")
    d.setdefault("log", str(Path(os.environ.get("BROWSER_RECALL_LOG", Path.home() / ".local/share/browser-recall/server.log"))))
    return d


def health(port) -> dict | None:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=3) as r:
            return json.loads(r.read())
    except Exception:
        return None


def run(*argv: str) -> int:
    return subprocess.run(list(argv)).returncode


def service(action: str) -> int:
    d = info()
    kind, name = d["autostart"], d["service"]
    if kind == "systemd":
        return run("systemctl", "--user", action, f"{name}.service")
    if kind == "launchd":
        target = f"gui/{os.getuid()}/{d['label']}"
        if action == "stop":
            return run("launchctl", "bootout", target)
        plist = str(Path.home() / f"Library/LaunchAgents/{d['label']}.plist")
        if action == "restart":
            subprocess.run(["launchctl", "bootout", target], capture_output=True)
            for _ in range(20):
                if subprocess.run(["launchctl", "print", target], capture_output=True).returncode != 0:
                    break
                time.sleep(0.2)
        if subprocess.run(["launchctl", "print", target], capture_output=True).returncode != 0:
            return run("launchctl", "bootstrap", f"gui/{os.getuid()}", plist)
        return run("launchctl", "kickstart", "-k", target)
    if kind == "schtasks":
        if action in ("stop", "restart"):
            subprocess.run(["schtasks", "/End", "/TN", d["task"]], capture_output=True)
            _kill_server()
        if action in ("start", "restart"):
            return run("schtasks", "/Run", "/TN", d["task"])
        return 0
    # desktop autostart / Startup folder / none: manage the process directly
    if action in ("stop", "restart"):
        _kill_server()
    if action in ("start", "restart"):
        py = Path(sys.executable)
        if IS_WIN and (py.with_name("pythonw.exe")).exists():
            py = py.with_name("pythonw.exe")
        kw = {"creationflags": 0x00000008 | 0x00000200} if IS_WIN else {"start_new_session": True}
        env = dict(os.environ, BRIDGE_PORT=str(d["port"]))
        subprocess.Popen([str(py), "-X", "utf8", str(HERE / "launch.py"), "--log"], cwd=str(HERE), env=env,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kw)
    return 0


def _kill_server() -> None:
    launch = str(HERE / "launch.py")
    if IS_WIN:
        ps = ("Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*" + launch.replace("'", "''")
              + "*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }")
        subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True)
    else:
        subprocess.run(["pkill", "-f", launch], capture_output=True)


def cmd_status() -> int:
    d = info()
    h = health(d["port"])
    print(f"Recall Server   http://127.0.0.1:{d['port']}  ", end="")
    if not h:
        print("NOT RUNNING  (browser-recall start; log: browser-recall logs)")
    else:
        cdp, cap, sel = h.get("cdp", {}), h.get("capture", {}), h.get("selected", {})
        pid_txt = f" (pid {h['pid']})" if h.get("pid") else ""
        print(f"running{pid_txt}")
        print(f"Browser (CDP)   {('connected: ' + cdp.get('browser', '')) if cdp.get('connected') else 'not connected: ' + (cdp.get('hint') or '')}"
              + ("  [recording paused]" if cdp.get("paused") else ""))
        print(f"AI provider     {sel.get('provider')} · {sel.get('model') or '(no model)'}")
        print(f"Recall DB       {cap.get('path')}  ({cap.get('requests', 0)} requests, {cap.get('pages', 0)} pages, "
              f"{cap.get('hosts', 0)} sites, {round((cap.get('bytes') or 0) / 1e6, 1)} MB)")
    print(f"Autostart       {d['autostart']}")
    print(f"Extension       {ROOT / 'extension'}")
    print(f"MCP endpoint    {mcp_install.mcp_url(d['port'])}")
    mcp_install.status()
    return 0 if h else 1


def _set_service_env(key: str, value: str) -> Path:
    env_path = Path(os.environ.get("BROWSER_RECALL_ENV", Path.home() / ".config/browser-recall/service.env"))
    env_path.parent.mkdir(parents=True, exist_ok=True)
    lines: list[str] = []
    if env_path.is_file():
        for raw in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
            s = raw.strip()
            if s and not s.startswith("#") and "=" in s and s.removeprefix("export ").split("=", 1)[0].strip() == key:
                continue
            lines.append(raw)
    lines.append(f"{key}={value}")
    env_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    try:
        os.chmod(env_path, 0o600)
    except OSError:
        pass
    return env_path


def cmd_connect() -> int:
    import asyncio
    from browser_recall.recorder import _discover_cdp

    # Ignore any stale CDP_ENDPOINT in env while discovering fresh browser DevToolsActivePort
    saved = os.environ.pop("CDP_ENDPOINT", None)
    try:
        ws_url, label, needs_approval = asyncio.run(_discover_cdp())
    finally:
        if saved is not None:
            os.environ["CDP_ENDPOINT"] = saved
    if not ws_url:
        print(f"Could not find a running browser with remote debugging: {label}")
        return 1
    env_path = _set_service_env("CDP_ENDPOINT", ws_url)
    print(f"Saved CDP_ENDPOINT ({label}) -> {env_path}")
    service("restart")
    for _ in range(30):
        if health(info()["port"]):
            print("Recall Server restarted." + (" Click Allow on the browser remote debugging prompt." if needs_approval else ""))
            return 0
        time.sleep(0.5)
    print("Recall Server did not answer yet; see: browser-recall logs")
    return 1


def cmd_grant_access() -> int:
    py_bin = os.path.realpath(sys.executable)
    print(f"Python binary for Full Disk Access:\n  {py_bin}")
    if IS_MAC:
        try:
            subprocess.run(["pbcopy"], input=py_bin.encode(), check=False)
            print("(Copied path to clipboard — press Cmd+Shift+G and Cmd+V in the file picker.)")
        except Exception:
            pass
        subprocess.run(
            ["open", "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"],
            check=False,
        )
        print("Opened System Settings → Privacy & Security → Full Disk Access.")
        print("After adding Python there, run: browser-recall restart")
    return 0


def cmd_logs(follow: bool) -> int:
    log = Path(info()["log"])
    if not log.exists():
        print(f"no log yet at {log}")
        return 1
    lines = log.read_text(encoding="utf-8", errors="replace").splitlines()[-60:]
    print("\n".join(lines))
    if follow:
        with open(log, encoding="utf-8", errors="replace") as f:
            f.seek(0, 2)
            try:
                while True:
                    line = f.readline()
                    if line:
                        print(line, end="", flush=True)
                    else:
                        time.sleep(0.5)
            except KeyboardInterrupt:
                pass
    return 0


def main(argv: list[str]) -> int:
    if not argv or argv[0] in ("-h", "--help", "help"):
        print(__doc__)
        return 0
    cmd, rest = argv[0], argv[1:]
    if cmd == "status":
        return cmd_status()
    if cmd in ("start", "stop", "restart"):
        rc = service(cmd)
        if cmd != "stop":
            for _ in range(30):
                if health(info()["port"]):
                    print("Recall Server is running.")
                    return 0
                time.sleep(0.5)
            print("Recall Server did not answer yet; see: browser-recall logs")
            return 1
        return rc
    if cmd == "logs":
        return cmd_logs("-f" in rest or "--follow" in rest)
    if cmd == "connect":
        return cmd_connect()
    if cmd == "grant-access":
        return cmd_grant_access()
    if cmd == "optimize":
        from browser_recall.store import Store

        res = Store().optimize(vacuum="--no-vacuum" not in rest)
        before_mb = round(res["before_bytes"] / 1e6, 1)
        after_mb = round(res["after_bytes"] / 1e6, 1)
        print(f"Optimized Recall DB: {before_mb} MB -> {after_mb} MB "
              f"(noise={res['deleted_noise']}, folded={res['folded_dups']}, "
              f"polling={res['trimmed_polling']}, headers={res['compacted_headers']}, "
              f"pages={res['trimmed_pages']}, budget={res['pruned_budget']})")
        return 0
    if cmd == "provider":
        rc = subprocess.run([sys.executable, str(HERE / "setup_provider.py")], cwd=str(HERE)).returncode
        if rc == 0 and health(info()["port"]):
            service("restart")
        return rc
    if cmd == "mcp":
        return mcp_install.main(rest, info()["port"])
    if cmd == "extension":
        print(ROOT / "extension")
        return 0
    if cmd == "uninstall":
        if IS_WIN:
            # This python.exe lives in the folder being deleted: run a temp copy of the script after we exit.
            import shutil
            import tempfile
            tmp = Path(tempfile.gettempdir()) / "browser-recall-uninstall.ps1"
            shutil.copy2(ROOT / "uninstall.ps1", tmp)
            env = dict(os.environ, BR_HOME=str(ROOT), BR_SERVICE_NAME=info()["service"])
            argv2 = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-File", str(tmp), "-Delay"]
            subprocess.Popen(argv2 + (["-Purge"] if "--purge" in rest else []), env=env, creationflags=0x00000010)
            print("Uninstalling in a new window...")
            return 0
        env = dict(os.environ, BR_HOME=str(ROOT), BR_SERVICE_NAME=info()["service"])
        return subprocess.run(["bash", str(ROOT / "uninstall.sh"), *rest], env=env).returncode
    print(f"unknown command {cmd!r}\n")
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
