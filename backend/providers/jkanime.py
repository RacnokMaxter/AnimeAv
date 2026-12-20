from __future__ import annotations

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
    "Accept-Language": "es-419,es;q=0.9,en;q=0.8",
    "Referer": "https://jkanime.net/",
}

EXCLUDED_SLUGS = {
    "buscar",
    "letra",
    "genero",
    "generos",
    "tipo",
    "horario",
    "directorio",
    "ranking",
    "noticias",
    "season",
    "temporada",
}


class JKAnimeProvider:
    name: str = "jkanime"
    domains: tuple[str, ...] = ("jkanime.net",)
    base_url: str = "https://jkanime.net"

    async def search(self, query: str) -> list[AnimeResult]:
        clean_q = query.strip()
        if not clean_q:
            return []

        url = f"{self.base_url}/buscar/{quote_plus(clean_q)}/"
        async with httpx.AsyncClient(
            headers=HEADERS,
            timeout=httpx.Timeout(15.0, connect=8.0),
            follow_redirects=True,
        ) as client:
            resp = await client.get(url)
            resp.raise_for_status()

        html = resp.text
        matches = re.findall(r'href="(https?://jkanime\.net/([a-z0-9-]+)/)"', html, re.I)
        seen: set[str] = set()
        results: list[AnimeResult] = []

        for href, slug in matches:
            slug_l = slug.lower()
            if slug_l in EXCLUDED_SLUGS or href in seen:
                continue
            seen.add(href)

            poster_match = re.search(
                rf'href="{re.escape(href)}"[^>]*>.*?<img[^>]+src=["\']([^"\']+)["\']',
                html,
                re.S | re.I,
            )
            poster = poster_match.group(1) if poster_match else None
            title = unescape(slug.replace("-", " ")).strip().title()
            results.append(
                AnimeResult(
                    provider=self.name,
                    title=title,
                    url=href,
                    poster=poster,
                )
            )
            if len(results) >= 25:
                break

        return results

    async def episodes(self, anime_url: str) -> list[EpisodeItem]:
        async with httpx.AsyncClient(
            headers=HEADERS,
            timeout=httpx.Timeout(15.0, connect=8.0),
            follow_redirects=True,
        ) as client:
            resp = await client.get(anime_url)
            resp.raise_for_status()

        slug = anime_url.rstrip("/").split("/")[-1]
        nums = sorted(
            {
                int(n)
                for n in re.findall(
                    rf"https?://jkanime\.net/{re.escape(slug)}/(\d+)/",
                    resp.text,
                    re.I,
                )
            }
        )
        return [
            EpisodeItem(
                number=str(n),
                title=f"Episodio {n}",
                url=urljoin(anime_url.rstrip("/") + "/", f"{n}/"),
            )
            for n in nums
        ]

    async def extract_embeds(self, episode_url: str) -> list[str]:
        async with httpx.AsyncClient(
            headers={**HEADERS, "Referer": self.base_url + "/"},
            timeout=httpx.Timeout(15.0, connect=8.0),
            follow_redirects=True,
        ) as client:
            resp = await client.get(episode_url)
            resp.raise_for_status()

        html = resp.text
        embeds: list[str] = []

        for src in re.findall(r'<iframe[^>]+src=["\'](https?://[^"\']+)["\']', html, re.I):
            if src not in embeds:
                embeds.append(src)

        for data_src in re.findall(r'data-src=["\'](https?://[^"\']+)["\']', html, re.I):
            if data_src not in embeds:
                embeds.append(data_src)

        for encoded in re.findall(r'video\[(\d+)\]\s*=\s*["\']([^"\']+)["\']', html, re.I):
            candidate = encoded[1]
            if candidate.startswith("http") and candidate not in embeds:
                embeds.append(candidate)

        return embeds