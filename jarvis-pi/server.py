"""JARVIS-Server für den Raspberry Pi. Start: python server.py"""
import asyncio
import json
import os
import secrets

from dotenv import load_dotenv

load_dotenv()

import uvicorn  # noqa: E402
from fastapi import FastAPI, WebSocket, WebSocketDisconnect  # noqa: E402

from agents import Session  # noqa: E402

app = FastAPI(title="JARVIS")
TOKEN = os.getenv("JARVIS_TOKEN", "")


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
    try:
        while True:
            msg = json.loads(await ws.receive_text())
            kind = msg.get("type")
            if kind == "command":
                # als eigener Task, damit die Schleife frei bleibt (nimmt weiter Befehle/Ergebnisse an)
                asyncio.create_task(session.handle_command(msg))
            elif kind == "action_result":
                session.resolve(msg)
            elif kind == "stop":
                session.stop_all()
                await session.send({"type": "status", "text": "Alle Sub-Agenten gestoppt."})
    except WebSocketDisconnect:
        pass
    finally:
        session.close()


if __name__ == "__main__":
    if not TOKEN:
        raise SystemExit("JARVIS_TOKEN fehlt in der .env")
    uvicorn.run(app, host=os.getenv("HOST", "0.0.0.0"), port=int(os.getenv("PORT", "8765")), log_level="info")
