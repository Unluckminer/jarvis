"""Haupt-Agent + parallele Sub-Agenten. Eine Session = ein verbundener Laptop."""
import asyncio
import json
import os
import uuid

from fastapi import WebSocket

from llm import chat, describe_screen, parse_json
from tools import fetch_page, web_search

CONTROL_ROLES = {"browser", "entry", "system"}  # steuern den Laptop -> teilen sich Maus/Tastatur

MAIN_PROMPT = """Du bist JARVIS, der Haupt-Agent eines persönlichen Assistenten. Antworte immer auf Deutsch, kurz und souverän.
Du entscheidest: selbst antworten oder Sub-Agenten losschicken. Sub-Agenten arbeiten im Hintergrund, du bleibst frei.
Rollen:
- research: Web-Recherche (suchen, Seiten lesen, zusammenfassen)
- browser: steuert Webseiten im Browser des Laptops (URL öffnen, klicken, tippen)
- entry: trägt Daten ein (Formulare, Dokumente, Tabellen) per Tastatur/Maus am Laptop
- system: Programme öffnen, Systembefehle, Dateien
Antworte NUR mit JSON: {"reply": "...", "tasks": [{"role": "research|browser|entry|system", "goal": "präzise Aufgabe mit allen nötigen Infos"}]}
- Ohne Sub-Agenten: "tasks" ist leer, "reply" enthält die vollständige Antwort.
- Mit Sub-Agenten: "reply" ist nur eine kurze Bestätigung ("Bin dran – ich recherchiere das.").
- Unabhängige Teilaufgaben = mehrere Tasks (laufen parallel). Gib jedem Task alle Infos, die er braucht, er sieht den Chat nicht.
- Wenn ein [Bildschirm-Kontext] angegeben ist, beziehe dich darauf und gib ihn relevanten Tasks im goal mit."""

ACTION_PROMPT = """Du bist ein Sub-Agent (Rolle: {role}) und steuerst den Windows-Laptop des Nutzers.
Aufgabe: {goal}
Bildschirm-Kontext (falls vorhanden): {screen}

Arbeite in kleinen Schritten. Antworte pro Schritt mit GENAU einer Aktion als JSON:
{"thought": "kurz, was du tust", "action": {...}}
Aktionen:
- {"type":"open_app","name":"notepad"}
- {"type":"open_url","url":"https://..."}
- {"type":"type_text","text":"..."}               tippt in das aktive Feld
- {"type":"hotkey","keys":["ctrl","l"]}
- {"type":"click"}                                  klickt an der aktuellen Cursor-Position
- {"type":"click","x":123,"y":456,"double":false,"button":"left"}
- {"type":"scroll","amount":-300}                   positiv = hoch, negativ = runter
- {"type":"wait","seconds":1}
- {"type":"run_command","command":"..."}           PowerShell, der Nutzer muss bestätigen
- {"type":"list_dir","path":"~/Downloads"}           Ordner auflisten (nur wenn Dateizugriff erlaubt)
- {"type":"read_file","path":"..."}                  Textdatei lesen (erste ~1200 Zeichen)
- {"type":"write_file","path":"...","text":"..."}    Datei schreiben, der Nutzer muss bestätigen
- {"type":"look","question":"..."}                 kleiner Screenshot um den Cursor, nur wenn unbedingt nötig (noch {looks} erlaubt)
- {"type":"done","summary":"Ergebnis für den Nutzer"}
Regeln: Nach open_url/open_app kurz wait. Koordinaten nur nutzen, wenn du sie sicher kennst (z. B. Cursor-Position). Bevorzuge Tastatur-Shortcuts. Keine zerstörerischen Befehle. Wenn fertig oder blockiert: done."""


class Session:
    def __init__(self, ws: WebSocket):
        self.ws = ws
        self.pending: dict[str, asyncio.Future] = {}
        self.history: list[dict] = []
        self.tasks: set[asyncio.Task] = set()
        self.pool = asyncio.Semaphore(int(os.getenv("MAX_PARALLEL_AGENTS", "6")))
        self.desk = asyncio.Lock()  # nur ein Agent steuert gleichzeitig Maus/Tastatur

    # ---------- Kommunikation ----------
    async def send(self, obj: dict):
        try:
            await self.ws.send_text(json.dumps(obj, ensure_ascii=False))
        except Exception:  # noqa: BLE001
            pass

    def resolve(self, msg: dict):
        fut = self.pending.get(msg.get("req_id"))
        if fut and not fut.done():
            fut.set_result(msg)

    async def do(self, action: dict, timeout: int = 120) -> dict:
        """Schickt eine Aktion an den Laptop und wartet auf das Ergebnis."""
        rid = uuid.uuid4().hex[:10]
        fut = asyncio.get_running_loop().create_future()
        self.pending[rid] = fut
        await self.send({"type": "action", "req_id": rid, "action": action})
        try:
            return await asyncio.wait_for(fut, timeout)
        finally:
            self.pending.pop(rid, None)

    def stop_all(self):
        for t in list(self.tasks):
            t.cancel()

    def close(self):
        self.stop_all()
        for fut in self.pending.values():
            fut.cancel()

    async def status(self, aid, role, goal, status, note=""):
        await self.send({"type": "agent", "id": aid, "role": role, "goal": goal[:90],
                         "status": status, "note": note})

    # ---------- Haupt-Agent ----------
    async def handle_command(self, msg: dict):
        text = (msg.get("text") or "").strip()
        if not text:
            return
        screen_ctx = ""
        scr = msg.get("screen")
        if scr and scr.get("image"):
            await self.send({"type": "status", "text": "Cursor-Blick wird ausgewertet …"})
            try:
                screen_ctx = await describe_screen(scr["image"], scr.get("cursor"), text)
            except Exception as e:  # noqa: BLE001
                screen_ctx = f"(Screenshot konnte nicht ausgewertet werden: {str(e)[:120]})"

        content = text + (f"\n\n[Bildschirm-Kontext um den Cursor: {screen_ctx}]" if screen_ctx else "")
        self.history.append({"role": "user", "content": content})
        try:
            raw = await chat("MAIN_MODELS", [{"role": "system", "content": MAIN_PROMPT}] + self.history[-12:])
        except Exception as e:  # noqa: BLE001
            await self.send({"type": "error", "text": str(e)})
            return

        data = parse_json(raw) or {"reply": raw, "tasks": []}
        reply = data.get("reply") or "Erledigt."
        self.history.append({"role": "assistant", "content": reply})
        await self.send({"type": "reply", "text": reply})

        for t in (data.get("tasks") or [])[:5]:
            task = asyncio.create_task(self.run_agent(t.get("role", "research"), t.get("goal", ""), screen_ctx))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)

    # ---------- Sub-Agenten ----------
    async def run_agent(self, role: str, goal: str, screen_ctx: str):
        aid = uuid.uuid4().hex[:8]
        role = role if role in CONTROL_ROLES | {"research"} else "research"
        await self.status(aid, role, goal, "queued", "wartet")
        try:
            async with self.pool:
                if role == "research":
                    text = await self.research(aid, goal)
                else:
                    await self.status(aid, role, goal, "queued", "wartet auf Laptop-Steuerung")
                    async with self.desk:
                        text = await self.control(aid, role, goal, screen_ctx)
            await self.status(aid, role, goal, "done", "fertig")
            await self.send({"type": "result", "agent_id": aid, "role": role, "text": text})
            self.history.append({"role": "assistant", "content": f"[Ergebnis {role}] {text}"[:1500]})
        except asyncio.CancelledError:
            await self.status(aid, role, goal, "error", "gestoppt")
            raise
        except Exception as e:  # noqa: BLE001
            await self.status(aid, role, goal, "error", str(e)[:100])
            await self.send({"type": "result", "agent_id": aid, "role": role, "text": f"Fehler: {str(e)[:300]}"})

    async def research(self, aid: str, goal: str) -> str:
        st = lambda note: self.status(aid, "research", goal, "running", note)  # noqa: E731
        await st("plane Suche")
        raw = await chat("AGENT_MODELS", [
            {"role": "system", "content": 'Erzeuge 2 prägnante Websuchen für die Aufgabe. Nur JSON: {"queries":["...","..."]}'},
            {"role": "user", "content": goal}], max_tokens=150)
        queries = (parse_json(raw) or {}).get("queries") or [goal]

        await st("suche im Web")
        results = await asyncio.gather(*[web_search(q) for q in queries[:2]], return_exceptions=True)
        hits, seen = [], set()
        for r in results:
            if isinstance(r, Exception):
                continue
            for h in r:
                if h.get("href") and h["href"] not in seen:
                    seen.add(h["href"])
                    hits.append(h)
        hits = hits[:5]

        await st("lese Quellen")
        pages = await asyncio.gather(*[fetch_page(h["href"]) for h in hits[:3]])
        pages = list(pages) + [""] * (len(hits) - len(pages))
        ctx = "\n\n".join(f"[{i + 1}] {h.get('title')} ({h['href']})\n{h.get('body', '')}\n{p}"
                          for i, (h, p) in enumerate(zip(hits, pages)))

        await st("fasse zusammen")
        return await chat("AGENT_MODELS", [
            {"role": "system", "content": "Beantworte die Aufgabe auf Deutsch, präzise und knapp, nur auf Basis der Quellen. "
                                           "Nenne Quellen als [1], [2] und liste am Ende die URLs."},
            {"role": "user", "content": f"Aufgabe: {goal}\n\nQuellen:\n{ctx or '(keine Treffer)'}"}], max_tokens=900)

    async def control(self, aid: str, role: str, goal: str, screen_ctx: str) -> str:
        looks_left = int(os.getenv("MAX_EXTRA_LOOKS", "2"))
        system = (ACTION_PROMPT.replace("{role}", role).replace("{goal}", goal)
                  .replace("{screen}", screen_ctx or "keiner").replace("{looks}", str(looks_left)))
        msgs = [{"role": "system", "content": system}, {"role": "user", "content": "Starte."}]

        for step in range(1, 16):
            await self.status(aid, role, goal, "running", f"Schritt {step}")
            raw = await chat("AGENT_MODELS", msgs, max_tokens=500)
            data = parse_json(raw)
            if not data or not isinstance(data.get("action"), dict):
                msgs += [{"role": "assistant", "content": raw},
                         {"role": "user", "content": 'Ungültig. Antworte NUR mit {"thought":"...","action":{...}}.'}]
                continue
            act = data["action"]
            typ = act.get("type")
            msgs.append({"role": "assistant", "content": json.dumps(data, ensure_ascii=False)})
            if typ == "done":
                return act.get("summary", "Erledigt.")

            await self.status(aid, role, goal, "running", str(data.get("thought") or typ)[:80])
            if typ == "look":
                if looks_left <= 0:
                    result = "Keine weiteren Blicke erlaubt."
                else:
                    looks_left -= 1
                    r = await self.do({"type": "look"})
                    if r.get("ok") and r.get("image"):
                        result = await describe_screen(r["image"], r.get("cursor"), act.get("question", "Was ist hier?"))
                    else:
                        result = "FEHLER: Screenshot fehlgeschlagen."
            else:
                r = await self.do(act)
                result = ("OK: " if r.get("ok") else "FEHLER: ") + str(r.get("output", ""))[:1200]
            msgs.append({"role": "user", "content": "Ergebnis: " + result})
        return "Abgebrochen: Schrittlimit erreicht."
