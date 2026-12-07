"""Web-Werkzeuge: Seiten lesen (mit Schutz vor Zugriffen aufs lokale Netz)."""
import asyncio
import ipaddress
import socket
from urllib.parse import urlparse

import httpx
from bs4 import BeautifulSoup


def is_public_url(url: str) -> bool:
    """Nur http(s) und nur öffentliche Adressen – verhindert, dass eine Webseite den Agenten ins Heimnetz lockt."""
    try:
        u = urlparse(url)
        if u.scheme not in ("http", "https") or not u.hostname:
            return False
        for info in socket.getaddrinfo(u.hostname, None):
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                return False
        return True
    except (OSError, ValueError):
        return False


async def fetch_page(url: str, limit: int = 3500) -> str:
    try:
        if not await asyncio.to_thread(is_public_url, url):
            return ""
        async with httpx.AsyncClient(follow_redirects=True, timeout=12,
                                     headers={"User-Agent": "Mozilla/5.0"}) as client:
            r = await client.get(url)
        soup = BeautifulSoup(r.text, "html.parser")
        for tag in soup(["script", "style", "nav", "footer", "header", "aside", "form"]):
            tag.decompose()
        return " ".join(soup.get_text(" ").split())[:limit]
    except Exception:  # noqa: BLE001
        return ""
