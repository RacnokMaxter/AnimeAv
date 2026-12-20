from __future__ import annotations

import json
import re
from html import unescape
from urllib.parse import quote_plus, urljoin

import httpx

from .base import AnimeResult, EpisodeItem

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "es-419,es;q=0.9,en;q=0.8",
    "Referer": "https://animeav1.com/",
}


class AnimeAV1Provider:
    name: str = "animeav1"
    domains: tuple[str, ...] = ("animeav1.com",)
    base_url: str = "https://animeav1.com"

    async def search(self, query: str) -> list[AnimeResult]:
        clean_q = query.strip()
        if not clean_q:
            return []

        url = f"{self.base_url}/catalogo?search={quote_plus(clean_q)}"
        async with httpx.AsyncClient(
            headers=HEADERS,
            timeout=httpx.Timeout(18.0, connect=10.0),
            follow_redirects=True,
        ) as client:
            resp = await client.get(url)
            resp.raise_for_status()

        html = resp.text
        results: list[AnimeResult] = []
        seen_urls: set[str] = set()

        # 1. Buscar objetos JSON embebidos con slug/title si existen en el payload SSR
        for match in re.finditer(
            r'"slug"\s*:\s*"([a-z0-9-]+)"[^}]{0,400}?"title"\s*:\s*"([^"]+)"',
            html,
            re.I,
        ):
            slug, title = match.group(1), unescape(match.group(2))
            full_url = f"{self.base_url}/media/{slug}"
            if full_url in seen_urls:
                continue
            seen_urls.add(full_url)
            results.append(AnimeResult(provider=self.name, title=title, url=full_url))

        # 2. Fallback a enlaces HTML directos
        if not results:
            for href, label in re.findall(
                r'href="((?:/media/|/anime/)[^"]+)"[^>]*>([^<]+)<',
                html,
                re.I,
            ):
                full_url = urljoin(self.base_url, href)
                clean_title = unescape(re.sub(r"\s+", " ", label)).strip()
                if not clean_title or full_url in seen_urls:
                    continue
                seen_urls.add(full_url)
                results.append(AnimeResult(provider=self.name, title=clean_title, url=full_url))

        return results[:25]

    async def episodes(self, anime_url: str) -> list[EpisodeItem]:
        async with httpx.AsyncClient(
            headers=HEADERS,
            timeout=httpx.Timeout(18.0, connect=10.0),
            follow_redirects=True,
        ) as client:
            resp = await client.get(anime_url)
            resp.raise_for_status()

        html = resp.text
        slug = anime_url.rstrip("/").split("/")[-1]
        found: dict[int, str] = {}

        for href in re.findall(rf'href="([^"]*{re.escape(slug)}[^"]*/(\d+))"', html, re.I):
            ep_path, ep_num_str = href
            ep_num = int(ep_num_str)
            found[ep_num] = urljoin(self.base_url, ep_path)

        if not found:
            for ep_num_str in re.findall(r'"episode"\s*:\s*(\d+)', html, re.I):
                ep_num = int(ep_num_str)
                found[ep_num] = f"{anime_url.rstrip('/')}/{ep_num}"

        return [
            EpisodeItem(number=str(n), title=f"Episodio {n}", url=found[n])
            for n in sorted(found)
        ]

    async def extract_embeds(self, episode_url: str) -> list[str]:
        async with httpx.AsyncClient(
            headers=HEADERS,
            timeout=httpx.Timeout(18.0, connect=10.0),
            follow_redirects=True,
        ) as client:
            resp = await client.get(episode_url)
            resp.raise_for_status()

        html = resp.text
        embeds: list[str] = []

        for src in re.findall(r'<iframe[^>]+src=["\'](https?://[^"\']+)["\']', html, re.I):
            if src not in embeds:
                embeds.append(src)

        for raw_json in re.findall(r'\{[^{}]{0,250}"url"\s*:\s*"(https?://[^"]+)"[^{}]{0,250}\}', html):
            try:
                data = json.loads(raw_json)
                candidate = data.get("url")
                if isinstance(candidate, str) and candidate not in embeds:
                    embeds.append(candidate)
            except Exception:
                continue

        return embeds