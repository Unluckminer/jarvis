"""Einheitliche LLM-Schnittstelle über LiteLLM mit Fallback-Kette."""
import json
import os
import re

from dotenv import load_dotenv

load_dotenv()

import litellm  # noqa: E402

import modelprefs  # noqa: E402

litellm.drop_params = True
litellm.suppress_debug_info = True


def model_list(env_name: str) -> list[str]:
    base = [m.strip() for m in os.getenv(env_name, "").split(",") if m.strip()]
    chosen = modelprefs.override(env_name)  # im HUD gewählt -> zuerst, .env-Kette bleibt als Fallback
    return [chosen] + [m for m in base if m != chosen] if chosen else base


async def chat(env_name: str, messages: list[dict], temperature: float = 0.3, max_tokens: int = 1200) -> str:
    """Probiert die Modelle aus <env_name> der Reihe nach, bis eins antwortet."""
    models = model_list(env_name)
    if not models:
        raise RuntimeError(f"{env_name} ist in der .env leer.")
    last_error = None
    for model in models:
        try:
            resp = await litellm.acompletion(
                model=model,
                messages=messages,
                temperature=temperature,
                max_tokens=max_tokens,
                timeout=45,
            )
            return resp.choices[0].message.content or ""
        except Exception as e:  # noqa: BLE001
            last_error = e
            print(f"[llm] {model} fehlgeschlagen: {str(e)[:200]}")
    raise RuntimeError(f"Alle Modelle aus {env_name} sind fehlgeschlagen: {str(last_error)[:200]}")


def parse_json(text: str):
    """Holt das erste JSON-Objekt aus einer Modellantwort (auch mit ```-Zäunen)."""
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.M).strip()
    try:
        return json.loads(text)
    except Exception:  # noqa: BLE001
        m = re.search(r"\{.*\}", text, re.S)
        if m:
            try:
                return json.loads(m.group(0))
            except Exception:  # noqa: BLE001
                return None
    return None


async def describe_screen(image_b64: str, cursor: dict | None, question: str) -> str:
    """EIN Vision-Aufruf für den kleinen Cursor-Screenshot."""
    where = f" Der Cursor liegt bei x={cursor['x']}, y={cursor['y']}." if cursor else ""
    prompt = (
        "Das Bild ist ein kleiner Ausschnitt des Bildschirms rund um den Mauszeiger (Bildmitte ≈ Cursor)."
        f"{where} Beschreibe sachlich in max. 5 Sätzen, was dort zu sehen ist und worauf der Cursor zeigt "
        f"(Text, Buttons, Felder, Programm). Der Nutzer fragt/sagt: \"{question}\""
    )
    messages = [{
        "role": "user",
        "content": [
            {"type": "text", "text": prompt},
            {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{image_b64}"}},
        ],
    }]
    return await chat("VISION_MODELS", messages, temperature=0.1, max_tokens=350)
