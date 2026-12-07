"""Laufzeit-Einstellungen, die der Laptop (Tab Settings) auf dem Pi setzt. Gespeichert in data/settings.json."""
import os

import storage

FILE = "settings.json"


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, default))
    except ValueError:
        return default


# key: (default, min, max) für Zahlen · key: (default, erlaubte Werte) für Auswahl · key: default für bool
SCHEMA = {
    "max_parallel": (_env_int("MAX_PARALLEL_AGENTS", 6), 1, 10),
    "extra_looks": (_env_int("MAX_EXTRA_LOOKS", 2), 0, 5),
    "max_steps": (15, 5, 30),
    "facets": (3, 1, 4),
    "reply_length": ("normal", ("kurz", "normal", "ausfuehrlich")),
    "whisper_lang": ("de", ("de", "en", "auto")),
    "team": True,
    "use_profile": True,
    "profile_ai": True,
    "auto_connectors": True,
}


def defaults() -> dict:
    return {k: (v[0] if isinstance(v, tuple) else v) for k, v in SCHEMA.items()}


def _coerce(key: str, value):
    spec = SCHEMA[key]
    if isinstance(spec, bool):
        return bool(value)
    if isinstance(spec[1], tuple):
        return value if value in spec[1] else spec[0]
    try:
        return max(spec[1], min(spec[2], int(value)))
    except (TypeError, ValueError):
        return spec[0]


def load() -> dict:
    saved = storage.read_json(FILE, {})
    out = defaults()
    if isinstance(saved, dict):
        for k in SCHEMA:
            if k in saved:
                out[k] = _coerce(k, saved[k])
    return out


def update(patch: dict) -> dict:
    cur = load()
    for k, v in (patch or {}).items():
        if k in SCHEMA:
            cur[k] = _coerce(k, v)
    storage.write_json(FILE, cur)
    return cur
