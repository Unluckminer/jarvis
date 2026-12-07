"""Robuste Websuche mit Fallback-Kette. Probiert Suchmaschinen der Reihe nach und merkt sich, WARUM eine ausfiel.

Reihenfolge: Tavily (nur mit TAVILY_API_KEY) -> ddgs (mehrere Backends) -> DuckDuckGo-HTML -> Wikipedia
-> Gemini mit Google-Suche (nur mit GEMINI_API_KEY).
"""
import asyncio
import os
import time
from urllib.parse import parse_qs, unquote, urlparse

import httpx
from bs4 import BeautifulSoup

UA = {"User-Agent": "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 Chrome/124 Safari/537.36"}


def _ddgs_sync(query: str, n: int) -> list[dict]:
    try:
        from ddgs import DDGS
    except ImportError:  # älteres Paket
        from duckduckgo_search import DDGS
    last = None
    for extra in ({}, {"backend": "bing"}, {"backend": "brave"}, {"backend": "yahoo"}):
        try:
            with DDGS() as d:
                res = list(d.text(query, region="de-de", max_results=n, **extra))
            if res:
                return [{"title": r.get("title", ""), "href": r.get("href") or r.get("url", ""), "body": r.get("body", "")} for r in res]
        except Exception as e:  # noqa: BLE001
            last = e
    if last:
        raise last
    return []


async def _ddgs(query: str, n: int) -> list[dict]:
    return await asyncio.to_thread(_ddgs_sync, query, n)


async def _ddg_html(query: str, n: int) -> list[dict]:
    async with httpx.AsyncClient(timeout=15, headers=UA, follow_redirects=True) as c:
        r = await c.post("https://html.duckduckgo.com/html/", data={"q": query, "kl": "de-de"})
    r.raise_for_status()
    soup = BeautifulSoup(r.text, "html.parser")
    hits = []
    for a in soup.select("a.result__a")[:n]:
        href = a.get("href", "")
        if "uddg=" in href:
            href = unquote(parse_qs(urlparse(href).query).get("uddg", [href])[0])
        snip = a.find_parent(class_="result")
        body = snip.select_one(".result__snippet").get_text(" ", strip=True) if snip and snip.select_one(".result__snippet") else ""
        if href.startswith("http"):
            hits.append({"title": a.get_text(" ", strip=True), "href": href, "body": body})
    return hits


async def _wiki(query: str, n: int) -> list[dict]:
    hits: list[dict] = []
    async with httpx.AsyncClient(timeout=12, headers=UA) as c:
        for lang in ("de", "en"):
            r = await c.get(f"https://{lang}.wikipedia.org/w/api.php", params={
                "action": "query", "list": "search", "srsearch": query, "format": "json", "srlimit": min(n, 5)})
            r.raise_for_status()
            for it in r.json().get("query", {}).get("search", []):
                title = it.get("title", "")
                body = BeautifulSoup(it.get("snippet", ""), "html.parser").get_text(" ")
                hits.append({"title": f"{title} (Wikipedia)", "href": f"https://{lang}.wikipedia.org/wiki/{title.replace(' ', '_')}", "body": body})
            if hits:
                break
    return hits


async def _tavily(query: str, n: int) -> list[dict]:
    key = os.getenv("TAVILY_API_KEY", "").strip()
    if not key:
        raise RuntimeError("TAVILY_API_KEY nicht gesetzt")
    async with httpx.AsyncClient(timeout=20) as c:
        r = await c.post("https://api.tavily.com/search", json={"api_key": key, "query": query, "max_results": n})
    r.raise_for_status()
    return [{"title": x.get("title", ""), "href": x.get("url", ""), "body": x.get("content", "")} for x in r.json().get("results", [])]


async def _gemini(query: str, n: int) -> list[dict]:
    if not os.getenv("GEMINI_API_KEY", "").strip():
        raise RuntimeError("GEMINI_API_KEY nicht gesetzt")
    import litellm
    resp = await litellm.acompletion(
        model="gemini/gemini-2.5-flash", tools=[{"googleSearch": {}}], timeout=40, max_tokens=700,
        messages=[{"role": "user", "content": f"Suche im Web und fasse die wichtigsten Fakten kurz auf Deutsch zusammen: {query}"}])
    text = resp.choices[0].message.content or ""
    return [{"title": "Google-Suche (Gemini)", "href": "https://www.google.com/search?q=" + query.replace(" ", "+"), "body": text}] if text else []


def engines() -> list[tuple[str, object]]:
    out = []
    if os.getenv("TAVILY_API_KEY", "").strip():
        out.append(("Tavily", _tavily))
    out += [("DuckDuckGo (ddgs)", _ddgs), ("DuckDuckGo (HTML)", _ddg_html), ("Wikipedia", _wiki)]
    if os.getenv("GEMINI_API_KEY", "").strip():
        out.append(("Gemini+Google", _gemini))
    return out


def _why(e: Exception) -> str:
    s = str(e).replace("\n", " ")[:110]
    return f"{type(e).__name__}: {s}" if s else type(e).__name__


async def web_search(query: str, n: int = 6) -> tuple[list[dict], list[str]]:
    """Gibt (Treffer, Fehlerliste) zurück. Leere Trefferliste + Fehler = alle Suchmaschinen ausgefallen."""
    errors: list[str] = []
    for name, fn in engines():
        try:
            hits = await asyncio.wait_for(fn(query, n), 25)
        except Exception as e:  # noqa: BLE001
            errors.append(f"{name}: {_why(e)}")
            continue
        hits = [h for h in hits if h.get("href")]
        if hits:
            return hits, errors
        errors.append(f"{name}: keine Treffer")
    return [], errors


async def diagnose() -> str:
    """Testet jede Suchmaschine einzeln – für den Knopf 'Recherche testen' in den Settings."""
    lines = []
    for name, fn in engines():
        t0 = time.perf_counter()
        try:
            hits = await asyncio.wait_for(fn("Raspberry Pi 5", 3), 25)
            lines.append(f"{'✓' if hits else '✗'} {name}: {len(hits)} Treffer in {time.perf_counter() - t0:.1f} s")
        except Exception as e:  # noqa: BLE001
            lines.append(f"✗ {name}: {_why(e)}")
    ok = any(l.startswith("✓") for l in lines)
    tail = ("\nMindestens eine Suchmaschine funktioniert – Recherche ist möglich." if ok else
            "\nKeine Suchmaschine erreichbar. Prüfe, ob der Pi Internet hat (ping -c2 duckduckgo.com). "
            "Am zuverlässigsten: kostenlosen Tavily-Key holen (tavily.com) und als TAVILY_API_KEY in die .env eintragen.")
    return "Recherche-Test:\n" + "\n".join(lines) + tail
