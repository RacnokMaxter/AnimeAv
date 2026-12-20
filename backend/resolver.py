from __future__ import annotations

import asyncio
import base64
import json
import re
import shutil
import subprocess
from typing import Any
from urllib.parse import quote, urljoin, urlparse

import httpx

BLOCKED_HOSTS = (
    "zilla-networks.com",
    "player.zilla-networks.com",
    "doubleclick.net",
    "googlesyndication.com",
)

PREFERRED_HOSTS = (
    "voe",
    "hls",
    "m3u8",
    "streamwish",
    "filemoon",
    "mp4upload",
    "uqload",
    "dood",
    "yourupload",
    "ok.ru",
    "sendvid",
    "streamtape",
    "mega",
)

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)


def is_valid_url(url: str) -> bool:
    p = urlparse(url)
    return p.scheme in ("http", "https") and bool(p.netloc)


def is_blocked_host(url: str) -> bool:
    host = urlparse(url).netloc.lower()
    return any(b in host for b in BLOCKED_HOSTS)


def detect_kind(url: str) -> str:
    clean = url.lower().split("?")[0]
    if ".m3u8" in clean or "hls" in clean or "manifest" in clean:
        return "hls"
    if clean.endswith((".mp4", ".webm", ".mkv")):
        return "mp4"
    return "auto"


def proxied_url(target_url: str, referer: str | None = None) -> str:
    out = f"/api/proxy?url={quote(target_url, safe='')}"
    if referer:
        out += f"&referer={quote(referer, safe='')}"
    return out


def host_score(url: str) -> int:
    lower = url.lower()
    host = urlparse(url).netloc.lower()
    if "voe" in host:
        return 140
    if detect_kind(url) == "hls" or "hls" in host or "m3u8" in host:
        return 130
    for i, pref in enumerate(PREFERRED_HOSTS):
        if pref in host:
            return 115 - i
    return 65


def slug_to_query(url: str) -> str:
    parts = [p for p in urlparse(url).path.split("/") if p]
    if not parts:
        return ""
    slug = parts[-1]
    if slug.isdigit() and len(parts) >= 2:
        slug = parts[-2]
    slug = re.sub(r"^(ver-|episodio-|-episodio-\d+)$", "", slug, flags=re.I)
    return re.sub(r"[-_]+", " ", slug).strip()


def _decode_base64_urls(html: str) -> list[str]:
    found: list[str] = []
    for m in re.finditer(r"""(?:atob\(["']|base64,)([A-Za-z0-9+/=]{24,})""", html):
        raw = m.group(1)
        try:
            decoded = base64.b64decode(raw + "===", validate=False).decode("utf-8", errors="ignore")
        except Exception:
            continue
        for u in re.findall(r"""https?://[^\s"'<>\\]+""", decoded):
            if is_valid_url(u) and not is_blocked_host(u) and u not in found:
                found.append(u)
    return found


def extract_urls_from_html(html: str, base_url: str) -> tuple[list[str], list[str]]:
    streams: list[str] = []
    embeds: list[str] = []

    stream_patterns = [
        r"""https?://[^\s"'<>\\]+\.(?:m3u8|mp4)(?:\?[^\s"'<>\\]*)?""",
        r"""["'](https?://[^"'\s<>\\]*(?:hls|m3u8|master|playlist)[^"'\s<>\\]*)["']""",
    ]
    for pat in stream_patterns:
        for m in re.finditer(pat, html, flags=re.I):
            u = m.group(1).replace("\\/", "/") if m.lastindex else m.group(0).replace("\\/", "/")
            if is_valid_url(u) and not is_blocked_host(u) and u not in streams:
                streams.append(u)

    patterns = [
        r"""<iframe\b[^>]*src=["']([^"']+)["']""",
        r"""data-(?:src|player|embed|url|hls)=["']([^"']+)["']""",
        r"""["']((?:https?:)?//(?:player|embed|stream|hls|hglink|wish|moon|voe|uqload|mp4upload|ok\.ru|sendvid|jkanime|animeav1)[^"'\s<>]+)""",
    ]
    for pat in patterns:
        for m in re.finditer(pat, html, flags=re.I):
            u = urljoin(base_url, m.group(1).strip())
            if u.startswith("//"):
                u = "https:" + u
            if not is_valid_url(u) or is_blocked_host(u):
                continue
            if detect_kind(u) in ("hls", "mp4") and re.search(r"\.(m3u8|mp4)(\?|$)", u, flags=re.I):
                if u not in streams:
                    streams.append(u)
            elif u not in embeds:
                embeds.append(u)

    for b64_url in _decode_base64_urls(html):
        if re.search(r"\.(m3u8|mp4)(\?|$)", b64_url, flags=re.I) or "hls" in b64_url.lower():
            if b64_url not in streams:
                streams.append(b64_url)
        elif b64_url not in embeds:
            embeds.append(b64_url)

    return streams, embeds


async def _fetch_html(client: httpx.AsyncClient, url: str, referer: str | None = None) -> str:
    headers = {"User-Agent": UA, "Accept-Language": "es-ES,es;q=0.9,en;q=0.8"}
    if referer:
        headers["Referer"] = referer
    try:
        resp = await client.get(url, headers=headers)
        if resp.status_code < 400:
            return resp.text or ""
    except Exception:
        pass
    return ""


async def _registry_embeds(registry: Any, prov_name: str, target_url: str, query: str) -> list[str]:
    if registry is None:
        return []
    prov = registry.get(prov_name)
    if prov is None:
        return []

    out: list[str] = []
    for fn_name in ("extract_embeds", "get_embeds", "sources", "servers"):
        fn = getattr(prov, fn_name, None)
        if not callable(fn):
            continue
        try:
            res = fn(target_url)
            if asyncio.iscoroutine(res):
                res = await asyncio.wait_for(res, timeout=5.0)
            if isinstance(res, list):
                for item in res:
                    if isinstance(item, str):
                        out.append(item)
                    elif isinstance(item, dict) and item.get("url"):
                        out.append(str(item["url"]))
        except Exception:
            pass

    if not out and query:
        try:
            hits = await asyncio.wait_for(prov.search(query), timeout=4.5)
            if hits:
                eps = await asyncio.wait_for(prov.episodes(hits[0].url), timeout=4.5)
                if eps:
                    fn = getattr(prov, "extract_embeds", None)
                    if callable(fn):
                        raw = fn(eps[0].url)
                        if asyncio.iscoroutine(raw):
                            raw = await asyncio.wait_for(raw, timeout=4.5)
                        if isinstance(raw, list):
                            out.extend([x for x in raw if isinstance(x, str)])
        except Exception:
            pass
    return out


def _yt_dlp_extract(url: str, referer: str) -> dict[str, str] | None:
    if not shutil.which("yt-dlp"):
        return None
    cmd = ["yt-dlp", "--no-warnings", "--no-playlist", "-J", "--referer", referer, url]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
    except Exception:
        return None
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    try:
        info = json.loads(proc.stdout)
    except Exception:
        return None
    stream_url = info.get("url")
    if not stream_url and isinstance(info.get("formats"), list):
        for fmt in reversed(info["formats"]):
            u = fmt.get("url")
            if isinstance(u, str) and u.startswith("http"):
                stream_url = u
                break
    if not stream_url:
        return None
    hdrs = info.get("http_headers") if isinstance(info.get("http_headers"), dict) else {}
    return {"url": stream_url, "referer": hdrs.get("Referer") or referer}


def _frame_blocked(headers: httpx.Headers) -> bool:
    xfo = (headers.get("x-frame-options") or "").lower()
    if "deny" in xfo or "sameorigin" in xfo:
        return True
    csp = (headers.get("content-security-policy") or "").lower()
    if "frame-ancestors" in csp and "'none'" in csp:
        return True
    return False


async def _probe_stream(client: httpx.AsyncClient, url: str, referer: str) -> bool:
    headers = {"User-Agent": UA, "Referer": referer, "Range": "bytes=0-1023"}
    try:
        r = await client.get(url, headers=headers)
        if r.status_code in (200, 206):
            ct = (r.headers.get("content-type") or "").lower()
            if "mpegurl" in ct or "video/" in ct or "octet-stream" in ct:
                return True
            if re.search(r"\.(m3u8|mp4)(\?|$)", url, flags=re.I) or "hls" in url.lower():
                return True
    except Exception:
        pass
    return False


async def resolve_episode_candidates(
    target_url: str,
    registry: Any,
    explicit_provider: str | None = None,
) -> dict[str, Any]:
    host = urlparse(target_url).netloc.lower()
    primary = (explicit_provider or ("jkanime" if "jkanime" in host else "animeav1")).lower()
    secondary = "jkanime" if primary == "animeav1" else "animeav1"
    query = slug_to_query(target_url)

    async with httpx.AsyncClient(timeout=4.5, follow_redirects=True) as client:
        reg_a, reg_b, page_html = await asyncio.gather(
            _registry_embeds(registry, primary, target_url, query),
            _registry_embeds(registry, secondary, target_url, query),
            _fetch_html(client, target_url, referer=f"{urlparse(target_url).scheme}://{host}/"),
        )

        html_streams, html_embeds = extract_urls_from_html(page_html, target_url) if page_html else ([], [])

        raw_embeds: list[str] = []
        seen_raw: set[str] = set()
        for u in reg_a + reg_b + html_embeds:
            if not is_valid_url(u) or is_blocked_host(u) or u in seen_raw:
                continue
            if urlparse(u).netloc.lower().endswith("animeav1.com") and not re.search(r"\.(m3u8|mp4)(\?|$)", u, re.I):
                continue
            seen_raw.add(u)
            raw_embeds.append(u)

        raw_embeds.sort(key=host_score, reverse=True)

        candidates: list[dict[str, Any]] = []
        seen_keys: set[str] = set()

        def add_candidate(cand: dict[str, Any]) -> None:
            key = cand.get("proxy_url") or cand.get("url") or ""
            if not key or key in seen_keys:
                return
            seen_keys.add(key)
            candidates.append(cand)

        for s in html_streams[:6]:
            kind = detect_kind(s)
            if await _probe_stream(client, s, target_url):
                add_candidate({
                    "mode": "stream",
                    "proxy_url": proxied_url(s, referer=target_url),
                    "kind": kind,
                    "score": 255 if kind == "hls" else 245,
                })

        if shutil.which("yt-dlp") and raw_embeds:
            loop = asyncio.get_running_loop()
            tasks = [loop.run_in_executor(None, _yt_dlp_extract, emb, target_url) for emb in raw_embeds[:5]]
            for res in await asyncio.gather(*tasks, return_exceptions=True):
                if isinstance(res, dict) and res.get("url"):
                    s_url = res["url"]
                    kind = detect_kind(s_url)
                    add_candidate({
                        "mode": "stream",
                        "proxy_url": proxied_url(s_url, referer=res.get("referer") or target_url),
                        "kind": kind,
                        "score": 240 if kind == "hls" else 230,
                    })

        async def probe_one(emb: str) -> None:
            try:
                r = await client.get(emb, headers={"User-Agent": UA, "Referer": target_url})
                if r.status_code >= 400 or _frame_blocked(r.headers):
                    return
                body = r.text or ""
                nested_streams, nested_embeds = extract_urls_from_html(body, str(r.url))
                for ns in nested_streams[:3]:
                    kind = detect_kind(ns)
                    add_candidate({
                        "mode": "stream",
                        "proxy_url": proxied_url(ns, referer=str(r.url)),
                        "kind": kind,
                        "score": 235 if kind == "hls" else 215,
                    })
                add_candidate({
                    "mode": "embed",
                    "url": str(r.url),
                    "score": host_score(str(r.url)) + 20,
                })
                for ne in nested_embeds[:3]:
                    add_candidate({
                        "mode": "embed",
                        "url": ne,
                        "score": host_score(ne) + 25,
                    })
            except Exception:
                return

        if raw_embeds:
            await asyncio.gather(*(probe_one(emb) for emb in raw_embeds[:10]))

        for emb in raw_embeds[:6]:
            add_candidate({"mode": "embed", "url": emb, "score": host_score(emb)})

        candidates.sort(key=lambda c: c.get("score", 0), reverse=True)

        return {
            "ok": bool(candidates),
            "providers_checked": [primary, secondary],
            "best": candidates[0] if candidates else None,
            "candidates": candidates,
            "debug": {
                "html_loaded": bool(page_html),
                "registry_a": len(reg_a),
                "registry_b": len(reg_b),
                "html_streams": len(html_streams),
                "raw_embeds": len(raw_embeds),
                "final_candidates": len(candidates),
            },
        }