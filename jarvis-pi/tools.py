"""Web-Werkzeuge für den Recherche-Sub-Agenten."""
import asyncio

import httpx
from bs4 import BeautifulSoup

try:
    from ddgs import DDGS
except ImportError:  # älteres Paket
    from duckduckgo_search import DDGS


def _search(query: str, n: int) -> list[dict]:
    with DDGS() as d:
        return list(d.text(query, max_results=n))


async def web_search(query: str, n: int = 5) -> list[dict]:
    return await asyncio.to_thread(_search, query, n)


async def fetch_page(url: str, limit: int = 3500) -> str:
    try:
        async with httpx.AsyncClient(follow_redirects=True, timeout=12,
                                     headers={"User-Agent": "Mozilla/5.0"}) as client:
            r = await client.get(url)
        soup = BeautifulSoup(r.text, "html.parser")
        for tag in soup(["script", "style", "nav", "footer", "header", "aside", "form"]):
            tag.decompose()
        return " ".join(soup.get_text(" ").split())[:limit]
    except Exception:  # noqa: BLE001
        return ""
