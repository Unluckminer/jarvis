"""Verknüpfungen, die der Haupt-Agent selbst abrufen kann UND die im Chat über das + angeboten werden.

Ohne OAuth/Anmeldung nutzbar: Kalender (ICS-Link), Wetter (Open-Meteo), Webseite, RSS, Notizen, To-dos, Discord-Webhook,
GitHub (Token), Profil, Systemstatus, Uhrzeit. Zugangsdaten liegen nur auf dem Pi (data/connectors.json).
"""
import asyncio
import os
import time
import uuid
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import httpx
from bs4 import BeautifulSoup

import userprofile as prof
import storage
import sysinfo
from tools import fetch_page, is_public_url

CFG = "connectors.json"
SECRET = {"ics", "github_token", "discord_webhook"}
TZ = ZoneInfo(os.getenv("JARVIS_TZ", "Europe/Berlin"))
DAYS = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"]
WMO = {0: "klar", 1: "überwiegend klar", 2: "teils bewölkt", 3: "bedeckt", 45: "Nebel", 48: "Reifnebel", 51: "leichter Nieselregen",
       53: "Nieselregen", 55: "starker Nieselregen", 61: "leichter Regen", 63: "Regen", 65: "starker Regen", 66: "gefrierender Regen",
       67: "starker gefrierender Regen", 71: "leichter Schnee", 73: "Schnee", 75: "starker Schnee", 77: "Schneegriesel",
       80: "leichte Schauer", 81: "Schauer", 82: "heftige Schauer", 85: "Schneeschauer", 86: "starke Schneeschauer",
       95: "Gewitter", 96: "Gewitter mit Hagel", 99: "starkes Gewitter mit Hagel"}


# ---------- Konfiguration ----------
def cfg() -> dict:
    c = storage.read_json(CFG, {})
    return c if isinstance(c, dict) else {}


def set_cfg(key: str, value) -> None:
    if key not in {"ics", "github_token", "discord_webhook", "city", "rss"}:
        raise ValueError("Unbekannte Einstellung")
    c = cfg()
    if key in ("ics", "rss"):  # mehrere Links: Komma oder Zeilenumbruch
        items = [u.strip().replace("webcal://", "https://") for u in str(value or "").replace("\n", ",").split(",") if u.strip()]
        for u in items:
            if not u.startswith("https://") and not u.startswith("http://"):
                raise ValueError("Links müssen mit https:// beginnen (webcal:// wird automatisch umgewandelt).")
        c[key] = items[:8]
    else:
        c[key] = str(value or "").strip()[:300]
        if key == "discord_webhook" and c[key] and not c[key].startswith("https://discord.com/api/webhooks/") and not c[key].startswith("https://discordapp.com/api/webhooks/"):
            raise ValueError("Das ist kein Discord-Webhook (muss mit https://discord.com/api/webhooks/ beginnen).")
    storage.write_json(CFG, c)


def status() -> dict:
    c = cfg()
    return {"ics": len(c.get("ics") or []), "rss": len(c.get("rss") or []), "city": c.get("city", ""),
            "github": bool(c.get("github_token")), "discord": bool(c.get("discord_webhook"))}


def available() -> list[tuple[str, str]]:
    """(Name, Beschreibung) aller Werkzeuge, die der Haupt-Agent gerade nutzen kann."""
    c = cfg()
    t = [("time", "{} aktuelle Uhrzeit/Datum"), ("weather", '{"place":"Ort"} Wetter (ohne place: Standardort der Einstellungen)'),
         ("web", '{"url":"https://…"} Webseite lesen'), ("notes", "{} gespeicherte Notizen lesen"),
         ("note_add", '{"text":"…"} Notiz speichern'), ("todos", "{} offene To-dos lesen"),
         ("todo_add", '{"text":"…"} To-do anlegen'), ("todo_done", '{"text":"Teil des To-do-Textes"} To-do abhaken'),
         ("sysinfo", "{} Zustand des Pi"), ("profile", '{"query":"Stichwort"} nachschlagen, was über den Nutzer/seinen PC bekannt ist')]
    if c.get("ics"):
        t.append(("calendar", '{"days":7} Termine der nächsten Tage'))
    if c.get("github_token"):
        t.append(("github", '{"what":"repos|issues|notifications"} GitHub'))
    if c.get("rss"):
        t.append(("rss", "{} Schlagzeilen der eingetragenen Feeds"))
    if c.get("discord_webhook"):
        t.append(("discord", '{"text":"…"} Nachricht in den Discord-Kanal senden (nur auf ausdrücklichen Wunsch!)'))
    return t


def _res(ok: bool, title: str, text: str) -> dict:
    return {"ok": ok, "title": title, "text": text[:3800]}


# ---------- Werkzeuge ----------
async def t_time(_a):
    n = datetime.now(TZ)
    return _res(True, "Uhrzeit", f"{DAYS[n.weekday()]}, {n:%d.%m.%Y %H:%M} ({TZ.key})")


async def t_calendar(a):
    urls = cfg().get("ics") or []
    if not urls:
        return _res(False, "Kalender", "Kein Kalender verknüpft. Settings → Verknüpfungen → Kalender-Link (ICS) eintragen. "
                                         "Google Kalender: Einstellungen → Kalender → 'Geheime Adresse im iCal-Format'.")
    try:
        import recurring_ical_events
        from icalendar import Calendar
    except ImportError:
        return _res(False, "Kalender", "Die Python-Pakete 'icalendar' und 'recurring-ical-events' fehlen auf dem Pi. "
                                         "Starte ein Update: sudo FORCE=1 ~/jarvis/jarvis-updater.sh")
    days = max(1, min(31, int(a.get("days") or 7)))
    start = datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0)
    end = start + timedelta(days=days)
    events, problems = [], []
    async with httpx.AsyncClient(timeout=20, follow_redirects=True) as c:
        for u in urls:
            try:
                r = await c.get(u)
                r.raise_for_status()
                cal = Calendar.from_ical(r.content)
                for ev in recurring_ical_events.of(cal).between(start, end):
                    s = ev.get("DTSTART").dt
                    e = ev.get("DTEND").dt if ev.get("DTEND") else None
                    allday = not isinstance(s, datetime)
                    sdt = datetime.combine(s, datetime.min.time(), TZ) if allday else (s.astimezone(TZ) if s.tzinfo else s.replace(tzinfo=TZ))
                    events.append((sdt, allday, e, str(ev.get("SUMMARY", "(ohne Titel)")), str(ev.get("LOCATION", "") or "")))
            except Exception as ex:  # noqa: BLE001
                problems.append(f"{type(ex).__name__}: {str(ex)[:80]}")
    events.sort(key=lambda x: x[0])
    lines = []
    for sdt, allday, e, title, loc in events[:40]:
        when = f"{DAYS[sdt.weekday()]} {sdt:%d.%m.}" + ("" if allday else f" {sdt:%H:%M}")
        if not allday and isinstance(e, datetime):
            when += f"–{e.astimezone(TZ):%H:%M}"
        lines.append(f"{when}  {title}" + (f" ({loc})" if loc else ""))
    out = "\n".join(lines) or f"Keine Termine in den nächsten {days} Tagen."
    if problems:
        out += "\n⚠ Kalender-Abruf teils fehlgeschlagen: " + "; ".join(problems) + " (Link noch gültig? In Google ggf. neu erzeugen.)"
    return _res(not (problems and not lines), "Kalender", out)


async def t_weather(a):
    place = str(a.get("place") or cfg().get("city") or "").strip()
    if not place:
        return _res(False, "Wetter", "Ort fehlt. Sag z. B. 'Wetter in Berlin' oder trage unter Settings → Verknüpfungen → Standardort deine Stadt ein.")
    try:
        async with httpx.AsyncClient(timeout=15) as c:
            g = await c.get("https://geocoding-api.open-meteo.com/v1/search", params={"name": place, "count": 1, "language": "de"})
            g.raise_for_status()
            res = (g.json().get("results") or [None])[0]
            if not res:
                return _res(False, "Wetter", f"Ort '{place}' nicht gefunden. Versuche eine größere Stadt oder 'Stadt, Land'.")
            f = await c.get("https://api.open-meteo.com/v1/forecast", params={
                "latitude": res["latitude"], "longitude": res["longitude"], "timezone": "auto", "forecast_days": 4,
                "current": "temperature_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation",
                "daily": "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max"})
            f.raise_for_status()
            j = f.json()
    except httpx.HTTPError as e:
        return _res(False, "Wetter", f"Wetterdienst nicht erreichbar ({type(e).__name__}). Internet am Pi prüfen und erneut versuchen.")
    cur, d = j["current"], j["daily"]
    lines = [f"{res['name']}: jetzt {cur['temperature_2m']:.0f} °C (gefühlt {cur['apparent_temperature']:.0f}), {WMO.get(cur['weather_code'], '?')}, Wind {cur['wind_speed_10m']:.0f} km/h"]
    for i, day in enumerate(d["time"]):
        dd = date.fromisoformat(day)
        lines.append(f"{DAYS[dd.weekday()]} {dd:%d.%m.}: {d['temperature_2m_min'][i]:.0f}–{d['temperature_2m_max'][i]:.0f} °C, "
                     f"{WMO.get(d['weather_code'][i], '?')}, Regen {d['precipitation_probability_max'][i] or 0} %")
    return _res(True, f"Wetter {res['name']}", "\n".join(lines))


async def t_web(a):
    url = str(a.get("url") or "").strip()
    if not url.startswith(("http://", "https://")):
        return _res(False, "Webseite", "Bitte eine vollständige Adresse mit https:// angeben.")
    if not await asyncio.to_thread(is_public_url, url):
        return _res(False, "Webseite", "Diese Adresse ist nicht erlaubt (nur öffentliche Webseiten, nichts aus dem lokalen Netz).")
    text = await fetch_page(url, 6000)
    return _res(bool(text), "Webseite", text or "Die Seite konnte nicht gelesen werden (blockiert, nur JavaScript oder nicht erreichbar).")


async def t_rss(a):
    urls = [a["url"]] if a.get("url") else (cfg().get("rss") or [])
    if not urls:
        return _res(False, "RSS", "Kein Feed eingetragen. Settings → Verknüpfungen → RSS-Feeds.")
    lines = []
    async with httpx.AsyncClient(timeout=15, follow_redirects=True, headers={"User-Agent": "Mozilla/5.0"}) as c:
        for u in urls[:6]:
            if not await asyncio.to_thread(is_public_url, u):
                lines.append(f"⚠ {u[:50]}: nicht erlaubt")
                continue
            try:
                r = await c.get(u)
                r.raise_for_status()
                soup = BeautifulSoup(r.text, "html.parser")
                site = (soup.find("title").get_text(strip=True) if soup.find("title") else u)[:40]
                for it in (soup.find_all("item") or soup.find_all("entry"))[:5]:
                    t = it.find("title")
                    if t:
                        lines.append(f"[{site}] {t.get_text(strip=True)[:120]}")
            except Exception as e:  # noqa: BLE001
                lines.append(f"⚠ {u[:50]}: {type(e).__name__}")
    return _res(bool(lines), "Schlagzeilen", "\n".join(lines) or "Keine Einträge gefunden.")


async def t_github(a):
    tok = cfg().get("github_token")
    if not tok:
        return _res(False, "GitHub", "Kein Token. Settings → Verknüpfungen → GitHub-Token (Fine-grained, Leserechte).")
    what = a.get("what") or "repos"
    path = {"repos": "/user/repos?sort=pushed&per_page=8", "issues": "/issues?filter=assigned&state=open&per_page=8",
            "notifications": "/notifications?per_page=8"}.get(what)
    if not path:
        return _res(False, "GitHub", "Unbekannte Auswahl (repos, issues oder notifications).")
    async with httpx.AsyncClient(timeout=15, headers={"Authorization": f"Bearer {tok}", "Accept": "application/vnd.github+json", "User-Agent": "jarvis"}) as c:
        r = await c.get("https://api.github.com" + path)
    if r.status_code == 401:
        return _res(False, "GitHub", "GitHub lehnt den Token ab (401): abgelaufen oder falsch. Neuen Token erstellen und eintragen.")
    if r.status_code == 403:
        return _res(False, "GitHub", "Zugriff verweigert (403): Token hat dafür keine Berechtigung oder Limit erreicht.")
    if r.status_code >= 400:
        return _res(False, "GitHub", f"GitHub-Fehler {r.status_code}.")
    j = r.json()
    if what == "repos":
        lines = [f"{x['full_name']} – {x.get('description') or 'ohne Beschreibung'} (aktualisiert {x['pushed_at'][:10]})" for x in j]
    elif what == "issues":
        lines = [f"{x['repository']['full_name']}#{x['number']} {x['title']}" for x in j]
    else:
        lines = [f"{x['repository']['full_name']}: {x['subject']['title']}" for x in j]
    return _res(True, "GitHub", "\n".join(lines) or "Nichts gefunden.")


def _items(name: str) -> list:
    v = storage.read_json(name, [])
    return v if isinstance(v, list) else []


async def t_notes(_a):
    n = _items("notes.json")[-15:]
    return _res(True, "Notizen", "\n".join(f"- {x['text']}" for x in n) or "Keine Notizen.")


async def t_note_add(a):
    text = str(a.get("text") or "").strip()[:500]
    if not text:
        return _res(False, "Notiz", "Kein Text angegeben.")
    n = _items("notes.json")[-199:] + [{"id": uuid.uuid4().hex[:6], "text": text, "t": int(time.time())}]
    storage.write_json("notes.json", n)
    return _res(True, "Notiz gespeichert", text)


async def t_todos(_a):
    todo = [x for x in _items("todos.json") if not x.get("done")]
    return _res(True, "To-dos", "\n".join(f"- {x['text']}" for x in todo) or "Keine offenen To-dos.")


async def t_todo_add(a):
    text = str(a.get("text") or "").strip()[:300]
    if not text:
        return _res(False, "To-do", "Kein Text angegeben.")
    t = _items("todos.json")[-199:] + [{"id": uuid.uuid4().hex[:6], "text": text, "done": False, "t": int(time.time())}]
    storage.write_json("todos.json", t)
    return _res(True, "To-do angelegt", text)


async def t_todo_done(a):
    q = str(a.get("text") or "").strip().lower()
    t = _items("todos.json")
    hit = next((x for x in t if not x.get("done") and q and q in x["text"].lower()), None)
    if not hit:
        return _res(False, "To-do", f"Kein offenes To-do mit '{q}' gefunden.")
    hit["done"] = True
    storage.write_json("todos.json", t)
    return _res(True, "To-do erledigt", hit["text"])


async def t_discord(a):
    hook = cfg().get("discord_webhook")
    if not hook:
        return _res(False, "Discord", "Kein Webhook. Settings → Verknüpfungen → Discord-Webhook (Kanal → Integrationen → Webhooks).")
    text = str(a.get("text") or "").strip()[:1900]
    if not text:
        return _res(False, "Discord", "Kein Text angegeben.")
    async with httpx.AsyncClient(timeout=15) as c:
        r = await c.post(hook, json={"content": text, "allowed_mentions": {"parse": []}})
    if r.status_code in (401, 404):
        return _res(False, "Discord", "Der Webhook existiert nicht mehr oder ist ungültig. Im Discord-Kanal einen neuen erstellen.")
    if r.status_code >= 400:
        return _res(False, "Discord", f"Discord meldet Fehler {r.status_code}.")
    return _res(True, "Discord gesendet", text)


async def t_sysinfo(_a):
    s = await sysinfo.snapshot()
    return _res(True, "Pi-Status", f"{s['host']}: CPU {s['cpu']} %, {s['temp']} °C, RAM {s['mem_used'] // 1048576}/{s['mem_total'] // 1048576} MB, "
                                   f"Disk {s['disk_pct']} %, Dienste: " + ", ".join(f"{k}={v}" for k, v in s["svc"].items()))


async def t_profile(a):
    return _res(True, "Profil", prof.lookup(str(a.get("query") or "")))


TOOLS = {"time": t_time, "calendar": t_calendar, "weather": t_weather, "web": t_web, "rss": t_rss, "github": t_github,
         "notes": t_notes, "note_add": t_note_add, "todos": t_todos, "todo_add": t_todo_add, "todo_done": t_todo_done,
         "discord": t_discord, "sysinfo": t_sysinfo, "profile": t_profile}


async def run(tool: str, args: dict | None = None) -> dict:
    fn = TOOLS.get(tool)
    if not fn:
        return _res(False, tool, f"Unbekanntes Werkzeug '{tool}'.")
    try:
        return await asyncio.wait_for(fn(args if isinstance(args, dict) else {}), 40)
    except asyncio.TimeoutError:
        return _res(False, tool, "Zeitüberschreitung (40 s). Der Dienst antwortet nicht – später erneut versuchen.")
    except Exception as e:  # noqa: BLE001
        return _res(False, tool, f"Unerwarteter Fehler ({type(e).__name__}): {str(e)[:150]}")
