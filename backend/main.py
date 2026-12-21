from __future__ import annotations

import asyncio
import hashlib
import io
import json
import os
import re
import secrets
import shutil
import time
import zipfile
from collections.abc import AsyncGenerator, AsyncIterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import quote, urljoin, urlparse

import httpx
from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

try:
    from providers import default_registry
except Exception:
    try:
        from backend.providers import default_registry
    except Exception:
        default_registry = None

try:
    from resolver import resolve_episode_candidates, slug_to_query
except Exception:
    from backend.resolver import resolve_episode_candidates, slug_to_query

ROOT_DIR = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT_DIR / "web"
CACHE_DIR = ROOT_DIR / ".cache" / "animeav"
ANIMEAV1_BASE = "https://animeav1.com"
BUILD_ID = os.getenv("APP_BUILD_ID") or str(int(time.time()))
NO_STORE_PATHS = {"/", "/index.html", "/manifest.webmanifest", "/sw.js"}

EXCLUDED_PATHS = (
    "/catalogo",
    "/horario",
    "/listas",
    "/mis-listas",
    "/cuenta",
    "/perfil",
    "/login",
    "/registro",
    "/buscar",
    "/filtros",
    "/noticias",
)


def _read_app_version(fallback: str = "1.1.0") -> str:
    for candidate in (
        ROOT_DIR / "version.txt",
        ROOT_DIR / "_internal" / "version.txt",
        Path(__file__).resolve().parent / "version.txt",
    ):
        if candidate.is_file():
            val = candidate.read_text(encoding="utf-8-sig").strip().lstrip("vV")
            if val:
                return val
    return fallback


APP_VERSION = _read_app_version("1.1.0")


class CreateRoomRequest(BaseModel):
    name: str | None = None
    media_url: str | None = None
    media_title: str | None = None


class ExtractRequest(BaseModel):
    url: str
    provider: str | None = None


class ImportListsRequest(BaseModel):
    platform: str
    identifier: str
    session_cookie: str | None = None


class ApplyUpdateRequest(BaseModel):
    zip_url: str
    version: str | None = None


@dataclass
class RoomState:
    room_id: str
    view: str = "menu"
    media_url: str = ""
    media_title: str = ""
    media_kind: str = "auto"
    referer: str | None = None
    playing: bool = False
    position: float = 0.0
    clients: dict[str, WebSocket] = field(default_factory=dict)


ROOMS: dict[str, RoomState] = {}
SEARCH_CACHE: dict[tuple[str, str], tuple[float, list[dict[str, Any]]]] = {}
BRIDGE_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
RESOLVE_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
RESOLVE_LOCKS: dict[str, asyncio.Lock] = {}
CACHE_TTL_SECONDS = 3600.0

app = FastAPI(title="AnimeAv API", version=APP_VERSION)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def cache_control_middleware(request: Request, call_next):
    response: Response = await call_next(request)
    path = request.url.path

    if path in NO_STORE_PATHS:
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
        if request.query_params.get("reset_cache") == "1":
            response.headers["Clear-Site-Data"] = '"cache"'
    elif path.endswith((".js", ".css", ".svg", ".json", ".webmanifest")):
        response.headers["Cache-Control"] = "no-cache, must-revalidate, max-age=0"
        response.headers["X-App-Build"] = BUILD_ID

    return response


def _disk_cache_path(key: str) -> Path:
    digest = hashlib.sha256(key.encode("utf-8")).hexdigest()
    return CACHE_DIR / f"{digest}.json"


def _read_disk_cache(key: str, ttl: float = CACHE_TTL_SECONDS) -> Any | None:
    path = _disk_cache_path(key)
    if not path.exists():
        return None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        ts = float(payload.get("ts", 0))
        if (time.time() - ts) < ttl:
            return payload.get("data")
    except Exception:
        return None
    return None


def _write_disk_cache(key: str, data: Any) -> None:
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        path = _disk_cache_path(key)
        payload = {"ts": time.time(), "data": data}
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass


def _get_resolve_lock(key: str) -> asyncio.Lock:
    lock = RESOLVE_LOCKS.get(key)
    if lock is None:
        lock = asyncio.Lock()
        RESOLVE_LOCKS[key] = lock
    return lock


def _provider_names() -> list[str]:
    if default_registry is None:
        return []
    try:
        return default_registry.list_names()
    except Exception:
        return []


def _is_valid_http_url(url: str) -> bool:
    parsed = urlparse(url)
    return parsed.scheme in ("http", "https") and bool(parsed.netloc)


def _proxied_url(target_url: str, referer: str | None = None) -> str:
    q = f"/api/proxy?url={quote(target_url, safe='')}"
    if referer:
        q += f"&referer={quote(referer, safe='')}"
    return q


def _detect_media_kind(url: str) -> str:
    lower = url.lower().split("?")[0]
    if lower.endswith(".m3u8"):
        return "hls"
    if lower.endswith((".mp4", ".webm", ".mkv")):
        return "mp4"
    return "auto"


def _is_anime_item_path(href: str) -> bool:
    path = urlparse(href).path.lower().rstrip("/")
    if not path or path in EXCLUDED_PATHS:
        return False
    if any(path.startswith(ex + "/") or path.startswith(ex + "?") for ex in EXCLUDED_PATHS):
        return False
    return "/media/" in path or "/anime/" in path


def _clean_card_title(raw: str) -> str:
    title = re.sub(r"<[^>]+>", " ", raw)
    title = re.sub(r"\s+", " ", title).strip()
    return re.sub(r"^ver\s+", "", title, flags=re.I).strip()


def _extract_poster_from_block(block: str, base_url: str) -> str:
    attrs = ("data-src", "data-lazy-src", "data-original", "data-bg", "src", "data-srcset", "srcset")
    for attr in attrs:
        m = re.search(rf'\b{attr}=["\']([^"\']+)["\']', block, flags=re.I)
        if not m:
            continue
        raw = m.group(1).split(",")[0].strip().split(" ")[0].strip()
        if not raw or raw.startswith("data:"):
            continue
        if raw.startswith("//"):
            raw = "https:" + raw
        full = urljoin(base_url, raw)
        if _is_valid_http_url(full):
            return _proxied_url(full, referer=base_url)

    bg = re.search(r"background-image\s*:\s*url\(['\"]?([^'\")]+)['\"]?\)", block, flags=re.I)
    if bg:
        raw = bg.group(1).strip()
        if raw.startswith("//"):
            raw = "https:" + raw
        full = urljoin(base_url, raw)
        if _is_valid_http_url(full):
            return _proxied_url(full, referer=base_url)
    return ""


def _extract_animeav1_items(html: str, base_url: str) -> list[dict[str, str]]:
    items: list[dict[str, str]] = []
    seen_urls: set[str] = set()

    for match in re.finditer(r'<a\b[^>]*href=["\']([^"\']+)["\'][^>]*>(.*?)</a>', html, flags=re.S | re.I):
        href = urljoin(base_url, match.group(1).strip())
        if not _is_anime_item_path(href) or href in seen_urls:
            continue

        block = match.group(2)
        context_start = max(0, match.start() - 350)
        context_end = min(len(html), match.end() + 350)
        context_block = html[context_start:context_end]

        attr_title = re.search(r'(?:alt|title|aria-label)=["\']([^"\']{2,140})["\']', block, flags=re.I)
        title = _clean_card_title(attr_title.group(1) if attr_title else block)
        if not title or title.lower() in {"filtros", "catalogo de animes", "catálogo de animes", "inicio", "horario"}:
            continue

        seen_urls.add(href)
        poster = _extract_poster_from_block(block, base_url) or _extract_poster_from_block(context_block, base_url)
        items.append({"title": title, "url": href, "poster": poster})
        if len(items) >= 48:
            break

    return items


async def _find_animeav1_match(url: str) -> dict[str, str] | None:
    if default_registry is None:
        return None
    av1 = default_registry.get("animeav1")
    if av1 is None:
        return None
    query = slug_to_query(url)
    if not query:
        return None
    try:
        matches = await asyncio.wait_for(av1.search(query), timeout=6.0)
        if matches:
            top = matches[0]
            poster_raw = getattr(top, "poster", None)
            poster = (
                _proxied_url(poster_raw, referer=ANIMEAV1_BASE)
                if isinstance(poster_raw, str) and poster_raw.strip()
                else ""
            )
            return {
                "title": str(getattr(top, "title", query) or query),
                "url": str(getattr(top, "url", "") or ""),
                "poster": poster,
            }
    except Exception:
        return None
    return None


def _sort_candidates_desu_first(candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
    def key_fn(c: dict[str, Any]) -> tuple[int, int]:
        srv = str(c.get("server") or "").lower()
        url = str(c.get("url") or c.get("proxy_url") or "").lower()
        if "desu" in srv or "desu" in url:
            prio = 300
        elif "upnshare" in srv or "upn" in srv or "upnshare" in url:
            prio = 30
        else:
            prio = int(c.get("score", 100))
        is_stream = 1 if c.get("mode") == "stream" else 0
        return (prio, is_stream)

    return sorted(candidates, key=key_fn, reverse=True)


def _ordered_candidates(result: dict[str, Any]) -> list[dict[str, Any]]:
    """Usa la `chain` del resolver (Desu -> UPNshare -> VOE -> HLS -> resto, streams antes que embeds,
    sin streams/embeds muertos). Si la chain viene vacía, cae a `candidates` descartando los muertos."""
    chain = list(result.get("chain") or [])
    if chain:
        return chain
    alive = [c for c in (result.get("candidates") or []) if c.get("alive") is not False]
    return _sort_candidates_desu_first(alive)


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {
        "ok": True,
        "app": "AnimeAv",
        "version": APP_VERSION,
        "providers": _provider_names(),
        "rooms": len(ROOMS),
    }


@app.get("/api/version")
async def api_version() -> JSONResponse:
    return JSONResponse(content={"ok": True, "version": APP_VERSION, "build_id": BUILD_ID})


@app.get("/api/bridge/animeav1")
async def bridge_animeav1(
    page: int = Query(default=1, ge=1),
    search: str = Query(default=""),
    refresh: bool = Query(default=False),
) -> JSONResponse:
    target = (
        f"{ANIMEAV1_BASE}/catalogo?search={quote(search.strip())}&page={page}"
        if search.strip()
        else f"{ANIMEAV1_BASE}/catalogo?page={page}"
    )
    cache_key = f"bridge:{target}"
    now = asyncio.get_running_loop().time()

    if not refresh:
        cached = BRIDGE_CACHE.get(target)
        if cached and (now - cached[0]) < CACHE_TTL_SECONDS:
            return JSONResponse(content=cached[1])
        disk_hit = _read_disk_cache(cache_key)
        if disk_hit:
            BRIDGE_CACHE[target] = (now, disk_hit)
            return JSONResponse(content=disk_hit)

    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
        ),
        "Referer": ANIMEAV1_BASE,
    }
    last_error = "Sin respuesta de AnimeAV1"
    items: list[dict[str, str]] = []

    try:
        async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
            resp = await client.get(target, headers=headers)
        if resp.status_code < 400:
            items = _extract_animeav1_items(resp.text, str(resp.url))
            if not items:
                last_error = "AnimeAV1 devolvió HTML sin fichas de anime"
        else:
            last_error = f"AnimeAV1 respondió HTTP {resp.status_code}"
    except Exception as exc:
        last_error = f"Error de conexión con AnimeAV1: {exc}"

    missing_posters = sum(1 for it in items if not it.get("poster"))
    if (not items or missing_posters > len(items) // 2) and default_registry is not None:
        for prov_name in ("animeav1", "jkanime"):
            prov = default_registry.get(prov_name)
            if prov is None:
                continue
            try:
                raw_items = await asyncio.wait_for(prov.search(search.strip() or "a"), timeout=6.0)
                if not items:
                    items = [
                        {
                            "title": it.title,
                            "url": it.url,
                            "poster": _proxied_url(it.poster, referer=ANIMEAV1_BASE) if it.poster else "",
                        }
                        for it in raw_items[:48]
                    ]
                else:
                    by_title = {
                        re.sub(r"\W+", "", (it.title or "").lower()): it.poster
                        for it in raw_items
                        if getattr(it, "poster", "")
                    }
                    for entry in items:
                        if not entry.get("poster"):
                            key = re.sub(r"\W+", "", entry["title"].lower())
                            p = by_title.get(key, "")
                            if p:
                                entry["poster"] = _proxied_url(p, referer=ANIMEAV1_BASE)
                if items:
                    break
            except Exception as exc:
                last_error = f"{last_error} | {prov_name}: {exc}"

    if items:
        payload = {"ok": True, "source": "animeav1", "url": target, "items": items}
        BRIDGE_CACHE[target] = (now, payload)
        _write_disk_cache(cache_key, payload)
        return JSONResponse(content=payload)

    return JSONResponse(status_code=502, content={"ok": False, "items": [], "detail": last_error})


@app.get("/api/anime/providers")
async def list_providers() -> dict[str, Any]:
    return {"providers": _provider_names()}


@app.get("/api/anime/search")
async def search_anime(q: str = Query(..., min_length=1), provider: str | None = Query(default="animeav1")) -> JSONResponse:
    if default_registry is None:
        return JSONResponse(status_code=503, content={"detail": "Registro no disponible", "results": []})
    prov = default_registry.get((provider or "animeav1").lower())
    if prov is None:
        raise HTTPException(status_code=404, detail="Proveedor no encontrado.")
    now = asyncio.get_running_loop().time()
    key = (prov.name, q.strip().lower())
    disk_key = f"search:{prov.name}:{q.strip().lower()}"
    cached = SEARCH_CACHE.get(key)
    if cached and (now - cached[0]) < CACHE_TTL_SECONDS:
        return JSONResponse(content=cached[1])
    disk_hit = _read_disk_cache(disk_key)
    if disk_hit is not None:
        SEARCH_CACHE[key] = (now, disk_hit)
        return JSONResponse(content=disk_hit)
    try:
        items = await prov.search(q)
        serialized = [{"provider": i.provider, "title": i.title, "url": i.url, "poster": i.poster} for i in items]
        if not serialized and prov.name != "animeav1":
            av1 = default_registry.get("animeav1")
            if av1 is not None:
                av1_items = await av1.search(q)
                serialized = [
                    {"provider": "animeav1", "title": i.title, "url": i.url, "poster": i.poster}
                    for i in av1_items
                ]
        SEARCH_CACHE[key] = (now, serialized)
        _write_disk_cache(disk_key, serialized)
        return JSONResponse(content=serialized)
    except Exception as exc:
        return JSONResponse(status_code=502, content={"detail": str(exc), "results": []})


@app.get("/api/anime/episodes")
async def get_episodes(
    url: str = Query(...),
    provider: str | None = Query(default="animeav1"),
    page: int = Query(default=1, ge=1),
    all_pages: int = Query(default=0, alias="all"),
) -> Any:
    if not _is_valid_http_url(url) or default_registry is None:
        return []
    prov = default_registry.get(provider) if provider else default_registry.by_url(url)
    if prov is None:
        return []
    disk_key = f"episodes_v2:{prov.name}:{url}"
    disk_hit = _read_disk_cache(disk_key)
    if disk_hit is not None:
        serialized = disk_hit
    else:
        serialized = []
        try:
            items = await prov.episodes(url)
            serialized = [{"number": ep.number, "title": ep.title, "url": ep.url} for ep in items]
        except Exception:
            serialized = []

        if len(serialized) <= 1 and (prov.name == "jkanime" or "jkanime" in url.lower()):
            av1_match = await _find_animeav1_match(url)
            av1_prov = default_registry.get("animeav1")
            if av1_match and av1_match.get("url") and av1_prov is not None:
                try:
                    av1_eps = await av1_prov.episodes(av1_match["url"])
                    av1_serialized = [
                        {"number": ep.number, "title": ep.title, "url": ep.url, "source": "animeav1"}
                        for ep in av1_eps
                    ]
                    if len(av1_serialized) > len(serialized):
                        serialized = av1_serialized
                except Exception:
                    pass

        if serialized:
            _write_disk_cache(disk_key, serialized)

    if all_pages or page <= 1:
        return serialized
    page_size = 50
    start = (page - 1) * page_size
    chunk = serialized[start : start + page_size]
    return {
        "episodes": chunk,
        "page": page,
        "has_more": (start + page_size) < len(serialized),
        "total": len(serialized),
    }


@app.post("/api/resolve-best")
async def resolve_best(payload: ExtractRequest) -> dict[str, Any]:
    target = payload.url.strip()
    if not _is_valid_http_url(target):
        raise HTTPException(status_code=400, detail="URL inválida.")

    cache_key = f"{(payload.provider or 'auto')}:{target}"
    disk_key = f"resolve_v3:{cache_key}"
    lock = _get_resolve_lock(cache_key)

    async with lock:
        now = asyncio.get_running_loop().time()
        cached = RESOLVE_CACHE.get(cache_key)
        if cached and (now - cached[0]) < CACHE_TTL_SECONDS:
            return cached[1]
        disk_hit = _read_disk_cache(disk_key)
        if disk_hit is not None:
            RESOLVE_CACHE[cache_key] = (now, disk_hit)
            return disk_hit

        result = await resolve_episode_candidates(
            target_url=target,
            registry=default_registry,
            explicit_provider=payload.provider,
        )
        candidates = _ordered_candidates(result)

        if not candidates and ("jkanime" in target.lower() or (payload.provider or "").lower() == "jkanime"):
            av1_match = await _find_animeav1_match(target)
            if av1_match and av1_match.get("url"):
                alt_result = await resolve_episode_candidates(
                    target_url=av1_match["url"],
                    registry=default_registry,
                    explicit_provider="animeav1",
                )
                candidates = _ordered_candidates(alt_result)
                result["fallback_provider"] = "animeav1"
                result["fallback_url"] = av1_match["url"]

        result["candidates"] = candidates
        result["best"] = candidates[0] if candidates else None
        result["ok"] = bool(candidates)

        if result["ok"]:
            RESOLVE_CACHE[cache_key] = (asyncio.get_running_loop().time(), result)
            _write_disk_cache(disk_key, result)
        return result


@app.post("/api/extract")
async def extract_stream(payload: ExtractRequest) -> dict[str, Any]:
    resolved = await resolve_best(payload)
    candidates = list(resolved.get("candidates") or [])
    best = candidates[0] if candidates else {}
    embeds = [c["url"] for c in candidates if c.get("mode") == "embed" and c.get("url")]
    servers = [
        {
            "server": c.get("server") or "Servidor",
            "mode": c.get("mode") or "embed",
            "url": c.get("url"),
            "proxy_url": c.get("proxy_url"),
            "kind": c.get("kind", "embed"),
        }
        for c in candidates
    ]
    return {
        "source_url": payload.url.strip(),
        "stream_url": best.get("proxy_url"),
        "proxy_url": best.get("proxy_url") if best.get("mode") == "stream" else None,
        "kind": best.get("kind", "embed"),
        "server": best.get("server", "Servidor"),
        "embeds": embeds,
        "servers": servers,
        "debug": resolved.get("debug"),
    }


@app.get("/api/proxy")
async def proxy_media(request: Request, url: str = Query(...), referer: str | None = Query(default=None)) -> Response:
    if not _is_valid_http_url(url):
        raise HTTPException(status_code=400, detail="URL inválida para proxy.")
    base_headers: dict[str, str] = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
        ),
        "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    }
    if range_header := request.headers.get("range"):
        base_headers["Range"] = range_header

    client = httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=6.0), follow_redirects=True)
    upstream_resp = None
    try:
        headers_with_ref = dict(base_headers)
        if referer and _is_valid_http_url(referer):
            headers_with_ref["Referer"] = referer
        upstream_resp = await client.send(client.build_request("GET", url, headers=headers_with_ref), stream=True)
        if upstream_resp.status_code in (401, 403, 404, 502) and referer:
            await upstream_resp.aclose()
            upstream_resp = await client.send(client.build_request("GET", url, headers=base_headers), stream=True)
    except Exception as exc:
        await client.aclose()
        raise HTTPException(status_code=502, detail=f"Error en upstream: {exc}") from exc

    content_type = upstream_resp.headers.get("content-type", "application/octet-stream")
    lower_url = url.lower().split("?")[0]
    if lower_url.endswith(".m3u8") or "mpegurl" in content_type.lower():
        body = (await upstream_resp.aread()).decode("utf-8", errors="replace")
        await upstream_resp.aclose()
        await client.aclose()
        rewritten = [
            line if (not line.strip() or line.strip().startswith("#"))
            else _proxied_url(urljoin(url, line.strip()), referer=referer or url)
            for line in body.splitlines()
        ]
        return Response(content="\n".join(rewritten).encode("utf-8"), status_code=upstream_resp.status_code, media_type="application/vnd.apple.mpegurl")

    response_headers = {k: upstream_resp.headers[k] for k in ("content-length", "content-range", "accept-ranges", "cache-control") if k in upstream_resp.headers}
    response_headers.setdefault("cache-control", "public, max-age=86400")

    async def _stream_chunks() -> AsyncGenerator[bytes, None]:
        try:
            async for chunk in upstream_resp.aiter_bytes(chunk_size=65536):
                yield chunk
        finally:
            await upstream_resp.aclose()
            await client.aclose()

    stream: AsyncIterator[bytes] = _stream_chunks()
    return StreamingResponse(stream, status_code=upstream_resp.status_code, media_type=content_type, headers=response_headers)


@app.post("/api/rooms")
async def create_room(payload: CreateRoomRequest) -> dict[str, Any]:
    room_id = secrets.token_hex(3).upper()
    room = RoomState(
        room_id=room_id,
        view="watch" if payload.media_url else "menu",
        media_url=payload.media_url or "",
        media_title=payload.media_title or "",
        media_kind=_detect_media_kind(payload.media_url or ""),
    )
    ROOMS[room_id] = room
    return {
        "room_id": room.room_id,
        "view": room.view,
        "media_url": room.media_url,
        "media_title": room.media_title,
        "playing": room.playing,
        "position": room.position,
    }


@app.get("/api/rooms/{room_id}")
async def get_room(room_id: str) -> dict[str, Any]:
    room = ROOMS.get(room_id.upper())
    if room is None:
        raise HTTPException(status_code=404, detail="Sala no encontrada.")
    return {
        "room_id": room.room_id,
        "view": room.view,
        "media_url": room.media_url,
        "media_title": room.media_title,
        "media_kind": room.media_kind,
        "playing": room.playing,
        "position": room.position,
        "viewers": len(room.clients),
    }


async def _broadcast(room: RoomState, message: dict[str, Any], exclude_id: str | None = None) -> None:
    raw = json.dumps(message)
    stale: list[str] = []
    for cid, ws in room.clients.items():
        if cid == exclude_id:
            continue
        try:
            await ws.send_text(raw)
        except Exception:
            stale.append(cid)
    for cid in stale:
        room.clients.pop(cid, None)


@app.websocket("/ws/{room_id}")
async def room_ws(websocket: WebSocket, room_id: str, name: str = "Invitado") -> None:
    code = room_id.upper()
    room = ROOMS.setdefault(code, RoomState(room_id=code))
    await websocket.accept()
    client_id = secrets.token_hex(4)
    room.clients[client_id] = websocket
    await websocket.send_text(
        json.dumps(
            {
                "type": "sync_state",
                "room_id": code,
                "view": room.view,
                "media_url": room.media_url,
                "media_title": room.media_title,
                "media_kind": room.media_kind,
                "referer": room.referer,
                "playing": room.playing,
                "position": room.position,
                "viewers": len(room.clients),
            }
        )
    )
    await _broadcast(room, {"type": "presence", "name": name, "viewers": len(room.clients)}, exclude_id=client_id)
    try:
        while True:
            msg = json.loads(await websocket.receive_text())
            t = msg.get("type")
            if t == "request_sync":
                await websocket.send_text(
                    json.dumps(
                        {
                            "type": "sync_state",
                            "room_id": code,
                            "view": room.view,
                            "media_url": room.media_url,
                            "media_title": room.media_title,
                            "media_kind": room.media_kind,
                            "referer": room.referer,
                            "playing": room.playing,
                            "position": room.position,
                            "viewers": len(room.clients),
                        }
                    )
                )
            elif t == "host_pulse":
                room.view = str(msg.get("view", room.view))
                if msg.get("media_url"):
                    room.media_url = str(msg.get("media_url", ""))
                    room.media_title = str(msg.get("media_title", room.media_title))
                    room.media_kind = str(msg.get("media_kind", _detect_media_kind(room.media_url)))
                    room.referer = msg.get("referer") or room.media_url
                room.playing = bool(msg.get("playing", room.playing))
                room.position = float(msg.get("position", room.position))
                await _broadcast(
                    room,
                    {
                        "type": "host_pulse",
                        "view": room.view,
                        "media_url": room.media_url,
                        "media_title": room.media_title,
                        "referer": room.referer,
                        "playing": room.playing,
                        "position": room.position,
                    },
                    exclude_id=client_id,
                )
            elif t == "play":
                room.playing = True
                room.position = float(msg.get("position", room.position))
                await _broadcast(room, {"type": "play", "position": room.position}, exclude_id=client_id)
            elif t == "pause":
                room.playing = False
                room.position = float(msg.get("position", room.position))
                await _broadcast(room, {"type": "pause", "position": room.position}, exclude_id=client_id)
            elif t == "seek":
                room.position = float(msg.get("position", room.position))
                await _broadcast(room, {"type": "seek", "position": room.position}, exclude_id=client_id)
            elif t == "change_media":
                room.view = "watch"
                room.media_url = str(msg.get("media_url", ""))
                room.media_title = str(msg.get("media_title", ""))
                room.media_kind = str(msg.get("media_kind", _detect_media_kind(room.media_url)))
                room.referer = msg.get("referer") or room.media_url
                room.playing = True
                room.position = 0.0
                await _broadcast(
                    room,
                    {
                        "type": "change_media",
                        "view": room.view,
                        "media_url": room.media_url,
                        "media_title": room.media_title,
                        "media_kind": room.media_kind,
                        "referer": room.referer,
                        "playing": True,
                        "position": 0.0,
                    },
                    exclude_id=client_id,
                )
            elif t == "chat":
                text = str(msg.get("text", "")).strip()
                if text:
                    await _broadcast(room, {"type": "chat", "name": name, "text": text})
    except WebSocketDisconnect:
        pass
    finally:
        room.clients.pop(client_id, None)
        await _broadcast(room, {"type": "presence", "name": name, "viewers": len(room.clients)})


@app.post("/api/import-lists")
async def import_platform_lists(payload: ImportListsRequest) -> JSONResponse:
    platform = (payload.platform or "").strip().lower()
    if platform not in {"animeav1", "jkanime"}:
        raise HTTPException(status_code=400, detail="Plataforma no soportada.")

    identifier = (payload.identifier or "").strip()
    if not identifier:
        raise HTTPException(status_code=400, detail="Indica usuario o URL de perfil.")

    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
        ),
    }
    if payload.session_cookie:
        headers["Cookie"] = payload.session_cookie.strip()

    candidate_urls = (
        [
            identifier if identifier.startswith("http") else f"https://animeav1.com/u/{quote(identifier)}/listas",
            f"https://animeav1.com/perfil/{quote(identifier)}",
        ]
        if platform == "animeav1"
        else [
            identifier if identifier.startswith("http") else f"https://jkanime.net/perfil/{quote(identifier)}/",
        ]
    )

    imported: list[dict[str, str]] = []
    status_map = {
        "viendo": "watching",
        "watching": "watching",
        "visto": "completed",
        "completed": "completed",
        "por ver": "planning",
        "pendiente": "planning",
        "planning": "planning",
        "descartado": "dropped",
        "dropped": "dropped",
    }

    async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
        for url in candidate_urls:
            try:
                resp = await client.get(url, headers=headers)
                if resp.status_code >= 400:
                    continue
                html = resp.text
                for m in re.finditer(r'<a\b[^>]*href=["\']([^"\']+)["\'][^>]*>(.*?)</a>', html, flags=re.S | re.I):
                    href = urljoin(str(resp.url), m.group(1).strip())
                    if not _is_anime_item_path(href):
                        continue
                    title = _clean_card_title(m.group(2))
                    if not title:
                        continue
                    poster = _extract_poster_from_block(m.group(2), str(resp.url))
                    ctx = html[max(0, m.start() - 180):min(len(html), m.end() + 180)].lower()
                    matched_status = "planning"
                    for label, key in status_map.items():
                        if label in ctx:
                            matched_status = key
                            break
                    imported.append({
                        "title": title,
                        "url": href,
                        "poster": poster,
                        "status": matched_status,
                        "source": platform,
                    })
                if imported:
                    break
            except Exception:
                continue

    dedup: dict[str, dict[str, str]] = {}
    for entry in imported:
        dedup[entry["url"]] = entry

    items = list(dedup.values())[:120]
    if not items:
        return JSONResponse(
            status_code=404,
            content={
                "ok": False,
                "items": [],
                "detail": f"No se pudieron extraer listas públicas de {platform} (verifica el perfil o cookie de sesión).",
            },
        )
    return JSONResponse(content={"ok": True, "platform": platform, "items": items})


@app.post("/api/update/apply")
async def apply_update_from_github(payload: ApplyUpdateRequest) -> JSONResponse:
    zip_url = (payload.zip_url or "").strip()
    parsed = urlparse(zip_url)
    if (
        parsed.scheme != "https"
        or (parsed.netloc not in {"github.com", "api.github.com", "codeload.github.com"} and not parsed.netloc.endswith(".githubusercontent.com"))
    ):
        raise HTTPException(status_code=400, detail="URL de actualización no permitida.")

    try:
        async with httpx.AsyncClient(timeout=30.0, follow_redirects=True) as client:
            resp = await client.get(zip_url, headers={"User-Agent": "AnimeAv-Updater"})
            resp.raise_for_status()
            raw_zip = resp.content
    except Exception as exc:
        return JSONResponse(status_code=502, content={"ok": False, "detail": f"Error descargando ZIP: {exc}"})

    stage_dir = ROOT_DIR / ".cache" / "update_stage"
    shutil.rmtree(stage_dir, ignore_errors=True)
    stage_dir.mkdir(parents=True, exist_ok=True)

    try:
        with zipfile.ZipFile(io.BytesIO(raw_zip)) as zf:
            zf.extractall(stage_dir)
        entries = list(stage_dir.iterdir())
        source_root = entries[0] if len(entries) == 1 and entries[0].is_dir() else stage_dir

        for folder in ("web", "backend"):
            src = source_root / folder
            dst = ROOT_DIR / folder
            if src.exists():
                shutil.copytree(src, dst, dirs_exist_ok=True)
        for fname in ("iniciar.py", "requirements.txt", "version.txt"):
            src_file = source_root / fname
            if src_file.exists():
                shutil.copy2(src_file, ROOT_DIR / fname)
    except Exception as exc:
        return JSONResponse(status_code=500, content={"ok": False, "detail": f"Error extrayendo ZIP: {exc}"})
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)

    return JSONResponse(content={"ok": True, "version": payload.version or APP_VERSION})


@app.get("/", response_class=HTMLResponse)
@app.get("/index.html", response_class=HTMLResponse)
async def serve_index() -> HTMLResponse:
    html_file = WEB_DIR / "index.html"
    if not html_file.exists():
        raise HTTPException(status_code=404, detail="web/index.html no encontrado.")

    html = html_file.read_text(encoding="utf-8")
    html = html.replace('href="/style.css"', f'href="/style.css?v={BUILD_ID}"')
    html = html.replace('href="/manifest.webmanifest"', f'href="/manifest.webmanifest?v={BUILD_ID}"')
    html = html.replace('src="/app.js"', f'src="/app.js?v={BUILD_ID}"')

    bootstrap = (
        f'<script>window.__ANIMEAV_BUILD__="{BUILD_ID}";'
        f'window.__ANIMEAV_GITHUB__=Object.assign({{owner:"RacnokMaxter",repo:"AnimeAv"}},'
        f'window.__ANIMEAV_GITHUB__||{{}},{{currentVersion:"{APP_VERSION}"}});</script>'
    )
    if "</head>" in html:
        html = html.replace("</head>", f"{bootstrap}\n</head>", 1)
    else:
        html = f"{bootstrap}\n{html}"
    return HTMLResponse(content=html)


@app.get("/app.js")
async def root_app_js() -> FileResponse:
    for candidate in (WEB_DIR / "app.js", WEB_DIR / "js" / "app.js"):
        if candidate.exists():
            return FileResponse(candidate, media_type="application/javascript")
    raise HTTPException(status_code=404, detail="app.js no encontrado.")


@app.get("/player_engine.js")
async def player_engine_js() -> FileResponse:
    file = WEB_DIR / "player_engine.js"
    if not file.exists():
        raise HTTPException(status_code=404, detail="player_engine.js no encontrado.")
    return FileResponse(file, media_type="application/javascript")


@app.get("/anime_detail.js")
async def anime_detail_js() -> FileResponse:
    file = WEB_DIR / "anime_detail.js"
    if not file.exists():
        raise HTTPException(status_code=404, detail="anime_detail.js no encontrado.")
    return FileResponse(file, media_type="application/javascript")


@app.get("/user_menu.js")
async def user_menu_js() -> FileResponse:
    file = WEB_DIR / "user_menu.js"
    if not file.exists():
        raise HTTPException(status_code=404, detail="user_menu.js no encontrado.")
    return FileResponse(file, media_type="application/javascript")


@app.get("/room_session.js")
async def room_session_js() -> FileResponse:
    for candidate in (WEB_DIR / "room_session.js", WEB_DIR / "js" / "room_session.js"):
        if candidate.exists():
            return FileResponse(candidate, media_type="application/javascript")
    raise HTTPException(status_code=404, detail="room_session.js no encontrado.")


@app.get("/host_sync.js")
async def host_sync_js() -> FileResponse:
    for candidate in (WEB_DIR / "host_sync.js", WEB_DIR / "js" / "host_sync.js"):
        if candidate.exists():
            return FileResponse(candidate, media_type="application/javascript")
    raise HTTPException(status_code=404, detail="host_sync.js no encontrado.")


@app.get("/gitActu.js")
async def git_actu_js() -> FileResponse:
    file = WEB_DIR / "gitActu.js"
    if not file.exists():
        raise HTTPException(status_code=404, detail="gitActu.js no encontrado.")
    return FileResponse(file, media_type="application/javascript")


@app.get("/{module_name}.js")
async def generic_web_js(module_name: str) -> FileResponse:
    """Sirve cualquier modulo .js de web/ sin tener que registrar una ruta por archivo."""
    if not re.fullmatch(r"[A-Za-z0-9_\-]+", module_name):
        raise HTTPException(status_code=404, detail="Modulo JS invalido.")
    for base in (WEB_DIR, WEB_DIR / "js"):
        file = base / f"{module_name}.js"
        if file.is_file():
            return FileResponse(file, media_type="application/javascript")
    raise HTTPException(status_code=404, detail=f"{module_name}.js no encontrado.")


@app.get("/web-module/{module_name}")
async def web_module_js(module_name: str) -> FileResponse:
    if "/" in module_name or "\\" in module_name or not module_name.endswith(".js"):
        raise HTTPException(status_code=400, detail="Módulo JS inválido.")
    file = (WEB_DIR / module_name).resolve()
    if file.parent != WEB_DIR.resolve() or not file.exists():
        raise HTTPException(status_code=404, detail=f"{module_name} no encontrado.")
    return FileResponse(file, media_type="application/javascript")


@app.get("/css/styles.css")
@app.get("/style.css")
async def css_styles() -> FileResponse:
    for candidate in (WEB_DIR / "style.css", WEB_DIR / "css" / "styles.css"):
        if candidate.exists():
            return FileResponse(candidate, media_type="text/css")
    raise HTTPException(status_code=404, detail="Hoja de estilos no encontrada.")


@app.get("/icons/logo.svg")
async def logo_svg() -> Response:
    svg_file = WEB_DIR / "icons" / "logo.svg"
    if svg_file.exists():
        return FileResponse(svg_file, media_type="image/svg+xml")
    return Response(
        content='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0f172a"/><path d="M22 18l26 14-26 14z" fill="#38bdf8"/></svg>',
        media_type="image/svg+xml",
    )


@app.get("/manifest.webmanifest")
async def manifest() -> Response:
    manifest_file = WEB_DIR / "manifest.webmanifest"
    if manifest_file.exists():
        return FileResponse(manifest_file, media_type="application/manifest+json")
    return JSONResponse(
        content={
            "name": "AnimeAv",
            "short_name": "AnimeAv",
            "start_url": "/",
            "display": "standalone",
            "background_color": "#090b10",
            "theme_color": "#090b10",
        },
        media_type="application/manifest+json",
    )


if WEB_DIR.exists():
    for sub in ("css", "js", "icons"):
        sub_dir = WEB_DIR / sub
        if sub_dir.exists():
            app.mount(f"/{sub}", StaticFiles(directory=str(sub_dir)), name=f"web_{sub}")
    app.mount("/web", StaticFiles(directory=str(WEB_DIR)), name="web")