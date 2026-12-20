from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol


@dataclass(slots=True)
class AnimeResult:
    provider: str
    title: str
    url: str
    poster: str | None = None


@dataclass(slots=True)
class EpisodeItem:
    number: str
    title: str
    url: str


@dataclass(slots=True)
class StreamCandidate:
    url: str
    kind: str = "auto"  # "hls" | "mp4" | "embed" | "auto"
    label: str = "Servidor"
    referer: str | None = None
    headers: dict[str, str] | None = None


class AnimeProvider(Protocol):
    name: str
    domains: tuple[str, ...]

    async def search(self, query: str) -> list[AnimeResult]: ...

    async def episodes(self, anime_url: str) -> list[EpisodeItem]: ...

    async def extract_embeds(self, episode_url: str) -> list[str]: ...