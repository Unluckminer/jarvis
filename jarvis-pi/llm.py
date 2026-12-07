"""Einheitliche LLM-Schnittstelle über LiteLLM mit Fallback-Kette und verständlichen Fehlern."""
import json
import os
import re

from dotenv import load_dotenv

load_dotenv()

import litellm  # noqa: E402

import modelprefs  # noqa: E402

litellm.drop_params = True
litellm.suppress_debug_info = True

# Eingebaute Reserve für den Cursor-Blick: wird NACH den .env-Modellen probiert, aber nur für Anbieter mit Key.
VISION_BUILTIN = [
    ("GROQ_API_KEY", "groq/meta-llama/llama-4-scout-17b-16e-instruct"),
    ("NVIDIA_NIM_API_KEY", "nvidia_nim/meta/llama-3.2-11b-vision-instruct"),
    ("NVIDIA_NIM_API_KEY", "nvidia_nim/meta/llama-3.2-90b-vision-instruct"),
    ("GEMINI_API_KEY", "gemini/gemini-2.5-flash"),
]
KEY_OF = {"groq": "GROQ_API_KEY", "nvidia_nim": "NVIDIA_NIM_API_KEY", "gemini": "GEMINI_API_KEY", "deepseek": "DEEPSEEK_API_KEY"}


def _has_key(model: str) -> bool:
    env = KEY_OF.get(model.split("/", 1)[0])
    return True if env is None else bool(os.getenv(env, "").strip())


def model_list(env_name: str) -> list[str]:
    base = [m.strip() for m in os.getenv(env_name, "").split(",") if m.strip()]
    if env_name == "VISION_MODELS":
        base += [m for key, m in VISION_BUILTIN if os.getenv(key, "").strip()]
    chosen = modelprefs.override(env_name)  # im HUD gewählt -> zuerst, Rest bleibt als Fallback
    seen, out = set(), []
    for m in ([chosen] if chosen else []) + base:
        if m not in seen:
            seen.add(m)
            out.append(m)
    return out


def explain(e: Exception, model: str) -> str:
    """Kurze, verständliche Ursache + was zu tun ist."""
    s = str(e)
    low = s.lower()
    prov = model.split("/", 1)[0]
    if any(x in low for x in ("401", "invalid api key", "incorrect api key", "authentication", "unauthorized")) or "api key" in low and "missing" in low:
        return f"API-Key für {prov} fehlt oder ist ungültig → in der Pi-.env prüfen ({KEY_OF.get(prov, 'KEY')})"
    if any(x in low for x in ("429", "rate limit", "rate_limit", "quota", "resource_exhausted", "too many requests")):
        return "Limit des kostenlosen Kontingents erreicht → kurz warten oder anderes Modell wählen"
    if any(x in low for x in ("404", "not found", "does not exist", "model_not_found", "decommissioned", "deprecated")):
        return "Modell existiert nicht (mehr) bei diesem Anbieter → im Tab Modelle ein anderes wählen"
    if any(x in low for x in ("image", "vision", "multimodal", "modalit")) and any(x in low for x in ("not support", "unsupported", "invalid", "cannot", "only")):
        return "Dieses Modell kann keine Bilder → im Tab Modelle ein Vision-Modell (★) wählen"
    if any(x in low for x in ("timeout", "timed out", "connection", "name resolution", "unreachable")):
        return "Verbindung zum Anbieter fehlgeschlagen oder zu langsam → Internet des Pi prüfen"
    if "413" in low or "too large" in low or "payload" in low:
        return "Anfrage zu groß (Bild/Text) → kleineres Bild oder kürzeren Text versuchen"
    return s.replace("\n", " ")[:140]


class LLMError(RuntimeError):
    """Alle Modelle fehlgeschlagen. Text ist bereits für den Nutzer formuliert."""


def _fail(env_name: str, failures: list[tuple[str, str]]) -> LLMError:
    lines = "\n".join(f"• {m}: {why}" for m, why in failures[:5])
    return LLMError(f"Kein Modell aus {env_name} hat geantwortet.\n{lines}")


async def chat(env_name: str, messages: list[dict], temperature: float = 0.3, max_tokens: int = 1200) -> str:
    """Probiert die Modelle der Reihe nach, bis eins antwortet."""
    models = model_list(env_name)
    if not models:
        raise LLMError(f"{env_name} ist leer. Trage in der Pi-.env mindestens ein Modell ein oder wähle eins im Tab Modelle.")
    failures: list[tuple[str, str]] = []
    for model in models:
        if not _has_key(model):
            failures.append((model, explain(Exception("api key missing"), model)))
            continue
        try:
            resp = await litellm.acompletion(model=model, messages=messages, temperature=temperature,
                                             max_tokens=max_tokens, timeout=45)
            return resp.choices[0].message.content or ""
        except Exception as e:  # noqa: BLE001
            failures.append((model, explain(e, model)))
            print(f"[llm] {model} fehlgeschlagen: {str(e)[:200]}")
    raise _fail(env_name, failures)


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


async def describe_image(image_b64: str, prompt: str, max_tokens: int = 350) -> str:
    """EIN Vision-Aufruf. NVIDIA-Modelle bekommen bei Bedarf das Bild im <img>-Format (ältere NIMs verlangen das)."""
    models = model_list("VISION_MODELS")
    if not models:
        raise LLMError("VISION_MODELS ist leer → im Tab Modelle ein Vision-Modell (★) wählen.")
    data_url = f"data:image/jpeg;base64,{image_b64}"
    openai_style = [{"role": "user", "content": [{"type": "text", "text": prompt}, {"type": "image_url", "image_url": {"url": data_url}}]}]
    inline_style = [{"role": "user", "content": f'{prompt} <img src="{data_url}" />'}]
    failures: list[tuple[str, str]] = []
    for model in models:
        if not _has_key(model):
            failures.append((model, explain(Exception("api key missing"), model)))
            continue
        last_why = "leere Antwort"
        for msgs in ([openai_style] + ([inline_style] if model.startswith("nvidia_nim/") else [])):
            try:
                resp = await litellm.acompletion(model=model, messages=msgs, temperature=0.1, max_tokens=max_tokens, timeout=40)
                text = resp.choices[0].message.content or ""
                if text.strip():
                    return text
            except Exception as e:  # noqa: BLE001
                print(f"[vision] {model} fehlgeschlagen: {str(e)[:200]}")
                last_why = explain(e, model)
        failures.append((model, last_why))
    raise _fail("VISION_MODELS", failures)


async def describe_screen(image_b64: str, cursor: dict | None, question: str) -> str:
    where = f" Der Cursor liegt bei x={cursor['x']}, y={cursor['y']}." if cursor else ""
    prompt = (
        "Das Bild ist ein kleiner Ausschnitt des Bildschirms rund um den Mauszeiger (Bildmitte ≈ Cursor)."
        f"{where} Beschreibe sachlich in max. 5 Sätzen, was dort zu sehen ist und worauf der Cursor zeigt "
        f"(Text, Buttons, Felder, Programm). Der Nutzer fragt/sagt: \"{question}\""
    )
    return await describe_image(image_b64, prompt, 350)
