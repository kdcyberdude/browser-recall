"""Save the AI provider + API key the Browser Recall agent uses (installer helper; also safe to rerun by hand).

    uv run python setup_provider.py               # interactive menu
    uv run python setup_provider.py --if-unset    # skip when a provider key is already saved

Non-interactive: set BR_PROVIDER (openai | anthropic | api) and BR_API_KEY, optionally BR_MODEL and BR_BASE_URL
(BR_BASE_URL is required for `api`, any OpenAI-compatible endpoint such as OpenRouter).
Settings go to ~/.config/browser-recall/settings.json (mode 600), the same file the extension's Settings page edits.
"""
from __future__ import annotations

import getpass
import os
import sys
from pathlib import Path

import providers

CHOICES = [
    ("openai", "OpenAI", None),
    ("anthropic", "Anthropic (Claude)", None),
    ("api", "Other OpenAI-compatible API (OpenRouter, Mistral, Together, ...)", "https://openrouter.ai/api/v1"),
]


def save(st: providers.Settings, pid: str, key: str, model: str = "", base_url: str = "") -> None:
    st.set_endpoint(pid, base_url or None, key, model or None)
    model = model or st.endpoint(pid)["model"]
    st.select(pid, model)
    print(f"Saved: {providers.NAMES[pid]} · {model or '(choose a model in Settings)'} -> {st.path}")


def ask(prompt: str, default: str = "") -> str:
    v = input(f"{prompt}{f' [{default}]' if default else ''}: ").strip()
    return v or default


ENV_FILE = Path(os.environ.get("BROWSER_RECALL_ENV", Path.home() / ".config/browser-recall/service.env"))


def _env_file() -> dict[str, str]:
    out = {}
    if ENV_FILE.is_file():
        for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.removeprefix("export ").split("=", 1)
                out[k.strip()] = v.strip()
    return out


def voice_configured(st: providers.Settings) -> bool:
    env = {**_env_file(), **os.environ}
    return bool(env.get("STT_BASE_URL") or env.get("STT_API_KEY") or env.get("OPENAI_API_KEY")
                or st.data["endpoints"].get("openai", {}).get("api_key"))


def offer_voice_key(st: providers.Settings) -> None:
    """Brave has no built-in speech service, so its voice input goes through the Recall Server's speech-to-text."""
    if voice_configured(st):
        return
    print("\nVoice input in Brave needs speech-to-text (Chrome has it built in). Paste an OpenAI API key to enable it,")
    key = getpass.getpass("or press Enter to skip (input hidden): ").strip()
    if not key:
        print("Skipped. You can always type instead, or add STT_API_KEY later in " + str(ENV_FILE))
        return
    lines = [ln for ln in (ENV_FILE.read_text(encoding="utf-8").splitlines() if ENV_FILE.is_file() else [])
             if not ln.removeprefix("export ").split("=", 1)[0].strip() in ("STT_BASE_URL", "STT_MODEL", "STT_API_KEY")]
    lines += ["STT_BASE_URL=https://api.openai.com/v1", "STT_MODEL=whisper-1", f"STT_API_KEY={key}"]
    ENV_FILE.parent.mkdir(parents=True, exist_ok=True)
    ENV_FILE.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.chmod(ENV_FILE, 0o600)
    print(f"Saved voice (speech-to-text) settings -> {ENV_FILE}")


def main() -> int:
    st = providers.Settings()
    saved = [p for p in providers.KEYED_PROVIDERS if st.data["endpoints"].get(p, {}).get("api_key")]
    if "--if-unset" in sys.argv and saved:
        print(f"AI provider already configured ({', '.join(providers.NAMES[p] for p in saved)}); keeping it.")
        return 0

    pid, key = os.environ.get("BR_PROVIDER", "").strip(), os.environ.get("BR_API_KEY", "").strip()
    if pid and key:
        if pid not in providers.KEYED_PROVIDERS:
            print(f"BR_PROVIDER must be one of {', '.join(providers.KEYED_PROVIDERS)}", file=sys.stderr)
            return 2
        save(st, pid, key, os.environ.get("BR_MODEL", ""), os.environ.get("BR_BASE_URL", ""))
        return 0

    if not sys.stdin or not sys.stdin.isatty():
        print("No terminal to ask for an API key; add it later in the extension's Settings.")
        return 0

    print("\nWhich AI provider should the Browser Recall agent use?")
    for i, (_, label, _) in enumerate(CHOICES, 1):
        print(f"  {i}) {label}")
    print(f"  {len(CHOICES) + 1}) Skip for now (add it later in the extension's Settings)")
    while True:
        c = ask("Choose", "1")
        if c.isdigit() and 1 <= int(c) <= len(CHOICES) + 1:
            break
    if int(c) == len(CHOICES) + 1:
        print("Skipped. Open the extension's Settings to add a provider later.")
        return 0
    pid, label, default_url = CHOICES[int(c) - 1]
    base_url = ask("API base URL", default_url) if default_url else ""
    key = ""
    while not key:
        key = getpass.getpass(f"{label} API key (input hidden): ").strip()
    default_model = st.endpoint(pid)["model"] if pid != "api" else ""
    model = ""
    while not model:
        model = ask("Model", default_model)
    save(st, pid, key, model, base_url)
    offer_voice_key(st)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (KeyboardInterrupt, EOFError):
        print("\nSkipped. Add a provider later in the extension's Settings.")
        sys.exit(0)
