from __future__ import annotations

from urllib.parse import urlparse

from .animeav1 import AnimeAV1Provider
from .base import AnimeProvider, AnimeResult, EpisodeItem
from .jkanime import JKAnimeProvider


class ProviderRegistry:
    def __init__(self, providers: list[AnimeProvider]) -> None:
        self._by_name: dict[str, AnimeProvider] = {p.name: p for p in providers}

    def get(self, name: str) -> AnimeProvider | None:
        return self._by_name.get(name.lower())

    def by_url(self, url: str) -> AnimeProvider | None:
        host = (urlparse(url).hostname or "").lower()
        for provider in self._by_name.values():
            domains = getattr(provider, "domains", ())
            if any(host == d or host.endswith(f".{d}") for d in domains):
                return provider
        return None

    def list_names(self) -> list[str]:
        return list(self._by_name.keys())


default_registry = ProviderRegistry([
    AnimeAV1Provider(),
    JKAnimeProvider(),
])

__all__ = [
    "AnimeProvider",
    "AnimeResult",
    "EpisodeItem",
    "ProviderRegistry",
    "AnimeAV1Provider",
    "JKAnimeProvider",
    "default_registry",
]