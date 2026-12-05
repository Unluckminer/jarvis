"""Modellwahl zur Laufzeit (Groq / NVIDIA NIM), getrennt für Haupt-Agent und Sub-Agenten.

Die Auswahl steht vor den Fallback-Ketten aus der .env. Gespeichert wird in data/model_prefs.json
(neben der .env, überlebt Updates). Modell-Listen kommen live vom Anbieter, sonst eine kleine Notliste.
"""
import json
import os
import re
import time
from pathlib import Path

import httpx

PROVIDERS = {
    "groq": {"env": "GROQ_API_KEY", "url": "https://api.groq.com/openai/v1/models"},
    "nvidia_nim": {"env": "NVIDIA_NIM_API_KEY", "url": "https://integrate.api.nvidia.com/v1/models"},
}
FALLBACK = {  # nur falls der Live-Abruf scheitert
    "groq": ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
    "nvidia_nim": ["meta/llama-3.3-70b-instruct", "meta/llama-3.1-8b-instruct"],
}
ROLES = {"main": "MAIN_MODELS", "agent": "AGENT_MODELS"}
NOT_CHAT = re.compile(r"whisper|tts|speech|asr|guard|embed|rerank|reward|safety|moderation|ocr|parse|clip|pii|orpheus|playai|"
                      r"transcri|diffusion|flux|vila|cosmos|nemoretriever|retriever", re.I)
SAFE_ID = re.compile(r"^[A-Za-z0-9._:/\-]{1,120}$")
CACHE_SECONDS = 600
_cache: dict[str, tuple[float, list[str]]] = {}


def _file() -> Path:
    here = Path(__file__).resolve().parent
    data = here.parent / "data"  # Pi-Layout: ~/jarvis/app + ~/jarvis/data
    return (data if data.is_dir() else here) / "model_prefs.json"


def get_prefs() -> dict:
    try:
        raw = json.loads(_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {r: raw[r] for r in ROLES if isinstance(raw.get(r), dict) and raw[r].get("provider") in PROVIDERS and raw[r].get("model")}


def set_pref(role: str, provider: str, model: str) -> None:
    if role not in ROLES or provider not in PROVIDERS:
        raise ValueError("Ungültige Rolle oder ungültiger Anbieter")
    prefs = get_prefs()
    if model:
        if not SAFE_ID.match(model):
            raise ValueError("Ungültiger Modellname")
        prefs[role] = {"provider": provider, "model": model}
    else:
        prefs.pop(role, None)
    _file().write_text(json.dumps(prefs, indent=2), encoding="utf-8")


def override(env_name: str) -> str | None:
    """LiteLLM-Modellname (z. B. groq/llama-3.3-70b-versatile) oder None."""
    role = next((r for r, e in ROLES.items() if e == env_name), None)
    p = get_prefs().get(role) if role else None
    return f"{p['provider']}/{p['model']}" if p else None


def env_default(env_name: str) -> str:
    first = os.getenv(env_name, "").split(",")[0].strip()
    return first


async def _fetch(provider: str, key: str) -> list[str]:
    cached = _cache.get(provider)
    if cached and time.time() - cached[0] < CACHE_SECONDS:
        return cached[1]
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.get(PROVIDERS[provider]["url"], headers={"Authorization": f"Bearer {key}"})
            r.raise_for_status()
        ids = sorted({m["id"] for m in r.json().get("data", []) if m.get("id") and not NOT_CHAT.search(m["id"])})[:200]
    except Exception as e:  # noqa: BLE001
        print(f"[models] {provider}: Liste nicht abrufbar ({str(e)[:100]}) – Notliste")
        return FALLBACK[provider]
    ids = ids or FALLBACK[provider]
    _cache[provider] = (time.time(), ids)
    return ids


async def catalog() -> tuple[dict, dict]:
    cat, keys = {}, {}
    for provider, meta in PROVIDERS.items():
        key = os.getenv(meta["env"], "").strip()
        keys[provider] = bool(key)
        cat[provider] = await _fetch(provider, key) if key else []
    return cat, keys
