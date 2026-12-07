"""Haupt-Agent + Sub-Agenten (+ Sub-Sub-Agenten für Recherche). Eine Session = ein verbundener Laptop."""
import asyncio
import json
import uuid

from fastapi import WebSocket

import connectors
import search
import speech
import userconf
import userprofile
from llm import LLMError, chat, describe_image, describe_screen, parse_json
from tools import fetch_page

CONTROL_ROLES = {"browser", "entry", "system"}  # steuern den Laptop -> teilen sich Maus/Tastatur
STYLE = {"kurz": "Antworte sehr kurz (1–2 Sätze).", "normal": "Antworte kurz und souverän.",
         "ausfuehrlich": "Antworte ausführlich und gut strukturiert."}

MAIN_PROMPT = """Du bist JARVIS, der Haupt-Agent eines persönlichen Assistenten. Antworte immer auf Deutsch. {style}
Du entscheidest: selbst antworten, Daten abrufen oder Sub-Agenten losschicken. Sub-Agenten arbeiten im Hintergrund, du bleibst frei.
Rollen:
- research: Web-Recherche (sucht selbst mehrere Teilfragen parallel über Sub-Sub-Agenten, liest Seiten, fasst zusammen)
- browser: steuert Webseiten im Browser des Laptops (URL öffnen, klicken, tippen)
- entry: trägt Daten ein (Formulare, Dokumente, Tabellen) per Tastatur/Maus am Laptop
- system: Programme öffnen, Systembefehle, Dateien, Musik/Lautstärke, Benachrichtigungen, Zwischenablage
Antworte NUR mit JSON: {"reply": "...", "tasks": [{"role": "research|browser|entry|system", "goal": "präzise Aufgabe mit allen nötigen Infos"}]}
- Ohne Sub-Agenten: "tasks" ist leer, "reply" enthält die vollständige Antwort.
- Mit Sub-Agenten: "reply" ist nur eine kurze Bestätigung ("Bin dran – ich recherchiere das.").
- Mehrere Tasks = ein Team: sie laufen parallel und der Nutzer bekommt am Ende EINE gemeinsame Antwort. Teile also nur auf, was wirklich getrennt bearbeitet werden kann; eine Recherche-Frage ist EIN research-Task.
- Gib jedem Task alle Infos, die er braucht, er sieht den Chat nicht.
- Ein [Bildschirm-Kontext]/[Anhang] gilt für den Nutzerwunsch; gib relevante Teile den Tasks im goal mit.
Daten abrufen: Brauchst du Infos aus einer Verknüpfung, antworte NUR mit {"fetch":[{"tool":"name","args":{…}}]}. Du bekommst die Ergebnisse und antwortest dann normal. Rufe nichts ab, was du schon weißt.
Verfügbare Werkzeuge für "fetch":
{tools}
{profile}"""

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
- {"type":"run_command","command":"..."}           PowerShell (der Nutzer bestätigt, falls nicht abgeschaltet)
- {"type":"list_dir","path":"~/Downloads"}           Ordner auflisten (nur wenn Dateizugriff erlaubt)
- {"type":"read_file","path":"..."}                  Textdatei lesen (erste ~1200 Zeichen)
- {"type":"write_file","path":"...","text":"..."}    Datei schreiben (Bestätigung durch den Nutzer)
- {"type":"media","key":"playpause|next|prev|mute|volup|voldown"}   Musik/Lautstärke
- {"type":"notify","title":"...","text":"..."}      Windows-Benachrichtigung
- {"type":"timer","seconds":300,"text":"Pizza fertig"}  Erinnerung nach X Sekunden
- {"type":"clipboard_read"} / {"type":"clipboard_write","text":"..."}
- {"type":"active_window"}                          welches Fenster ist vorne
- {"type":"look","question":"..."}                 kleiner Screenshot um den Cursor, nur wenn unbedingt nötig (noch {looks} erlaubt)
- {"type":"done","summary":"Ergebnis für den Nutzer"}
Regeln: Nach open_url/open_app kurz wait. Koordinaten nur nutzen, wenn du sie sicher kennst (z. B. Cursor-Position). Bevorzuge Tastatur-Shortcuts. Keine zerstörerischen Befehle. Wenn fertig oder blockiert: done."""

TEAM_PROMPT = ("Du bist der Team-Leiter. Fasse die Ergebnisse deiner Agenten zu EINER einzigen, widerspruchsfreien Antwort an den Nutzer zusammen "
               "(Deutsch, knapp, ohne Wiederholungen der Agenten-Namen). Widersprechen sich Agenten, sag kurz, welchem du eher traust und warum. "
               "Meldet ein Agent einen Fehler, erwähne ihn in einem Satz mit dem Lösungstipp. Quellen-URLs behalten.")


class Session:
    def __init__(self, ws: WebSocket):
        self.ws = ws
        self.pending: dict[str, asyncio.Future] = {}
        self.history: list[dict] = []
        self.tasks: set[asyncio.Task] = set()
        self.conf = userconf.load()
        self._pools()
        self.desk = asyncio.Lock()  # nur ein Agent steuert gleichzeitig Maus/Tastatur

    def _pools(self):
        self.pool = asyncio.Semaphore(self.conf["max_parallel"])          # Haupt-Sub-Agenten
        self.leaf = asyncio.Semaphore(max(4, self.conf["max_parallel"] * 2))  # Team-Mitglieder + Sub-Sub-Agenten (eigener Pool, kein Deadlock)

    def apply_conf(self, patch: dict):
        self.conf = userconf.update(patch)
        self._pools()

    def spawn(self, coro) -> asyncio.Task:
        t = asyncio.create_task(coro)
        self.tasks.add(t)
        t.add_done_callback(self.tasks.discard)
        return t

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
        except asyncio.TimeoutError:
            return {"ok": False, "output": "Der Laptop hat nicht geantwortet (Zeitüberschreitung). Evtl. wartet eine Bestätigung im HUD."}
        finally:
            self.pending.pop(rid, None)

    def stop_all(self):
        for t in list(self.tasks):
            t.cancel()

    def close(self):
        self.stop_all()
        for fut in self.pending.values():
            fut.cancel()

    async def status(self, aid, role, goal, status, note="", parent=None):
        await self.send({"type": "agent", "id": aid, "role": role, "goal": goal[:90], "status": status, "note": note, "parent": parent})

    async def error(self, what: str, e: Exception | str):
        """Fehler an den Nutzer: was passiert ist + Ursache/Lösung (steckt bei LLMError schon im Text)."""
        await self.send({"type": "error", "text": f"{what}\n{e if isinstance(e, str) else (e if isinstance(e, (LLMError, speech.SpeechError)) else f'{type(e).__name__}: {str(e)[:200]}')}"})

    # ---------- Kontext aus Bild/Anhängen ----------
    async def attachments_ctx(self, atts: list) -> list[str]:
        out, images = [], 0
        for a in atts[:6]:
            if not isinstance(a, dict):
                continue
            name = str(a.get("name") or "Anhang")[:80]
            kind = a.get("kind")
            if kind in ("text", "data") and a.get("text"):
                out.append(f"[Anhang {name}]\n{str(a['text'])[:12000]}")
            elif kind == "image" and a.get("image") and images < 3:
                images += 1
                try:
                    d = await describe_image(a["image"], f"Beschreibe dieses Bild ('{name}') sachlich und vollständig (Text im Bild wörtlich wiedergeben), max. 10 Sätze.", 600)
                    out.append(f"[Bild {name}: {d}]")
                except LLMError as e:
                    await self.error(f"Das Bild '{name}' konnte nicht ausgewertet werden.", e)
            elif kind == "file":
                out.append(f"[Datei {name}, {a.get('size', '?')} Bytes – Inhalt nicht lesbar/zu groß]")
        return out

    def main_system(self) -> str:
        tools = "\n".join(f'- {n}: {d}' for n, d in connectors.available())
        prof = userprofile.summary() if self.conf["use_profile"] else ""
        return (MAIN_PROMPT.replace("{style}", STYLE[self.conf["reply_length"]]).replace("{tools}", tools)
                .replace("{profile}", ("\n" + prof + "\nNutze dieses Wissen nur, wenn es zur Frage passt; erwähne den Scan nicht ungefragt.") if prof else ""))

    # ---------- Haupt-Agent ----------
    async def handle_command(self, msg: dict):
        text = (msg.get("text") or "").strip()
        atts = msg.get("attachments") or []
        if not text and not atts:
            return
        screen_ctx = ""
        scr = msg.get("screen")
        if scr and scr.get("image"):
            await self.send({"type": "status", "text": "Cursor-Blick wird ausgewertet …"})
            try:
                screen_ctx = await describe_screen(scr["image"], scr.get("cursor"), text)
            except LLMError as e:
                await self.error("Der Cursor-Blick konnte nicht ausgewertet werden – dein Befehl läuft ohne Bildschirm weiter.", e)

        blocks = await self.attachments_ctx(atts)
        content = text + (f"\n\n[Bildschirm-Kontext um den Cursor: {screen_ctx}]" if screen_ctx else "") + ("\n\n" + "\n\n".join(blocks) if blocks else "")
        self.history.append({"role": "user", "content": content})
        msgs = [{"role": "system", "content": self.main_system()}] + self.history[-12:]

        data: dict = {}
        try:
            for rnd in range(3):
                raw = await chat("MAIN_MODELS", msgs)
                data = parse_json(raw) or {"reply": raw, "tasks": []}
                fetch = [f for f in (data.get("fetch") or []) if isinstance(f, dict) and f.get("tool")][:4]
                if fetch and rnd < 2 and self.conf["auto_connectors"]:
                    await self.send({"type": "status", "text": "Rufe ab: " + ", ".join(str(f["tool"]) for f in fetch) + " …"})
                    results = await asyncio.gather(*[connectors.run(str(f["tool"]), f.get("args")) for f in fetch])
                    block = "\n\n".join(f"[{r['title']}]{'' if r['ok'] else ' (FEHLER)'}\n{r['text']}" for r in results)
                    msgs += [{"role": "assistant", "content": raw},
                             {"role": "user", "content": f"[Ergebnisse der Abrufe]\n{block}\n\nAntworte jetzt dem Nutzer. Ruf nur dann erneut ab, wenn wirklich etwas fehlt."}]
                    continue
                break
        except LLMError as e:
            await self.error("Jarvis konnte nicht antworten.", e)
            return

        reply = data.get("reply") or ("Erledigt." if data.get("tasks") else "Dazu habe ich gerade keine Antwort.")
        self.history.append({"role": "assistant", "content": reply})
        await self.send({"type": "reply", "text": reply})
        await self.launch(data.get("tasks") or [], screen_ctx, text)

    async def launch(self, tasks: list, screen_ctx: str, user_text: str):
        tasks = [t for t in tasks if isinstance(t, dict) and t.get("goal")][:5]
        if not tasks:
            return
        if len(tasks) > 1 and self.conf["team"]:
            self.spawn(self.run_team(tasks, screen_ctx, user_text))  # EINE gemeinsame Antwort
        else:
            for t in tasks:
                self.spawn(self.run_agent(t.get("role", "research"), str(t["goal"]), screen_ctx))

    # ---------- Team (mehrere Sub-Agenten, eine Antwort) ----------
    async def run_team(self, tasks: list, screen_ctx: str, user_text: str):
        lid = uuid.uuid4().hex[:8]
        goal = "Team: " + user_text
        await self.status(lid, "team", goal, "running", f"{len(tasks)} Agenten")
        try:
            results = await asyncio.gather(*[self.run_agent(t.get("role", "research"), str(t["goal"]), screen_ctx, parent=lid, quiet=True) for t in tasks])
            await self.status(lid, "team", goal, "running", "fasse zusammen")
            parts = "\n\n".join(f"### {t.get('role', 'research')}: {str(t['goal'])[:100]}\n{r}" for t, r in zip(tasks, results))
            text = await chat("AGENT_MODELS", [{"role": "system", "content": TEAM_PROMPT},
                                               {"role": "user", "content": f"Nutzerwunsch: {user_text}\n\n{parts}"}], max_tokens=1100)
            await self.status(lid, "team", goal, "done", "fertig")
            await self.send({"type": "result", "agent_id": lid, "role": "team", "text": text})
            self.history.append({"role": "assistant", "content": f"[Ergebnis Team] {text}"[:1500]})
        except asyncio.CancelledError:
            await self.status(lid, "team", goal, "error", "gestoppt")
            raise
        except Exception as e:  # noqa: BLE001
            await self.status(lid, "team", goal, "error", str(e)[:100])
            await self.send({"type": "result", "agent_id": lid, "role": "team", "text": f"Fehler im Team: {str(e)[:400]}"})

    # ---------- Sub-Agenten ----------
    async def run_agent(self, role: str, goal: str, screen_ctx: str, parent: str | None = None, quiet: bool = False) -> str:
        aid = uuid.uuid4().hex[:8]
        role = role if role in CONTROL_ROLES | {"research"} else "research"
        await self.status(aid, role, goal, "queued", "wartet", parent)
        try:
            async with (self.leaf if parent else self.pool):
                if role == "research":
                    text = await self.research(aid, goal)
                else:
                    await self.status(aid, role, goal, "queued", "wartet auf Laptop-Steuerung", parent)
                    async with self.desk:
                        text = await self.control(aid, role, goal, screen_ctx, parent)
            await self.status(aid, role, goal, "done", "fertig", parent)
            if not quiet:
                await self.send({"type": "result", "agent_id": aid, "role": role, "text": text})
                self.history.append({"role": "assistant", "content": f"[Ergebnis {role}] {text}"[:1500]})
            return text
        except asyncio.CancelledError:
            await self.status(aid, role, goal, "error", "gestoppt", parent)
            raise
        except Exception as e:  # noqa: BLE001
            msg = str(e) if isinstance(e, LLMError) else f"{type(e).__name__}: {str(e)[:250]}"
            await self.status(aid, role, goal, "error", msg.splitlines()[0][:100], parent)
            if not quiet:
                await self.send({"type": "result", "agent_id": aid, "role": role, "text": f"Fehler: {msg}"})
            return f"⚠ FEHLER ({role}): {msg}"

    # ---------- Recherche mit Sub-Sub-Agenten ----------
    async def gather_sources(self, facet: dict, goal: str) -> tuple[str, list[dict], list[str]]:
        queries = [str(q) for q in (facet.get("queries") or []) if q][:2] or [goal]
        results = await asyncio.gather(*[search.web_search(q) for q in queries])
        hits, seen, errors = [], set(), []
        for h_list, errs in results:
            errors += errs
            for h in h_list:
                if h["href"] not in seen:
                    seen.add(h["href"])
                    hits.append(h)
        hits = hits[:5]
        pages = list(await asyncio.gather(*[fetch_page(h["href"]) for h in hits[:3]]))
        pages += [""] * (len(hits) - len(pages))
        ctx = "\n\n".join(f"[{i + 1}] {h.get('title')} ({h['href']})\n{h.get('body', '')}\n{p}" for i, (h, p) in enumerate(zip(hits, pages)))
        return ctx, hits, list(dict.fromkeys(errors))

    @staticmethod
    def no_results(errors: list[str]) -> str:
        return ("Ich konnte im Web nichts finden, weil keine Suchmaschine geantwortet hat:\n" + "\n".join(f"• {e}" for e in errors[:5]) +
                "\nWas du tun kannst: Settings → 'Recherche testen' zeigt, welche Suchmaschine hakt. Am zuverlässigsten ist ein kostenloser "
                "Tavily-Key (tavily.com) als TAVILY_API_KEY in der Pi-.env.")

    async def research(self, aid: str, goal: str) -> str:
        st = lambda note: self.status(aid, "research", goal, "running", note)  # noqa: E731
        n = self.conf["facets"]
        await st("plane Suche")
        raw = await chat("AGENT_MODELS", [
            {"role": "system", "content": f'Teile die Rechercheaufgabe in 1 bis {n} unabhängige Teilfragen mit je 1-2 prägnanten Websuchen. '
                                          'Einfache Fragen = genau 1 Teilfrage. Nur JSON: {"facets":[{"title":"…","queries":["…"]}]}'},
            {"role": "user", "content": goal}], max_tokens=350)
        facets = [f for f in ((parse_json(raw) or {}).get("facets") or []) if isinstance(f, dict)][:n] or [{"title": goal, "queries": [goal]}]

        if len(facets) == 1:
            await st("suche und lese Quellen")
            ctx, hits, errors = await self.gather_sources(facets[0], goal)
            if not hits:
                return self.no_results(errors)
            await st("fasse zusammen")
            return await chat("AGENT_MODELS", [
                {"role": "system", "content": "Beantworte die Aufgabe auf Deutsch, präzise und knapp, nur auf Basis der Quellen. Nenne Quellen als [1], [2] und liste am Ende die URLs."},
                {"role": "user", "content": f"Aufgabe: {goal}\n\nQuellen:\n{ctx}"}], max_tokens=900)

        # Sub-Sub-Agenten: jede Teilfrage bearbeitet ein eigener Mini-Agent parallel
        await st(f"{len(facets)} Teil-Agenten recherchieren")
        notes = await asyncio.gather(*[self.sub_research(aid, goal, f) for f in facets])
        if all(x.startswith("⚠") for x in notes):
            return "\n\n".join(notes)
        await st("fasse zusammen")
        joined = "\n\n".join(f"## {f.get('title', '?')}\n{x}" for f, x in zip(facets, notes))
        return await chat("AGENT_MODELS", [
            {"role": "system", "content": "Beantworte die Aufgabe auf Deutsch, präzise und knapp, nur anhand der Teilnotizen. Widersprüche nennen. Am Ende die wichtigsten Quellen-URLs."},
            {"role": "user", "content": f"Aufgabe: {goal}\n\nTeilnotizen:\n{joined}"}], max_tokens=1000)

    async def sub_research(self, parent: str, goal: str, facet: dict) -> str:
        sid, title = uuid.uuid4().hex[:8], str(facet.get("title") or goal)
        await self.status(sid, "research", title, "queued", "wartet", parent)
        try:
            async with self.leaf:
                await self.status(sid, "research", title, "running", "suche", parent)
                ctx, hits, errors = await self.gather_sources(facet, goal)
                if not hits:
                    await self.status(sid, "research", title, "error", "nichts gefunden", parent)
                    return "⚠ " + self.no_results(errors).splitlines()[0]
                await self.status(sid, "research", title, "running", "notiere", parent)
                text = await chat("AGENT_MODELS", [
                    {"role": "system", "content": "Schreibe knappe Stichpunkt-Notizen (max. 150 Wörter, Deutsch) zur Teilfrage, nur aus den Quellen. Hänge die genutzten URLs an."},
                    {"role": "user", "content": f"Gesamtaufgabe: {goal}\nTeilfrage: {title}\n\nQuellen:\n{ctx}"}], max_tokens=500)
            await self.status(sid, "research", title, "done", "fertig", parent)
            return text
        except asyncio.CancelledError:
            await self.status(sid, "research", title, "error", "gestoppt", parent)
            raise
        except Exception as e:  # noqa: BLE001
            await self.status(sid, "research", title, "error", str(e).splitlines()[0][:100], parent)
            return f"⚠ {str(e).splitlines()[0][:150]}"

    # ---------- Laptop-Steuerung ----------
    async def control(self, aid: str, role: str, goal: str, screen_ctx: str, parent: str | None = None) -> str:
        looks_left = self.conf["extra_looks"]
        system = (ACTION_PROMPT.replace("{role}", role).replace("{goal}", goal)
                  .replace("{screen}", screen_ctx or "keiner").replace("{looks}", str(looks_left)))
        msgs = [{"role": "system", "content": system}, {"role": "user", "content": "Starte."}]

        for step in range(1, self.conf["max_steps"] + 1):
            await self.status(aid, role, goal, "running", f"Schritt {step}", parent)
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

            await self.status(aid, role, goal, "running", str(data.get("thought") or typ)[:80], parent)
            if typ == "look":
                if looks_left <= 0:
                    result = "Keine weiteren Blicke erlaubt."
                else:
                    looks_left -= 1
                    r = await self.do({"type": "look"})
                    if r.get("ok") and r.get("image"):
                        try:
                            result = await describe_screen(r["image"], r.get("cursor"), act.get("question", "Was ist hier?"))
                        except LLMError as e:
                            result = "FEHLER: Bild konnte nicht ausgewertet werden. " + str(e).splitlines()[0]
                    else:
                        result = "FEHLER: " + str(r.get("output") or "Screenshot fehlgeschlagen.")
            else:
                r = await self.do(act)
                result = ("OK: " if r.get("ok") else "FEHLER: ") + str(r.get("output", ""))[:1200]
            msgs.append({"role": "user", "content": "Ergebnis: " + result})
        return f"Abgebrochen: Schrittlimit ({self.conf['max_steps']}) erreicht. In den Settings kann es erhöht werden."

    # ---------- Weitere Funktionen für das HUD ----------
    async def run_connector(self, req: str, tool: str, args: dict):
        res = await connectors.run(tool, args)
        await self.send({"type": "connector_result", "req": req, **res})

    async def transcribe(self, msg: dict):
        try:
            text = await speech.transcribe(str(msg.get("audio") or ""), str(msg.get("mime") or ""), str(msg.get("lang") or self.conf["whisper_lang"]))
        except speech.SpeechError as e:
            await self.send({"type": "transcript", "ok": False, "text": str(e)})
            return
        except Exception as e:  # noqa: BLE001
            await self.send({"type": "transcript", "ok": False, "text": f"Unerwarteter Fehler bei der Spracherkennung ({type(e).__name__}). Bitte erneut versuchen."})
            return
        await self.send({"type": "transcript", "ok": bool(text), "text": text or "Ich habe nichts verstanden – sprich näher am Mikrofon und etwas lauter."})

    async def profile_scan(self, raw: dict):
        async def progress(t: str):
            await self.send({"type": "profile_progress", "text": t})
        try:
            p = await userprofile.build(raw, self.conf["profile_ai"], progress)
        except Exception as e:  # noqa: BLE001
            await self.send({"type": "profile_progress", "text": "", "error": True})
            await self.error("Der PC-Scan konnte nicht ausgewertet werden.", e)
            return
        await self.send({"type": "profile", "data": userprofile.public(p)})

    def settings_payload(self) -> dict:
        return {"type": "settings", "pi": self.conf, "connectors": connectors.status()}
