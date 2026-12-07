"""Sprache -> Text über Groq Whisper (nutzt denselben GROQ_API_KEY wie die Modelle)."""
import base64
import os

import httpx

URL = "https://api.groq.com/openai/v1/audio/transcriptions"
MAX_BYTES = 8 * 1024 * 1024
EXT = {"webm": "webm", "ogg": "ogg", "mp4": "m4a", "mpeg": "mp3", "wav": "wav", "x-wav": "wav"}


class SpeechError(RuntimeError):
    """Text ist bereits für den Nutzer formuliert (was passiert ist + was zu tun ist)."""


async def transcribe(audio_b64: str, mime: str, lang: str = "de") -> str:
    key = os.getenv("GROQ_API_KEY", "").strip()
    if not key:
        raise SpeechError("Spracheingabe braucht einen Groq-Key. Trage GROQ_API_KEY in die Pi-.env ein (console.groq.com) – "
                          "er wird auch für die Modelle genutzt.")
    try:
        data = base64.b64decode(audio_b64, validate=False)
    except Exception as e:  # noqa: BLE001
        raise SpeechError("Die Aufnahme kam beschädigt am Pi an. Bitte noch einmal aufnehmen.") from e
    if len(data) < 1500:
        raise SpeechError("Die Aufnahme war zu kurz oder leer. Halte das Mikrofon etwas länger und sprich deutlich.")
    if len(data) > MAX_BYTES:
        raise SpeechError("Die Aufnahme ist zu groß (über 8 MB). Sprich in kürzeren Abschnitten (unter ca. 2 Minuten).")
    sub = (mime or "audio/webm").split("/")[-1].split(";")[0]
    name = f"audio.{EXT.get(sub, 'webm')}"
    form = {"model": os.getenv("WHISPER_MODEL", "whisper-large-v3-turbo"), "response_format": "json", "temperature": "0"}
    if lang and lang != "auto":
        form["language"] = lang
    try:
        async with httpx.AsyncClient(timeout=40) as c:
            r = await c.post(URL, headers={"Authorization": f"Bearer {key}"}, data=form, files={"file": (name, data, mime or "audio/webm")})
    except httpx.HTTPError as e:
        raise SpeechError("Groq war nicht erreichbar (Netzwerk). Prüfe das Internet am Pi und versuche es erneut.") from e
    if r.status_code == 401:
        raise SpeechError("Groq lehnt den Key ab (401). Prüfe GROQ_API_KEY in der Pi-.env.")
    if r.status_code == 429:
        raise SpeechError("Groq-Limit erreicht (429). Warte kurz und versuche es erneut.")
    if r.status_code == 404 or (r.status_code == 400 and "model" in r.text.lower()):
        raise SpeechError("Das Whisper-Modell gibt es bei Groq nicht (mehr). Setze WHISPER_MODEL in der Pi-.env auf ein aktuelles Modell.")
    if r.status_code >= 400:
        raise SpeechError(f"Groq meldet Fehler {r.status_code}: {r.text[:140]}")
    return (r.json().get("text") or "").strip()
