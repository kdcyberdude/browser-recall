"""What may leave the Recall Server in a card (stored by the extension, exported, shown to the model).

Mirrors extension/redact.js: a param whose name or example looks secret (password, token, key, session, ...) keeps
its name but its example becomes "[redacted]"; cards of login / auth / password / token endpoints are dropped. The
extension's live recording (cookies, CSRF values) only passes through the Recall Server's memory; it is never written.
"""
from __future__ import annotations

import json
import os
import re

REDACTED = "[redacted]"
CSRF_RE = re.compile(r"csrf|xsrf|authenticity|form_key|^_token$", re.I)
SECRET_KEY = re.compile("|".join([
    r"passw", r"passcode", r"passphrase", r"^pass$", r"^pwd$", r"secret", r"token", r"api[-_]?key", r"apikey",
    r"^auth(?!or)", r"authoriz", r"bearer", r"session", r"^sid$", r"cookie", r"credential", r"^otp$", r"one[-_]?time",
    r"mfa", r"2fa", r"totp", r"^ssn$", r"social[-_]?security", r"cvv", r"cvc", r"card[-_]?(number|num|no)$", r"^pan$",
    r"iban", r"account[-_]?(number|num|no)$", r"routing", r"^pin$", r"signature", r"^sig$", r"private[-_]?key", r"jwt",
    r"refresh", r"nonce", r"verifier", r"saml"]), re.I)
SECRET_VAL = [re.compile(p) for p in (
    r"eyJ[\w-]{8,}\.[\w-]{8,}", r"(?i)^(bearer|basic|token|digest)\s+\S{8,}", r"\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}",
    r"github_pat_\w{20,}", r"\bsk-[A-Za-z0-9_-]{16,}", r"\bxox[abprs]-[\w-]{10,}", r"\bAKIA[0-9A-Z]{16}\b",
    r"\bhf_[A-Za-z0-9]{20,}", r"\bAIza[\w-]{30,}", r"\bya29\.[\w-]{20,}")]
AUTH_PATH = re.compile(r"(^|[/._-])(log-?in|log-?out|sign-?in|sign_in|sign-?out|sign-?up|register|oauth2?|auth|authorize|"
                       r"authenticate|sessions?|sso|saml|password|passwords|passwd|2fa|mfa|otp|totp|webauthn|passkeys?|"
                       r"reauth|sudo|verify|verification|tokens?|credentials|api[-_]?keys?|security)([/._-]|$)", re.I)


def looks_random(v: str) -> bool:
    return (len(v) >= 24 and re.fullmatch(r"[A-Za-z0-9_\-+/=.~%]+", v) is not None and re.search(r"[a-z]", v) is not None
            and re.search(r"[A-Z]", v) is not None and re.search(r"\d", v) is not None)


def secret_value(v) -> bool:
    if not isinstance(v, str):
        v = json.dumps(v, default=str)
        return any(r.search(v) for r in SECRET_VAL)
    return looks_random(v) or any(r.search(v) for r in SECRET_VAL)


REDACT = os.environ.get("BROWSER_RECALL_REDACT", "0") == "1"  # phase 1: off. Set to 1 to scrub cards again.


def redact_card(card: dict) -> dict | None:
    """The card with secret-looking examples redacted, or None for a login/auth/password/token endpoint.
    A no-op unless BROWSER_RECALL_REDACT=1 (phase 1 keeps everything)."""
    if not REDACT:
        return card
    if AUTH_PATH.search(card.get("url_pattern") or "") or AUTH_PATH.search(card.get("page") or ""):
        return None
    for p in card.get("params") or []:
        if CSRF_RE.search(p["name"]):
            continue
        if SECRET_KEY.search(p["name"]) or secret_value(p.get("example")):
            p["example"] = REDACTED
            p.pop("default", None)
    return card


def leaks(obj, secrets: list[str]) -> list[str]:
    """The given secret strings that occur anywhere in obj's JSON (for tests and a last check before storing)."""
    s = json.dumps(obj, default=str)
    return [x for x in secrets if x and x in s]
