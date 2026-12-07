"""Wissens-Netz über den Nutzer.

Der Laptop liefert einen PC-Scan, der NUR Namen und Ordnerstruktur enthält (nie Dateiinhalte, nie .env/Schlüssel/Passwörter).
Hier werden daraus Knoten gebaut, die KI ordnet sie ein und schreibt eine Kurzbeschreibung. Gespeichert in data/profile.json.
"""
import asyncio
import re
from datetime import datetime, timezone

import storage
from llm import LLMError, chat, parse_json

FILE = "profile.json"
SECRET_NAME = re.compile(r"(^\.env|\.(pem|key|pfx|p12|kdbx|ppk|jks|keystore|gpg|asc)$|^id_(rsa|ed25519|dsa|ecdsa)|secret|credential|passw|token)", re.I)
NOISE_APP = re.compile(r"(redistributable|runtime|\bsdk\b|driver|\bupdate\b|helper|vulkan|directx|visual c\+\+|\.net |webview2|bonjour|"
                       r"vcredist|service pack|hotfix|security update|language pack|telemetry|installer|physx|hd audio|geforce experience|"
                       r"realtek|intel\(r\)|amd (software|chipset)|microsoft (edge|update)|windows (software|driver|sdk)|"
                       r"steamworks|proton|steam linux|^microsoft \w+ (language|proofing)|\bkb\d{6,})", re.I)
KNOWN = {  # Muster -> Tag (bekannte Werkzeuge bekommen mehr Gewicht)
    r"visual studio code|^code$|vscode": "Editor", r"cursor": "Editor", r"visual studio": "IDE", r"pycharm|webstorm|intellij|rider|clion": "IDE",
    r"^git\b|github desktop": "Git", r"node\.?js": "Node.js", r"python": "Python", r"docker": "Docker", r"postman": "API-Tool",
    r"obs ?studio|streamlabs": "Streaming/Aufnahme", r"davinci|resolve": "Videoschnitt", r"premiere": "Videoschnitt", r"after effects": "Motion Design",
    r"capcut|filmora|vegas|kdenlive|shotcut": "Videoschnitt", r"photoshop|gimp|krita|affinity|canva|figma": "Grafik",
    r"blender|unity|unreal|godot": "3D/Gamedev", r"audacity|fl studio|ableton|reaper": "Audio", r"discord": "Discord", r"steam$|^steam\b": "Steam",
    r"epic games": "Epic Games", r"spotify": "Musik", r"minecraft": "Minecraft", r"tailscale": "VPN", r"balena|raspberry pi imager": "Raspberry Pi",
    r"notion|obsidian": "Notizen", r"chrome|firefox|brave|opera|vivaldi": "Browser", r"7-zip|winrar": "Archiv", r"vlc": "Medien",
}
MARK_TAG = {"package.json": "Node.js", "requirements.txt": "Python", "pyproject.toml": "Python", "setup.py": "Python", "Cargo.toml": "Rust",
            "go.mod": "Go", "pom.xml": "Java", "build.gradle": "Java", "build.gradle.kts": "Kotlin/Java", "CMakeLists.txt": "C/C++",
            "platformio.ini": "PlatformIO", "project.godot": "Godot", "Dockerfile": "Docker", "docker-compose.yml": "Docker",
            "composer.json": "PHP", "Gemfile": "Ruby", "pubspec.yaml": "Flutter", "tsconfig.json": "TypeScript", ".git": "Git",
            "index.html": "Web", "ProjectSettings": "Unity", "render.yaml": "Render", "wrangler.toml": "Cloudflare", "vercel.json": "Vercel",
            ".sln": ".NET", ".csproj": "C#", ".uproject": "Unreal", "main.py": "Python", "bot.py": "Bot"}
EXT_NAMES = {"py": "Python", "js": "JavaScript", "ts": "TypeScript", "html": "Web", "css": "Web", "java": "Java", "cs": "C#", "cpp": "C++",
             "c": "C", "rs": "Rust", "go": "Go", "gd": "GDScript", "lua": "Lua", "php": "PHP", "kt": "Kotlin", "swift": "Swift", "sh": "Shell"}
CAT_DE = {"project": "Projekte", "game": "Spiele", "app": "Programme", "creative": "Kreativ", "folder": "Ordner", "hardware": "Hardware"}


def _s(v, n: int = 100) -> str:
    return str(v if v is not None else "")[:n]


def _ok_name(n: str) -> bool:
    return bool(n) and not SECRET_NAME.search(n)


def _days_since(iso: str) -> int:
    try:
        return max(0, (datetime.now(timezone.utc) - datetime.fromisoformat(iso.replace("Z", "+00:00"))).days)
    except ValueError:
        return 365


def _clean_app(name: str) -> str:
    n = re.sub(r"\(64-bit\)|\(x64\)|\(x86\)|\(64 bit\)", "", name, flags=re.I)
    n = re.sub(r"\s+(version\s*)?v?\d+(\.\d+)+.*$", "", n, flags=re.I)
    return re.sub(r"\s{2,}", " ", n).strip(" -–")


def _tool_tag(name: str) -> str | None:
    low = name.lower()
    return next((tag for pat, tag in KNOWN.items() if re.search(pat, low)), None)


# ---------- Rohdaten -> Knoten (deterministisch, ohne KI) ----------
def build_nodes(raw: dict) -> list[dict]:
    nodes: list[dict] = []

    def add(cat, label, **kw):
        nodes.append({"id": f"{cat[0]}{len(nodes)}", "cat": cat, "label": _s(label, 60), "path": _s(kw.get("path"), 120),
                      "tags": [t for t in dict.fromkeys(kw.get("tags") or []) if t][:5], "summary": _s(kw.get("summary"), 160),
                      "imp": int(max(0, min(100, kw.get("imp", 30)))), "ai": False})

    for p in (raw.get("projects") or [])[:250]:
        name = _s(p.get("name"), 60)
        if not _ok_name(name):
            continue
        tags = [MARK_TAG.get(m) for m in (p.get("markers") or [])]
        langs = sorted((p.get("langs") or {}).items(), key=lambda kv: -int(kv[1] or 0))[:2]
        tags += [EXT_NAMES.get(k) for k, _ in langs]
        top = [t for t in (p.get("top") or []) if _ok_name(str(t))][:6]
        days = _days_since(_s(p.get("mtime"), 30))
        summ = ("enthält " + ", ".join(map(str, top))) if top else ""
        if p.get("sub"):
            summ = f"{len(p['sub'])} Teilprojekte: " + ", ".join(_s(s.get("name"), 24) for s in p["sub"][:4]) + (" · " + summ if summ else "")
        add("project", name, path=p.get("path"), tags=tags, summary=summ, imp=92 - min(70, days // 4))
    for g in (raw.get("games") or [])[:200]:
        name = _s(g.get("name"), 60)
        if _ok_name(name) and not NOISE_APP.search(name):
            add("game", name, path=g.get("path"), tags=[_s(g.get("source"), 20)], imp=55)
    seen = set()
    apps = list(raw.get("apps") or []) + [{"name": n, "publisher": "", "hint": True} for n in (raw.get("startmenu") or [])[:200]] \
        + [{"name": n, "publisher": "", "hint": True} for n in (raw.get("appdata") or [])[:150]]
    for a in apps:
        name = _clean_app(_s(a.get("name"), 80))
        key = name.lower()
        if len(name) < 2 or key in seen or NOISE_APP.search(name) or not _ok_name(name):
            continue
        seen.add(key)
        tool = _tool_tag(name)
        add("app", name, tags=[tool, _s(a.get("publisher"), 30)], summary="", imp=62 if tool else 28)
    for c in (raw.get("creative") or [])[:80]:
        name = _s(c.get("name"), 60)
        if _ok_name(name):
            add("creative", name, path=c.get("where"), tags=[_s(c.get("ext"), 10).lstrip(".").upper()], imp=50)
    for fname, f in (raw.get("folders") or {}).items():
        exts = ", ".join(f"{n} {e}" for e, n in sorted((f.get("exts") or {}).items(), key=lambda kv: -int(kv[1] or 0))[:4])
        add("folder", fname, summary=f"{int(f.get('count') or 0)} Einträge" + (f": {exts}" if exts else ""), imp=24)
    hw = raw.get("hw") or {}
    for g in (hw.get("gpu") or [])[:2]:
        add("hardware", g, tags=["GPU"], imp=40)
    if hw.get("cpu"):
        add("hardware", hw["cpu"], tags=["CPU", f"{hw.get('ramGB', '?')} GB RAM"], imp=36)
    return nodes


# ---------- KI-Einordnung ----------
CLASSIFY = ("Du ordnest Funde vom PC eines Nutzers ein. Du siehst NUR Namen und Ordnerstruktur, nie Dateiinhalte. "
            "Zeile = id|kategorie|name|tags|zusatz. Antworte NUR mit JSON: {\"items\":[{\"id\":\"…\",\"summary\":\"max 14 Wörter, was es vermutlich ist/ist wofür\","
            "\"tags\":[\"max 3 kurze Schlagworte\"],\"imp\":0-100}]}. imp = wie typisch/wichtig für die Person (aktive Projekte, oft genutzte Programme hoch; "
            "Systemkomponenten, Treiber, Laufzeiten niedrig, <10). Rate nichts Privates; bei Unsicherheit 'vermutlich'.")


async def _classify(batch: list[dict]) -> dict:
    lines = "\n".join(f"{n['id']}|{n['cat']}|{n['label']}|{','.join(n['tags'])}|{n['summary'][:80] or n['path'][-60:]}" for n in batch)
    raw = await chat("AGENT_MODELS", [{"role": "system", "content": CLASSIFY}, {"role": "user", "content": lines}], temperature=0.2, max_tokens=2200)
    data = parse_json(raw) or {}
    return {str(i.get("id")): i for i in (data.get("items") or []) if isinstance(i, dict)}


async def enrich(nodes: list[dict], progress) -> list[str]:
    """Gibt Warnungen zurück. Nodes werden direkt ergänzt."""
    warnings: list[str] = []
    cand = [n for n in nodes if n["cat"] in ("project", "game", "app", "creative")]
    cand.sort(key=lambda n: -n["imp"])
    cand = cand[:240]
    batches = [cand[i:i + 60] for i in range(0, len(cand), 60)]
    sem = asyncio.Semaphore(2)
    done = 0
    by_id = {n["id"]: n for n in nodes}

    async def one(b):
        nonlocal done
        async with sem:
            try:
                res = await _classify(b)
            except LLMError as e:
                warnings.append(str(e).splitlines()[0] + " (Einordnung übersprungen, einfache Auswertung wird genutzt)")
                return
            except Exception as e:  # noqa: BLE001
                warnings.append(f"KI-Antwort nicht lesbar ({type(e).__name__})")
                return
            for i, r in res.items():
                n = by_id.get(i)
                if not n:
                    continue
                if r.get("summary"):
                    n["summary"] = _s(r["summary"], 160)
                tags = [_s(t, 24) for t in (r.get("tags") or []) if t][:3]
                if tags:
                    n["tags"] = list(dict.fromkeys(tags + n["tags"]))[:5]
                try:
                    n["imp"] = int(max(0, min(100, int(r.get("imp", n["imp"])))))
                except (TypeError, ValueError):
                    pass
                n["ai"] = True
            done += 1
            await progress(f"KI ordnet ein … {done}/{len(batches)}")

    await asyncio.gather(*[one(b) for b in batches])
    return list(dict.fromkeys(warnings))[:3]


ABOUT = ("Du erstellst aus einem PC-Scan (nur Namen/Struktur, keine Inhalte) ein sachliches Profil des Nutzers für seinen KI-Assistenten. "
         "Nutze nur, was aus den Daten ableitbar ist; Vermutungen mit 'vermutlich' kennzeichnen; nichts Intimes erfinden. "
         "Antworte NUR mit JSON: {\"about\":\"4-6 Sätze auf Deutsch, was die Person tut/nutzt/spielt/baut\",\"interests\":[\"max 8\"],"
         "\"skills\":[\"max 8\"],\"facts\":[\"max 12 kurze Fakten, z. B. 'Baut Discord-Bots in Python'\"]}")


def _digest(nodes: list[dict], raw: dict) -> str:
    def top(cat, n):
        return sorted((x for x in nodes if x["cat"] == cat), key=lambda x: -x["imp"])[:n]
    out = []
    for cat, n in (("project", 18), ("game", 20), ("app", 30), ("creative", 10), ("folder", 8)):
        items = top(cat, n)
        if items:
            out.append(f"{CAT_DE[cat]} ({sum(1 for x in nodes if x['cat'] == cat)}): " +
                       "; ".join(f"{x['label']}" + (f" [{', '.join(x['tags'][:3])}]" if x["tags"] else "") + (f" – {x['summary'][:60]}" if x["summary"] else "") for x in items))
    hw = raw.get("hw") or {}
    if hw:
        out.append(f"Hardware: {hw.get('cpu', '?')}, {hw.get('ramGB', '?')} GB RAM, GPU: {', '.join(hw.get('gpu') or []) or '?'}")
    return "\n".join(out)[:6000]


async def make_about(nodes: list[dict], raw: dict) -> dict:
    raw_txt = await chat("AGENT_MODELS", [{"role": "system", "content": ABOUT}, {"role": "user", "content": _digest(nodes, raw)}],
                         temperature=0.3, max_tokens=900)
    d = parse_json(raw_txt) or {}
    lst = lambda k, n: [_s(x, 80) for x in (d.get(k) or []) if x][:n]  # noqa: E731
    return {"about": _s(d.get("about"), 900), "interests": lst("interests", 8), "skills": lst("skills", 8), "facts": lst("facts", 12)}


# ---------- Öffentliche Funktionen ----------
async def build(raw: dict, use_ai: bool, progress) -> dict:
    await progress("Werte Scan aus …")
    nodes = build_nodes(raw)
    warnings: list[str] = []
    about = {"about": "", "interests": [], "skills": [], "facts": []}
    if use_ai and nodes:
        warnings = await enrich(nodes, progress)
        await progress("KI schreibt dein Profil …")
        try:
            about = await make_about(nodes, raw)
        except Exception as e:  # noqa: BLE001
            warnings.append((str(e).splitlines()[0] if isinstance(e, LLMError) else f"Profiltext fehlgeschlagen ({type(e).__name__})")[:140])
    nodes = [n for n in nodes if n["imp"] >= 8]
    counts = {c: sum(1 for n in nodes if n["cat"] == c) for c in CAT_DE}
    prof = {"version": 1, "updated": datetime.now(timezone.utc).isoformat(timespec="seconds"), "host": _s(raw.get("host"), 40),
            **about, "nodes": nodes, "stats": {**(raw.get("stats") or {}), "counts": counts}, "warnings": warnings, "ai": bool(use_ai)}
    storage.write_json(FILE, prof)
    return prof


def load() -> dict | None:
    p = storage.read_json(FILE, None)
    return p if isinstance(p, dict) and p.get("nodes") is not None else None


def clear() -> None:
    try:
        (storage.data_dir() / FILE).unlink()
    except OSError:
        pass


def public(p: dict | None) -> dict | None:
    if not p:
        return None
    nodes = sorted(p.get("nodes", []), key=lambda n: -n.get("imp", 0))[:360]
    return {**{k: p.get(k) for k in ("updated", "host", "about", "interests", "skills", "facts", "stats", "warnings", "ai")}, "nodes": nodes}


def summary(max_chars: int = 1100) -> str:
    p = load()
    if not p:
        return ""
    when = (p.get("updated") or "")[:10]
    out = [f"Über den Nutzer (PC-Scan vom {when}; nur Namen/Struktur, nie Dateiinhalte):"]
    if p.get("about"):
        out.append(p["about"])
    if p.get("interests"):
        out.append("Interessen: " + ", ".join(p["interests"][:8]))
    if p.get("skills"):
        out.append("Können: " + ", ".join(p["skills"][:8]))
    for cat, n in (("project", 8), ("game", 8), ("app", 10)):
        items = sorted((x for x in p["nodes"] if x["cat"] == cat), key=lambda x: -x["imp"])[:n]
        if items:
            out.append(f"{CAT_DE[cat]}: " + ", ".join(x["label"] for x in items))
    return "\n".join(out)[:max_chars]


def lookup(query: str) -> str:
    p = load()
    if not p:
        return "Noch kein PC-Scan vorhanden. Der Nutzer kann im Tab Netz → 'Du' → 'PC scannen' einen starten."
    toks = [t for t in re.split(r"\W+", query.lower()) if len(t) > 1]
    if not toks:
        c = p.get("stats", {}).get("counts", {})
        return (p.get("about") or "") + "\n" + ", ".join(f"{CAT_DE[k]}: {v}" for k, v in c.items() if v) + \
            ("\nFakten: " + "; ".join(p.get("facts", [])[:8]) if p.get("facts") else "")
    scored = []
    for n in p["nodes"]:
        hay = " ".join([n["label"], n["summary"], " ".join(n["tags"]), n["path"], CAT_DE.get(n["cat"], "")]).lower()
        s = sum(2 if t in n["label"].lower() else 1 for t in toks if t in hay)
        if s:
            scored.append((s, n["imp"], n))
    scored.sort(key=lambda x: (-x[0], -x[1]))
    lines = [f"[{CAT_DE.get(n['cat'], n['cat'])}] {n['label']}" + (f" – {n['summary']}" if n["summary"] else "") + (f" ({n['path']})" if n["path"] else "")
             for _, _, n in scored[:12]]
    return "\n".join(lines) or f"Nichts zu '{query}' im PC-Scan gefunden."
