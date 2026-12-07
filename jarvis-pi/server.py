"""JARVIS-Server für den Raspberry Pi. Start: python server.py"""
import asyncio
import json
import os
import secrets

from dotenv import load_dotenv

load_dotenv()

import uvicorn  # noqa: E402
from fastapi import FastAPI, WebSocket, WebSocketDisconnect  # noqa: E402

import connectors  # noqa: E402
import modelprefs  # noqa: E402
import search  # noqa: E402
import sysinfo  # noqa: E402
import userprofile  # noqa: E402
from agents import Session  # noqa: E402

app = FastAPI(title="JARVIS")
TOKEN = os.getenv("JARVIS_TOKEN", "")


async def send_models(session: Session):
    cat = await modelprefs.catalog()
    await session.send({"type": "models", "prefs": modelprefs.get_prefs(), "catalog": cat["chat"], "vision": cat["vision"], "keys": cat["keys"],
                        "recommended": cat["recommended"],
                        "defaults": {"main": modelprefs.env_default("MAIN_MODELS"), "agent": modelprefs.env_default("AGENT_MODELS"),
                                     "vision": modelprefs.env_default("VISION_MODELS")}})


async def set_models(session: Session, msg: dict):
    try:
        modelprefs.set_pref(str(msg.get("role")), str(msg.get("provider")), str(msg.get("model") or ""))
    except (ValueError, OSError) as e:
        await session.error("Die Modellwahl konnte nicht gespeichert werden.", str(e))
    await send_models(session)


async def send_sysinfo(session: Session):
    await session.send({"type": "sysinfo", "data": await sysinfo.snapshot()})


async def set_connector(session: Session, msg: dict):
    try:
        connectors.set_cfg(str(msg.get("key")), msg.get("value"))
    except (ValueError, OSError) as e:
        await session.error("Die Verknüpfung konnte nicht gespeichert werden.", str(e))
    await session.send(session.settings_payload())


async def guarded(session: Session, what: str, coro):
    """Jede Aufgabe läuft für sich; ein Fehler darf nie die Verbindung beenden – und wird dem Nutzer erklärt."""
    try:
        await coro
    except asyncio.CancelledError:
        raise
    except Exception as e:  # noqa: BLE001
        print(f"[server] {what}: {e!r}")
        await session.error(f"{what} ist fehlgeschlagen.", e)


@app.get("/health")
async def health():
    return {"status": "online"}


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    supplied = ws.query_params.get("token", "")
    if not TOKEN or not secrets.compare_digest(supplied, TOKEN):
        await ws.close(code=4401)
        return
    await ws.accept()
    session = Session(ws)
    await session.send({"type": "hello", "text": "JARVIS online. Wie kann ich helfen?"})
    spawn = lambda what, coro: asyncio.create_task(guarded(session, what, coro))  # noqa: E731
    try:
        while True:
            try:
                msg = json.loads(await ws.receive_text())
            except ValueError:
                continue
            kind = msg.get("type")
            if kind == "command":
                # als eigener Task, damit die Schleife frei bleibt (nimmt weiter Befehle/Ergebnisse an)
                spawn("Der Befehl", session.handle_command(msg))
            elif kind == "action_result":
                session.resolve(msg)
            elif kind == "sysinfo":
                spawn("Der Systemscan", send_sysinfo(session))
            elif kind == "models_get":
                spawn("Die Modell-Liste", send_models(session))
            elif kind == "models_set":
                spawn("Die Modellwahl", set_models(session, msg))
            elif kind == "stop":
                session.stop_all()
                await session.send({"type": "status", "text": "Alle Sub-Agenten gestoppt."})
            elif kind == "settings_get":
                await session.send(session.settings_payload())
            elif kind == "settings_set":
                session.apply_conf(msg.get("patch") or {})
                await session.send(session.settings_payload())
            elif kind == "connector_set":
                spawn("Das Speichern der Verknüpfung", set_connector(session, msg))
            elif kind == "connector_run":
                spawn("Die Verknüpfung", session.run_connector(str(msg.get("req") or ""), str(msg.get("tool") or ""), msg.get("args") or {}))
            elif kind == "transcribe":
                spawn("Die Spracherkennung", session.transcribe(msg))
            elif kind == "profile_get":
                await session.send({"type": "profile", "data": userprofile.public(userprofile.load())})
            elif kind == "profile_scan" and isinstance(msg.get("raw"), dict):
                spawn("Die Auswertung des PC-Scans", session.profile_scan(msg["raw"]))
            elif kind == "profile_clear":
                userprofile.clear()
                await session.send({"type": "profile", "data": None})
            elif kind == "diag_search":
                spawn("Der Recherche-Test", _diag(session))
    except WebSocketDisconnect:
        pass
    finally:
        session.close()


async def _diag(session: Session):
    await session.send({"type": "status", "text": await search.diagnose()})


if __name__ == "__main__":
    if not TOKEN:
        raise SystemExit("JARVIS_TOKEN fehlt in der .env")
    uvicorn.run(app, host=os.getenv("HOST", "0.0.0.0"), port=int(os.getenv("PORT", "8765")), log_level="info",
                ws_max_size=24 * 1024 * 1024)
