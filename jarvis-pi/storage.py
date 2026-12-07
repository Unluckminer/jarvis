"""Gemeinsamer Speicher für Laufzeitdaten (überlebt Updates: liegt neben dem app-Ordner in ../data)."""
import json
import os
from pathlib import Path


def data_dir() -> Path:
    here = Path(__file__).resolve().parent
    data = here.parent / "data"  # Pi-Layout: ~/jarvis/app + ~/jarvis/data
    return data if data.is_dir() else here


def read_json(name: str, default):
    try:
        return json.loads((data_dir() / name).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def write_json(name: str, obj) -> None:
    p = data_dir() / name
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, p)
    try:
        os.chmod(p, 0o600)
    except OSError:
        pass
