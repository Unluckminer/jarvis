"""Modellwahl zur Laufzeit (Groq / NVIDIA NIM) für Haupt-Agent, Sub-Agenten und Cursor-Blick (Vision).

Die Auswahl steht vor den Fallback-Ketten aus der .env. Gespeichert in data/model_prefs.json (überlebt Updates).
Modell-Listen kommen live vom Anbieter; Empfehlungen (★) werden gegen diese Live-Liste geprüft, damit nie ein
nicht mehr vorhandenes Modell empfohlen wird.
"""
import os
import re
import time

import httpx

import storage

PROVIDERS = {
    "groq": {"env": "GROQ_API_KEY", "url": "https://api.groq.com/openai/v1/models"},
    "nvidia_nim": {"env": "NVIDIA_NIM_API_KEY", "url": "https://integrate.api.nvidia.com/v1/models"},
}
FALLBACK = {  # nur falls der Live-Abruf scheitert
    "groq": ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "meta-llama/llama-4-scout-17b-16e-instruct"],
    "nvidia_nim": ["meta/llama-3.3-70b-instruct", "meta/llama-3.1-8b-instruct", "meta/llama-3.2-11b-vision-instruct"],
}
ROLES = {"main": "MAIN_MODELS", "agent": "AGENT_MODELS", "vision": "VISION_MODELS"}

# Empfehlungen (werden nur angezeigt, wenn der Anbieter sie live listet)
RECOMMENDED = {
    "main": {
        "groq": ["llama-3.3-70b-versatile", "openai/gpt-oss-120b", "llama-3.1-8b-instant"],
        "nvidia_nim": ["meta/llama-3.3-70b-instruct", "meta/llama-3.1-8b-instruct"],
    },
    "agent": {
        "groq": ["openai/gpt-oss-120b", "llama-3.3-70b-versatile", "moonshotai/kimi-k2-instruct"],
        "nvidia_nim": ["meta/llama-3.3-70b-instruct", "nvidia/llama-3.3-nemotron-super-49b-v1", "meta/llama-3.1-405b-instruct"],
    },
    "vision": {
        "groq": ["meta-llama/llama-4-scout-17b-16e-instruct", "meta-llama/llama-4-maverick-17b-128e-instruct"],
        "nvidia_nim": ["meta/llama-3.2-11b-vision-instruct", "meta/llama-3.2-90b-vision-instruct",
                       "meta/llama-4-maverick-17b-128e-instruct", "nvidia/llama-3.1-nemotron-nano-vl-8b-v1"],
    },
}
NOT_CHAT = re.compile(r"whisper|tts|speech|asr|guard|embed|rerank|reward|safety|moderation|ocr|parse|clip|pii|orpheus|playai|"
                      r"transcri|diffusion|flux|vila|cosmos|nemoretriever|retriever", re.I)
VISION_HINT = re.compile(r"vision|(^|[-_/])vl([-_]|$)|[-_]vl\b|scout|maverick|pixtral|gemma-?[34]|phi-[34].*(vision|multimodal)|"
                         r"qwen.*vl|llava|paligemma|neva|kosmos|florence|granite.*vision|mistral-(small-3|medium)|omni", re.I)
SAFE_ID = re.compile(r"^[A-Za-z0-9._:/\-]{1,120}$")
CACHE_SECONDS = 600
_cache: dict[str, tuple[float, list[str]]] = {}
_FILE = "model_prefs.json"


def get_prefs() -> dict:
    raw = storage.read_json(_FILE, {})
    if not isinstance(raw, dict):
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
    storage.write_json(_FILE, prefs)


def override(env_name: str) -> str | None:
    """LiteLLM-Modellname (z. B. groq/llama-3.3-70b-versatile) oder None."""
    role = next((r for r, e in ROLES.items() if e == env_name), None)
    p = get_prefs().get(role) if role else None
    return f"{p['provider']}/{p['model']}" if p else None


def env_default(env_name: str) -> str:
    return os.getenv(env_name, "").split(",")[0].strip()


async def _fetch(provider: str, key: str) -> tuple[list[str], bool]:
    """(Modell-IDs, live?) – live=False heißt: Notliste, Empfehlungen dürfen dann nicht gefiltert werden."""
    cached = _cache.get(provider)
    if cached and time.time() - cached[0] < CACHE_SECONDS:
        return cached[1], True
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.get(PROVIDERS[provider]["url"], headers={"Authorization": f"Bearer {key}"})
            r.raise_for_status()
        ids = sorted({m["id"] for m in r.json().get("data", []) if m.get("id") and not NOT_CHAT.search(m["id"])})[:300]
    except Exception as e:  # noqa: BLE001
        print(f"[models] {provider}: Liste nicht abrufbar ({str(e)[:100]}) – Notliste")
        return FALLBACK[provider], False
    if not ids:
        return FALLBACK[provider], False
    _cache[provider] = (time.time(), ids)
    return ids, True


async def catalog() -> dict:
    """{'keys': {prov: bool}, 'chat': {prov: [ids]}, 'vision': {prov: [ids]}, 'recommended': {role: {prov: [ids]}}}"""
    out = {"keys": {}, "chat": {}, "vision": {}, "recommended": {r: {} for r in ROLES}}
    for provider, meta in PROVIDERS.items():
        key = os.getenv(meta["env"], "").strip()
        out["keys"][provider] = bool(key)
        if not key:
            out["chat"][provider] = out["vision"][provider] = []
            continue
        ids, live = await _fetch(provider, key)
        out["chat"][provider] = ids
        vis = [i for i in ids if VISION_HINT.search(i)]
        out["vision"][provider] = vis or [i for i in RECOMMENDED["vision"][provider] if i in ids] or RECOMMENDED["vision"][provider]
        for role in ROLES:
            pool = out["vision"][provider] if role == "vision" else ids
            rec = RECOMMENDED[role][provider]
            out["recommended"][role][provider] = [m for m in rec if m in pool] if live else rec
    return out
