import re
import time
import urllib.request
from datetime import datetime
from html.parser import HTMLParser
from urllib.parse import urljoin

ANIMEAV1_HOME = "https://animeav1.com/"
_TODAY_CACHE: dict[str, object] = {"ts": 0.0, "items": []}


def _normalize_clock(raw_clock: str) -> str:
    hours, minutes = raw_clock.split(":", 1)
    return f"{int(hours):02d}:{minutes}"


class _TodayParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.items: list[dict[str, object]] = []
        self._seen: set[str] = set()
        self._in_link = False
        self._href = ""
        self._poster = ""
        self._buf: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr = dict(attrs)
        if tag == "a":
            raw_href = attr.get("href")
            if not raw_href:
                return
            href = urljoin(ANIMEAV1_HOME, raw_href.strip())
            if "/media/" in href or "/anime/" in href:
                self._in_link = True
                self._href = href
                self._poster = ""
                self._buf = []
        elif self._in_link and tag == "img":
            raw_src = attr.get("data-src") or attr.get("src")
            if isinstance(raw_src, str) and raw_src.strip() and not self._poster:
                self._poster = urljoin(ANIMEAV1_HOME, raw_src.strip())

    def handle_data(self, data: str) -> None:
        if self._in_link:
            self._buf.append(data)

    def handle_endtag(self, tag: str) -> None:
        if tag == "a" and self._in_link:
            text = " ".join(" ".join(self._buf).split())
            clock_match = re.search(r"\b([01]?\d|2[0-3]):[0-5]\d\b", text)
            if clock_match and self._href not in self._seen:
                clock = _normalize_clock(clock_match.group(0))
                title = re.sub(r"\b([01]?\d|2[0-3]):[0-5]\d\b", "", text).strip(" -|·")
                if title:
                    self._seen.add(self._href)
                    self.items.append({
                        "title": title,
                        "url": self._href,
                        "poster": self._poster,
                        "type": "Anime",
                        "is_today": True,
                        "time": clock,
                        "release_time": clock,
                        "date": datetime.now().strftime("%Y-%m-%d"),
                    })
            self._in_link = False
            self._href = ""
            self._poster = ""
            self._buf = []


def register_animeav1_today_route(fastapi_app) -> None:
    @fastapi_app.get("/api/animeav1/today")
    def animeav1_today(refresh: int = 0) -> dict[str, object]:
        now = time.time()
        cached_items = list(_TODAY_CACHE["items"])  # type: ignore[arg-type]
        cached_ts = float(_TODAY_CACHE["ts"])  # type: ignore[arg-type]

        if not refresh and cached_items and (now - cached_ts) < 300:
            return {"items": cached_items, "cached": True}

        req = urllib.request.Request(
            ANIMEAV1_HOME,
            headers={"User-Agent": "Mozilla/5.0", "Referer": ANIMEAV1_HOME},
        )
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                html = resp.read().decode("utf-8", errors="ignore")
            parser = _TodayParser()
            parser.feed(html)
            if parser.items:
                _TODAY_CACHE["ts"] = now
                _TODAY_CACHE["items"] = parser.items
            return {"items": parser.items, "cached": False}
        except Exception:
            return {"items": cached_items, "cached": True, "error": "upstream_unavailable"}