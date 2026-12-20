from __future__ import annotations

import asyncio
import base64
import html as html_lib
import json
import re
import shutil
import subprocess
import time
from typing import Any
from urllib.parse import quote, urljoin, urlparse

import httpx

BLOCKED_HOSTS = (
    "zilla-networks.com",
    "player.zilla-networks.com",
    "doubleclick.net",
    "googlesyndication.com",
)

# Hosts "propios" de JKAnime: ahí vive Desu (jkanime.net/jkplayer/..., /stream/jkmedia/...).
OWN_HOSTS = ("jkanime", "desu")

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

STREAM_EXTS = (".m3u8", ".mp4", ".webm", ".mkv")

# Clips de muestra que algunos hosts sirven cuando NO tienen el episodio (p. ej. Big Buck Bunny de 10 s).
MIN_EPISODE_SECONDS = 120
MIN_MP4_BYTES = 12_000_000
_DECOY_RE = re.compile(
    r"big[-_ ]?buck[-_ ]?bunny|bbb_|sintel|tears[-_ ]?of[-_ ]?steel|elephants?[-_ ]?dream|"
    r"test-videos\.co\.uk|sample-?videos|gtv-videos-bucket|file_example|w3schools",
    re.I,
)

_STATIC_EXT_RE = re.compile(r"\.(?:png|jpe?g|gif|webp|svg|ico|css|js|mjs|json|woff2?|ttf|html?|vtt|srt|xml|map)$", re.I)
_SKIP_SCRIPT_RE = re.compile(r"jquery|bootstrap|analytics|gtag|google|adsbygoogle|cloudflare|fontawesome|swiper|slick|cookie", re.I)

# ---------------------------------------------------------------------------
# Utilidades básicas
# ---------------------------------------------------------------------------


def is_valid_url(url: str) -> bool:
    p = urlparse(url)
    return p.scheme in ("http", "https") and bool(p.netloc)


def is_blocked_host(url: str) -> bool:
    host = urlparse(url).netloc.lower()
    return any(b in host for b in BLOCKED_HOSTS)


def origin_of(url: str | None) -> str | None:
    if not url:
        return None
    p = urlparse(url)
    return f"{p.scheme}://{p.netloc}/" if p.scheme and p.netloc else None


def is_stream_url(url: str) -> bool:
    path = urlparse(url).path.lower()
    return path.endswith(STREAM_EXTS) or ".m3u8" in path


def detect_kind(url: str) -> str:
    clean = url.lower().split("?")[0]
    if ".m3u8" in clean or "/hls/" in clean or clean.endswith(("/master", "/playlist", "/manifest")):
        return "hls"
    if clean.endswith((".mp4", ".webm", ".mkv")):
        return "mp4"
    return "auto"


def proxied_url(target_url: str, referer: str | None = None) -> str:
    out = f"/api/proxy?url={quote(target_url, safe='')}"
    if referer:
        out += f"&referer={quote(referer, safe='')}"
    return out


def is_own_host(url: str) -> bool:
    host = urlparse(url).netloc.lower()
    return any(o in host for o in OWN_HOSTS)


def host_score(url: str) -> int:
    host = urlparse(url).netloc.lower()
    if any(o in host for o in OWN_HOSTS):
        return 150  # Desu: el preferido
    if "voe" in host:
        return 140
    if detect_kind(url) == "hls" or "hls" in host or "m3u8" in host:
        return 130
    for i, pref in enumerate(PREFERRED_HOSTS):
        if pref in host:
            return 115 - i
    return 65


def server_label(url: str, labels: dict[str, str]) -> str:
    if url in labels:
        return labels[url]
    host = urlparse(url).netloc.lower().split(":")[0]
    if any(o in host for o in OWN_HOSTS):
        return "Desu"
    parts = [p for p in host.split(".") if p not in ("www", "com", "net", "org", "io", "to", "co", "tv", "cc")]
    return (parts[-1] if parts else host) or "?"


def slug_to_query(url: str) -> str:
    parts = [p for p in urlparse(url).path.split("/") if p]
    if not parts:
        return ""
    slug = parts[-1]
    if slug.isdigit() and len(parts) >= 2:
        slug = parts[-2]
    slug = re.sub(r"^(ver-|episodio-|-episodio-\d+)$", "", slug, flags=re.I)
    return re.sub(r"[-_]+", " ", slug).strip()


def episode_number(url: str) -> int | None:
    path = urlparse(url).path
    parts = [p for p in path.split("/") if p]
    if parts and parts[-1].isdigit():
        return int(parts[-1])
    m = re.search(r"(?:episodio|episode|ep)[-_/]?(\d+)", path, re.I) or re.search(r"-(\d+)/?$", path)
    return int(m.group(1)) if m else None


# ---------------------------------------------------------------------------
# Normalización / desofuscación del HTML y JS
# ---------------------------------------------------------------------------

_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
_PACKED_RE = re.compile(
    r"""\}\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'((?:[^'\\]|\\.)*)'\s*\.split\(\s*'\|'\s*\)""",
    re.S,
)
_B64_ATOB_RE = re.compile(r"""atob\(\s*\\*["']([^"'\\]+)""")
_B64_DATA_RE = re.compile(r"""base64,([A-Za-z0-9+/=_-]{16,})""")
_B64_REMOTE_RE = re.compile(r"""["']remote["']\s*:\s*["']([^"']+)["']""")
_B64_ANY_RE = re.compile(r"""["']([A-Za-z0-9+/_-]{40,}={0,2})["']""")


def normalize_text(text: str) -> str:
    """Quita escapes típicos de JSON/JS: https:\\/\\/..., \\u0026, \\x2F, &amp;"""
    t = text.replace("\\/", "/")
    t = re.sub(r"\\u([0-9a-fA-F]{4})", lambda m: chr(int(m.group(1), 16)), t)
    t = re.sub(r"\\x([0-9a-fA-F]{2})", lambda m: chr(int(m.group(1), 16)), t)
    return html_lib.unescape(t)


def _unbase(word: str, radix: int) -> int | None:
    n = 0
    for ch in word:
        d = _ALPHABET.find(ch)
        if d < 0 or d >= radix:
            return None
        n = n * radix + d
    return n


def unpack_packer(payload: str, radix: int, symtab: str) -> str:
    """Desempaqueta eval(function(p,a,c,k,e,d){...}) (Dean Edwards), muy usado por los embeds."""
    syms = symtab.split("|")
    payload = payload.replace("\\'", "'").replace("\\\\", "\\")

    def repl(m: re.Match) -> str:
        w = m.group(0)
        i = _unbase(w, radix)
        if i is None or i >= len(syms) or not syms[i]:
            return w
        return syms[i]

    return re.sub(r"\b\w+\b", repl, payload)


def b64_text(raw: str) -> str:
    s = raw.strip().replace("-", "+").replace("_", "/")
    try:
        data = base64.b64decode(s + "=" * (-len(s) % 4), validate=False)
    except Exception:
        return ""
    txt = data.decode("utf-8", errors="ignore")
    if not txt:
        return ""
    printable = sum(1 for c in txt if c.isprintable() or c in "\r\n\t")
    return txt if printable / len(txt) > 0.92 else ""


def expand_texts(text: str) -> list[str]:
    """Devuelve el texto normalizado + lo que sale de desempaquetar JS y decodificar base64."""
    base = normalize_text(text)
    out = [base]
    for m in _PACKED_RE.finditer(base):
        try:
            out.append(normalize_text(unpack_packer(m.group(1), int(m.group(2)), m.group(4))))
        except Exception:
            continue
    seen: set[str] = set()
    n_any = 0
    for rx, strict in ((_B64_ATOB_RE, False), (_B64_DATA_RE, False), (_B64_REMOTE_RE, False), (_B64_ANY_RE, True)):
        for m in rx.finditer(base):
            raw = m.group(1)
            if raw in seen:
                continue
            seen.add(raw)
            if strict:
                n_any += 1
                if n_any > 300:
                    break
            dec = b64_text(raw)
            if not dec:
                continue
            if strict and not re.search(r"https?:|//|\.m3u8|\.mp4", dec):
                continue
            out.append(normalize_text(dec))
    return out


# ---------------------------------------------------------------------------
# Extracción de URLs
# ---------------------------------------------------------------------------

_ABS_STREAM_RE = re.compile(r"""https?://[^\s"'<>\\]+\.(?:m3u8|mp4|webm|mkv)(?:\?[^\s"'<>\\]*)?""", re.I)
_REL_STREAM_RE = re.compile(r"""(?<![:\w/])//[^\s"'<>\\/][^\s"'<>\\]*\.(?:m3u8|mp4|webm|mkv)(?:\?[^\s"'<>\\]*)?""", re.I)
_HLS_QUOTED_RE = re.compile(r"""["'](https?://[^"'\s<>\\]*(?:hls|m3u8|master|playlist)[^"'\s<>\\]*)["']""", re.I)
_SOURCE_TAG_RE = re.compile(r"""<(?:source|video)\b[^>]*?\bsrc=\\*["']([^"'\\]+)""", re.I | re.S)
_KEYED_RE = re.compile(
    r"""\b(?P<k>file|source|hls\w*|stream\w*|video_?url|content_?url|playlist|m3u8|mp4|src)\b["']?\s*[:=]\s*\\*["'](?P<v>[^"'\\\s<>]+)""",
    re.I,
)

_IFRAME_RE = re.compile(r"""<iframe\b[^>]*?\bsrc=\\*["']([^"'\\]+)""", re.I | re.S)
_DATA_RE = re.compile(r"""\bdata-(?:src|player|embed|url|hls|video|link|iframe)=\\*["']([^"'\\]+)""", re.I)
_HOSTS_RE = re.compile(
    r"""["']((?:https?:)?//(?:player|embed|stream|hls|hglink|wish|moon|voe|uqload|mp4upload|ok\.ru|sendvid|jkanime|animeav1|desu)[^"'\s<>\\]+)""",
    re.I,
)
_PLAYERISH_RE = re.compile(
    r"""["'](https?://[^"'\s<>\\]*(?:jkplayer|/c1\.php|/stream/jkmedia|/e/[\w-]+|/embed[-/]|/player/)[^"'\s<>\\]*)["']""",
    re.I,
)
_JS_NAV_RE = re.compile(r"""(?:location(?:\.href|\.replace|\.assign)?|\.src)\s*(?:=|\()\s*\\*["']([^"'\\]+)""", re.I)
_SERVERS_RE = re.compile(r"""var\s+servers\s*=\s*(\[.*?\])\s*;""", re.S)
_SERVER_PAIR_RE = re.compile(r"""["']remote["']\s*:\s*["']([^"']+)["'][^{}]*?["']server["']\s*:\s*["']([^"']+)["']""", re.S)
_SERVER_PAIR_REV_RE = re.compile(r"""["']server["']\s*:\s*["']([^"']+)["'][^{}]*?["']remote["']\s*:\s*["']([^"']+)["']""", re.S)


def _clean(u: str) -> str:
    return u.strip().rstrip("\\,;)")


def parse_servers(text: str) -> list[tuple[str, str]]:
    """JKAnime: var servers = [{"remote":"<base64>","server":"Desu",...}] -> [(nombre, remote)]"""
    items: list[tuple[str, str]] = []
    m = _SERVERS_RE.search(text)
    if m:
        try:
            for it in json.loads(m.group(1)):
                if isinstance(it, dict) and it.get("remote"):
                    items.append((str(it.get("server") or ""), str(it["remote"])))
        except Exception:
            pass
    if not items:
        items += [(n, r) for r, n in _SERVER_PAIR_RE.findall(text)]
        items += [(n, r) for n, r in _SERVER_PAIR_REV_RE.findall(text)]
    return items


def extract_urls_from_html(
    html: str,
    base_url: str,
    labels: dict[str, str] | None = None,
    deep: bool = False,
) -> tuple[list[str], list[str]]:
    """Devuelve (streams, embeds). `deep=True` se usa dentro de páginas embed (activa redirecciones JS)."""
    streams: list[str] = []
    embeds: list[str] = []
    labels = labels if labels is not None else {}

    def add_stream(u: str) -> None:
        u = _clean(u)
        if u.startswith("//"):
            u = "https:" + u
        if is_valid_url(u) and not is_blocked_host(u) and u not in streams:
            streams.append(u)

    def add_embed(u: str, label: str | None = None) -> None:
        u = _clean(u)
        if u.startswith("//"):
            u = "https:" + u
        if not is_valid_url(u) or is_blocked_host(u) or _STATIC_EXT_RE.search(urlparse(u).path):
            return
        if u.rstrip("/") == base_url.rstrip("/"):
            return
        if label:
            labels.setdefault(u, label)
        if is_stream_url(u):
            add_stream(u)
        elif u not in embeds:
            embeds.append(u)

    texts = expand_texts(html)
    for text in texts:
        for m in _ABS_STREAM_RE.finditer(text):
            add_stream(m.group(0))
        for m in _REL_STREAM_RE.finditer(text):
            add_stream(m.group(0))
        for m in _HLS_QUOTED_RE.finditer(text):
            add_stream(m.group(1))
        for m in _SOURCE_TAG_RE.finditer(text):
            u = urljoin(base_url, m.group(1).strip())
            if not _STATIC_EXT_RE.search(urlparse(u).path):
                add_stream(u)
        for m in _KEYED_RE.finditer(text):
            u = urljoin(base_url, m.group("v").strip())
            if not is_valid_url(u):
                continue
            if is_stream_url(u):
                add_stream(u)
            elif m.group("k").lower() != "src" and not _STATIC_EXT_RE.search(urlparse(u).path) and re.search(
                r"/(?:hls|stream|video|media|play)", u, re.I
            ):
                add_stream(u)  # sin extensión: lo validará el probe por contenido

        for rx in (_IFRAME_RE, _DATA_RE):
            for m in rx.finditer(text):
                add_embed(urljoin(base_url, m.group(1).strip()))
        for m in _HOSTS_RE.finditer(text):
            add_embed(urljoin(base_url, m.group(1).strip()))
        for m in _PLAYERISH_RE.finditer(text):
            add_embed(m.group(1))
        if deep:
            for m in _JS_NAV_RE.finditer(text):
                add_embed(urljoin(base_url, m.group(1).strip()))

        for name, remote in parse_servers(text):
            decoded = b64_text(remote)
            found = re.findall(r"""https?://[^\s"'<>\\]+""", decoded) if decoded else []
            if found:
                for u in found:
                    add_embed(u, name)
            else:
                # Token opaco: probamos el endpoint genérico de JKAnime. Si no sirve, el trace lo dirá.
                add_embed(urljoin(base_url, f"/c1.php?u={quote(remote, safe='')}&s={quote(name.lower())}"), name)

    return streams, embeds


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------


async def _get(
    client: httpx.AsyncClient,
    url: str,
    referer: str | None,
    *,
    max_bytes: int = 1_500_000,
    extra: dict[str, str] | None = None,
    timeout: float | None = None,
) -> dict[str, Any]:
    """GET en streaming: lee como mucho `max_bytes` aunque el servidor ignore Range."""
    headers = {"User-Agent": UA, "Accept": "*/*", "Accept-Language": "es-ES,es;q=0.9,en;q=0.8"}
    if referer:
        headers["Referer"] = referer
    if extra:
        headers.update(extra)
    kwargs: dict[str, Any] = {"headers": headers}
    if timeout is not None:
        kwargs["timeout"] = timeout
    t0 = time.perf_counter()
    try:
        async with client.stream("GET", url, **kwargs) as r:
            chunks: list[bytes] = []
            size = 0
            async for chunk in r.aiter_bytes():
                chunks.append(chunk)
                size += len(chunk)
                if size >= max_bytes:
                    break
            return {
                "status": r.status_code,
                "headers": r.headers,
                "url": str(r.url),
                "body": b"".join(chunks),
                "ms": int((time.perf_counter() - t0) * 1000),
                "error": "",
            }
    except Exception as exc:
        return {
            "status": 0,
            "headers": httpx.Headers(),
            "url": url,
            "body": b"",
            "ms": int((time.perf_counter() - t0) * 1000),
            "error": type(exc).__name__,
        }


def _dedupe(items: list[str | None]) -> list[str | None]:
    seen: set[str | None] = set()
    out: list[str | None] = []
    for i in items:
        if i not in seen:
            seen.add(i)
            out.append(i)
    return out


async def _get_page(
    client: httpx.AsyncClient,
    url: str,
    referers: list[str | None],
    notes: list[str],
    *,
    timeout: float | None = None,
    attempts: int = 2,
) -> dict[str, Any] | None:
    """Prueba varios referers (muchos embeds solo responden con uno) y reintenta errores de red."""
    for ref in _dedupe(referers):
        for attempt in range(attempts):
            r = await _get(client, url, ref, timeout=timeout)
            tag = f"referer={ref or 'ninguno'}"
            if r["status"] and r["status"] < 400 and r["body"]:
                notes.append(f"GET ok ({tag}, {r['ms']} ms)")
                return r
            notes.append(f"GET falló ({tag}): {r['error'] or r['status']}")
            if r["status"]:  # respuesta HTTP real (403/404...): reintentar igual no ayuda, cambia de referer
                break
    return None


def _frame_blocked(headers: httpx.Headers) -> bool:
    xfo = (headers.get("x-frame-options") or "").lower()
    if "deny" in xfo or "sameorigin" in xfo:
        return True
    csp = (headers.get("content-security-policy") or "").lower()
    if "frame-ancestors" in csp and "'none'" in csp:
        return True
    return False


async def _hls_duration(client: httpx.AsyncClient, url: str, referer: str | None) -> float | None:
    """Duración total de una lista HLS VOD (sigue la 1.ª variante si es master). None si no se sabe / es directo."""
    for _ in range(2):
        r = await _get(client, url, referer, max_bytes=300_000)
        if r["status"] != 200:
            return None
        text = r["body"].decode("utf-8", "replace")
        if "#EXT-X-STREAM-INF" in text:
            nxt = next((ln.strip() for ln in text.splitlines() if ln.strip() and not ln.startswith("#")), None)
            if not nxt:
                return None
            url = urljoin(r["url"], nxt)
            continue
        if "#EXT-X-ENDLIST" not in text:
            return None
        durs = re.findall(r"#EXTINF:([\d.]+)", text)
        return sum(float(d) for d in durs) if durs else None
    return None


async def _probe_stream(client: httpx.AsyncClient, url: str, referer: str | None) -> dict[str, Any]:
    """Comprueba por CONTENIDO que es un vídeo/lista HLS, no solo por la extensión."""
    r = await _get(client, url, referer, max_bytes=4096, extra={"Range": "bytes=0-4095"})
    res: dict[str, Any] = {"ok": False, "ms": r["ms"], "kind": None, "why": r["error"] or f"HTTP {r['status']}"}
    if r["status"] not in (200, 206):
        return res
    ct = (r["headers"].get("content-type") or "").lower()
    body: bytes = r["body"]
    if body.lstrip()[:7] == b"#EXTM3U":
        res.update(ok=True, kind="hls", why="")
    elif b"ftyp" in body[:16] or body[:4] == b"\x1a\x45\xdf\xa3":
        res.update(ok=True, kind="mp4", why="")
    elif "text/html" in ct:
        res["why"] = "devuelve HTML (token caducado, bloqueo o referer incorrecto)"
    elif "mpegurl" in ct:
        res.update(ok=True, kind="hls", why="")
    elif ct.startswith("video/"):
        res.update(ok=True, kind="mp4", why="")
    elif "octet-stream" in ct and is_stream_url(url):
        res.update(ok=True, kind=detect_kind(url), why="")
    else:
        res["why"] = f"contenido no reconocido ({ct or 'sin content-type'})"

    if res["ok"]:
        if _DECOY_RE.search(url):
            res.update(ok=False, why="URL de vídeo de muestra (señuelo)")
        elif res["kind"] == "hls":
            dur = await _hls_duration(client, url, referer)
            res["duration_s"] = dur
            if dur is not None and dur < MIN_EPISODE_SECONDS:
                res.update(ok=False, why=f"dura solo {dur:.0f}s: clip de prueba/señuelo, no el episodio")
        else:
            cr = r["headers"].get("content-range") or ""
            total = int(cr.rsplit("/", 1)[-1]) if re.search(r"/\d+$", cr) else None
            if total is None and r["status"] == 200:
                total = int(r["headers"].get("content-length") or 0) or None
            res["size"] = total
            if total is not None and total < MIN_MP4_BYTES:
                res.update(ok=False, why=f"pesa solo {total // 1024} KB: clip de prueba/señuelo")
    return res


def _yt_dlp_extract(url: str, referer: str, timeout: int = 12) -> dict[str, str] | None:
    if not shutil.which("yt-dlp"):
        return None
    cmd = ["yt-dlp", "--no-warnings", "--no-playlist", "-J", "--referer", referer, url]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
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


# ---------------------------------------------------------------------------
# Registry de providers
# ---------------------------------------------------------------------------


def _pick_episode(eps: list[Any], wanted: int | None) -> Any | None:
    if not eps:
        return None
    if wanted is None:
        return None  # no adivinamos: antes se cogía eps[0] (el episodio 1) aunque pidieran otro
    for ep in eps:
        n = getattr(ep, "number", None)
        if n is None:
            n = episode_number(str(getattr(ep, "url", "")))
        try:
            if n is not None and int(n) == wanted:
                return ep
        except (TypeError, ValueError):
            continue
    return None


def _as_pairs(res: Any) -> list[tuple[str, str | None]]:
    out: list[tuple[str, str | None]] = []
    if not isinstance(res, list):
        return out
    for item in res:
        if isinstance(item, str):
            out.append((item, None))
        elif isinstance(item, dict):
            u = item.get("url") or item.get("embed") or item.get("link") or item.get("video")
            if u:
                out.append((str(u), str(item.get("server") or item.get("name") or "") or None))
        else:
            u = getattr(item, "url", None)
            if isinstance(u, str):
                out.append((u, getattr(item, "server", None) or None))
    return out


async def _registry_embeds(
    registry: Any, prov_name: str, target_url: str, query: str, notes: list[str], timeout: float
) -> list[tuple[str, str | None]]:
    if registry is None:
        return []
    prov = registry.get(prov_name)
    if prov is None:
        notes.append(f"provider {prov_name!r} no está en el registry")
        return []

    out: list[tuple[str, str | None]] = []
    for fn_name in ("extract_embeds", "get_embeds", "sources", "servers"):
        fn = getattr(prov, fn_name, None)
        if not callable(fn):
            continue
        try:
            res = fn(target_url)
            if asyncio.iscoroutine(res):
                res = await asyncio.wait_for(res, timeout=timeout)
            got = _as_pairs(res)
            if got:
                notes.append(f"{prov_name}.{fn_name}: {len(got)} embeds")
            out.extend(got)
        except Exception as exc:
            notes.append(f"{prov_name}.{fn_name} falló: {type(exc).__name__}")

    if not out and query:
        try:
            hits = await asyncio.wait_for(prov.search(query), timeout=timeout)
            if hits:
                eps = await asyncio.wait_for(prov.episodes(hits[0].url), timeout=timeout)
                ep = _pick_episode(list(eps or []), episode_number(target_url))
                if ep is None:
                    notes.append(f"{prov_name}: no encontré el episodio pedido en la búsqueda por título")
                else:
                    fn = getattr(prov, "extract_embeds", None)
                    if callable(fn):
                        raw = fn(ep.url)
                        if asyncio.iscoroutine(raw):
                            raw = await asyncio.wait_for(raw, timeout=timeout)
                        out.extend(_as_pairs(raw))
        except Exception as exc:
            notes.append(f"{prov_name}: búsqueda por título falló ({type(exc).__name__})")
    return out


# ---------------------------------------------------------------------------
# Resolver principal
# ---------------------------------------------------------------------------


# Grupos principales (orden = prioridad de la cadena). Solo estos se sondean a fondo en modo rápido.
PRIORITY_GROUPS = (("desu", "jkanime"), ("upnshare", "upns"), ("voe",), ("hls", "m3u8"))
_DEAD_TITLE_RE = re.compile(
    r"not found|404|removed|deleted|eliminad|no existe|unavailable|video hosting|alojamiento de v[ií]deos|file does not exist",
    re.I,
)
_LANDING_BODY_RE = re.compile(r"Mostrar planes|Pruebe gratis|VOE Premium|Show plans|Try for free", re.I)


def priority_group(url: str, label: str = "") -> int | None:
    h = urlparse(url).netloc.lower().split(":")[0] + " " + (label or "").lower()
    for i, keys in enumerate(PRIORITY_GROUPS):
        if any(k in h for k in keys):
            return i
    if detect_kind(url) == "hls":
        return len(PRIORITY_GROUPS) - 1
    return None


def embed_is_dead(orig_url: str, final_url: str, text: str) -> str | None:
    """Detecta embeds que 'cargan' pero son la home/404 del host (p. ej. VOE mostrando su landing)."""
    po, pf = urlparse(orig_url).path.strip("/"), urlparse(final_url).path.strip("/")
    if po and not pf:
        return "redirigió a la portada del host (vídeo borrado o embed rechazado)"
    title = re.search(r"<title[^>]*>(.*?)</title>", text, re.S | re.I)
    if title and _DEAD_TITLE_RE.search(title.group(1)):
        return f"título de página muerta: {title.group(1).strip()[:50]!r}"
    if _LANDING_BODY_RE.search(text) and not re.search(r"<video|\.m3u8|\.mp4|jwplayer|plyr|hls", text, re.I):
        return "es la landing comercial del host, no un reproductor"
    return None


async def resolve_episode_candidates(
    target_url: str,
    registry: Any,
    explicit_provider: str | None = None,
    exhaustive: bool = False,
) -> dict[str, Any]:
    """Resuelve un episodio a candidatos verificados.

    Modo rápido (por defecto): solo sondea los grupos Desu/JKAnime, UPNshare, VOE y HLS, y termina en cuanto
    hay un stream vivo (si es Desu, al instante; si es otro, tras ~1 s de gracia por si llega Desu).
    exhaustive=True: sin topes ni early-exit; conserva streams muertos (lo usa compare_server.py).
    """
    t0 = time.perf_counter()
    host = urlparse(target_url).netloc.lower()
    primary = (explicit_provider or ("jkanime" if "jkanime" in host else "animeav1")).lower()
    secondary = "jkanime" if primary == "animeav1" else "animeav1"
    query = slug_to_query(target_url)

    budget = 45.0 if exhaustive else 9.0
    http_timeout = 10.0 if exhaustive else 4.0
    page_ref = origin_of(target_url)
    loop = asyncio.get_running_loop()

    trace: dict[str, list[str]] = {}
    labels: dict[str, str] = {}
    streams_found: dict[str, dict[str, Any]] = {}
    embeds_found: dict[str, dict[str, Any]] = {}
    embed_streams: dict[str, int] = {}
    notes_global: list[str] = []
    candidates: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    verify_tasks: list[asyncio.Task] = []
    done = asyncio.Event()
    grace_armed = False

    def add_candidate(c: dict[str, Any]) -> None:
        key = c.get("proxy_url") or c.get("url") or ""
        if not key or key in seen_keys:
            return
        seen_keys.add(key)
        candidates.append(c)

    async with httpx.AsyncClient(
        timeout=httpx.Timeout(http_timeout, connect=3.0 if not exhaustive else 5.0), follow_redirects=True
    ) as client:
        verify_sem = asyncio.Semaphore(10)

        async def verify(u: str, info: dict[str, Any]) -> None:
            nonlocal grace_armed
            notes = trace.setdefault(u, [])
            refs = _dedupe(list(info["refs"]) + [target_url, page_ref, None])
            if not exhaustive:
                refs = refs[:4]
            async with verify_sem:
                for ref in refs:
                    pr = await _probe_stream(client, u, ref)
                    if pr["ok"]:
                        kind = pr["kind"] if detect_kind(u) == "auto" else detect_kind(u)
                        notes.append(f"stream vivo con referer={ref or 'ninguno'} ({pr['ms']} ms)")
                        add_candidate({
                            "mode": "stream", "server": info["server"], "url": u,
                            "proxy_url": proxied_url(u, referer=ref), "referer": ref, "kind": kind,
                            "alive": True, "latency_ms": pr["ms"],
                            "score": info["base"] + (10 if info["server"] == "Desu" else 0),
                        })
                        grp = priority_group(u, info["server"])
                        if grp == 0:
                            done.set()
                        elif grp is not None and not grace_armed:
                            grace_armed = True
                            loop.call_later(1.0, done.set)
                        return
                    notes.append(f"referer={ref or 'ninguno'}: {pr['why']}")
            if exhaustive:
                add_candidate({
                    "mode": "stream", "server": info["server"], "url": u,
                    "proxy_url": proxied_url(u, referer=info["refs"][0] if info["refs"] else None),
                    "referer": None, "kind": detect_kind(u), "alive": False, "latency_ms": None,
                    "score": info["base"] - 300,
                })

        def add_stream(u: str, server: str, refs: list[str | None], base: int, src: str) -> None:
            cur = streams_found.get(u)
            if cur is not None and base <= cur["base"]:
                return
            info = {"server": server, "refs": refs, "base": base, "src": src}
            first = cur is None
            streams_found[u] = info
            if first:  # se verifica YA, mientras se siguen sondeando otros embeds
                verify_tasks.append(asyncio.create_task(verify(u, info)))

        reg_a, reg_b, page = await asyncio.gather(
            _registry_embeds(registry, primary, target_url, query, notes_global, 4.0 if not exhaustive else 5.0),
            _registry_embeds(registry, secondary, target_url, query, notes_global, 4.0 if not exhaustive else 5.0),
            _get_page(client, target_url, [page_ref, None], trace.setdefault(target_url, [])),
        )
        page_html = page["body"].decode("utf-8", "replace") if page else ""
        html_streams, html_embeds = extract_urls_from_html(page_html, target_url, labels) if page_html else ([], [])
        for u, lab in reg_a + reg_b:
            if lab:
                labels.setdefault(u, lab)

        raw_embeds: list[str] = []
        seen_raw: set[str] = set()
        for u in [x for x, _ in reg_a] + [x for x, _ in reg_b] + html_embeds:
            if not is_valid_url(u) or is_blocked_host(u) or u in seen_raw:
                continue
            if urlparse(u).netloc.lower().endswith("animeav1.com") and not is_stream_url(u):
                continue
            seen_raw.add(u)
            raw_embeds.append(u)
        # orden: grupo de prioridad (Desu, UPNshare, VOE, HLS), luego score
        raw_embeds.sort(key=lambda e: (priority_group(e, server_label(e, labels)) if priority_group(e, server_label(e, labels)) is not None else 9, -host_score(e)))

        if exhaustive:
            probe_set = list(raw_embeds)
        else:
            probe_set = [e for e in raw_embeds if priority_group(e, server_label(e, labels)) is not None]
            if not probe_set:  # ninguno de los 3 grupos: probamos los primeros para no quedarnos sin nada
                probe_set = raw_embeds[:4]
            skipped = len(raw_embeds) - len(probe_set)
            if skipped > 0:
                notes_global.append(f"modo rápido: {skipped} embeds de otros servidores sin sondear")

        for s in html_streams[: (None if exhaustive else 6)]:
            add_stream(s, server_label(s, labels), [target_url, page_ref, None], 255 if detect_kind(s) == "hls" else 245, "html")

        sem = asyncio.Semaphore(8)
        visited: set[str] = set()

        async def probe_embed(emb: str, depth: int, parent_ref: str | None) -> None:
            if emb in visited or depth > 2:
                return
            visited.add(emb)
            notes = trace.setdefault(emb, [])
            server = server_label(emb, labels)
            refs = [parent_ref, origin_of(parent_ref), origin_of(emb), None]
            if not exhaustive:
                refs = _dedupe([parent_ref, origin_of(emb), None])
            async with sem:
                resp = await _get_page(client, emb, refs, notes, attempts=2 if exhaustive else 1)
            if resp is None:
                embeds_found[emb] = {"server": server, "alive": False, "frame_blocked": False, "ms": None, "depth": depth}
                return
            final = resp["url"]
            text = resp["body"].decode("utf-8", "replace")
            dead = embed_is_dead(emb, final, text)
            if dead:
                notes.append(f"EMBED MUERTO: {dead}")
                embeds_found[final] = {"server": server, "alive": False, "frame_blocked": False, "ms": resp["ms"], "depth": depth}
                return
            blocked = _frame_blocked(resp["headers"])
            embeds_found[final] = {"server": server, "alive": True, "frame_blocked": blocked, "ms": resp["ms"], "depth": depth}
            if blocked:
                notes.append("cabeceras prohíben iframe (X-Frame-Options/CSP): NO se descarta, se extraen sus streams igual")

            s_list, e_list = extract_urls_from_html(text, final, labels, deep=True)
            scripts = [urljoin(final, m) for m in re.findall(r"""<script[^>]+\bsrc=["']([^"']+)""", text, flags=re.I)]
            scripts = [u for u in scripts if urlparse(u).netloc == urlparse(final).netloc and not _SKIP_SCRIPT_RE.search(u)][:3]
            if scripts:
                async def fetch_js(u: str) -> None:
                    async with sem:
                        jr = await _get(client, u, final, max_bytes=600_000)
                    if jr["status"] and jr["status"] < 400:
                        s2, e2 = extract_urls_from_html(jr["body"].decode("utf-8", "replace"), final, labels, deep=True)
                        s_list.extend(x for x in s2 if x not in s_list)
                        e_list.extend(x for x in e2 if x not in e_list)
                        notes.append(f"script {urlparse(u).path.rsplit('/', 1)[-1]}: {len(s2)} streams")

                await asyncio.gather(*(fetch_js(u) for u in scripts))

            notes.append(f"{len(s_list)} streams y {len(e_list)} embeds anidados")
            if not s_list and not e_list:
                title = re.search(r"<title[^>]*>(.*?)</title>", text, re.S | re.I)
                snippet = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", text))[:140]
                notes.append(f"página sin nada extraíble; title={(title.group(1).strip()[:60] if title else '?')!r}; texto={snippet!r}")

            embed_streams[emb] = embed_streams.get(emb, 0) + len(s_list)
            for s in s_list[: (None if exhaustive else 6)]:
                add_stream(s, server, [final, origin_of(final), target_url, page_ref, None], 235 if detect_kind(s) == "hls" else 215, "embed")

            nested = [n for n in e_list if n not in visited][:4]
            if nested:
                for n in nested:
                    labels.setdefault(n, server)
                await asyncio.gather(*(probe_embed(n, depth + 1, final) for n in nested))

        async def probes() -> None:
            await asyncio.gather(*(probe_embed(e, 0, target_url) for e in probe_set))
            if exhaustive:
                return
            # Segunda oleada: si los servidores principales no dieron ningún stream vivo, probamos el resto.
            pend_v = [t for t in verify_tasks if not t.done()]
            if pend_v:
                await asyncio.wait(pend_v, timeout=2.0)
            if not any(c["mode"] == "stream" for c in candidates):
                rest = [e for e in raw_embeds if e not in visited][:6]
                if rest:
                    notes_global.append(f"principales sin stream vivo: probando {len(rest)} servidores más")
                    await asyncio.gather(*(probe_embed(e, 0, target_url) for e in rest))

        main = asyncio.create_task(probes())
        waiter = asyncio.create_task(done.wait())
        await asyncio.wait({main, waiter}, timeout=budget, return_when=asyncio.FIRST_COMPLETED)
        if not main.done():
            notes_global.append("detección cortada: " + ("ya había stream vivo" if done.is_set() else "presupuesto de tiempo agotado"))
        for t in (main, waiter):
            if not t.done():
                t.cancel()
        await asyncio.gather(main, waiter, return_exceptions=True)

        # yt-dlp solo si aún no hay ningún stream vivo (es lento)
        if shutil.which("yt-dlp") and not any(c["mode"] == "stream" for c in candidates):
            pending = [e for e in probe_set if embed_streams.get(e, 0) == 0 and embeds_found.get(e, {}).get("alive", True)]
            pending = pending[: (10 if exhaustive else 2)]
            if pending:
                tmo = 25 if exhaustive else 6
                jobs = [loop.run_in_executor(None, _yt_dlp_extract, e, target_url, tmo) for e in pending]
                for emb, res in zip(pending, await asyncio.gather(*jobs, return_exceptions=True)):
                    if isinstance(res, dict) and res.get("url"):
                        u = res["url"]
                        trace.setdefault(emb, []).append("yt-dlp: stream encontrado")
                        add_stream(u, server_label(emb, labels), [res.get("referer"), target_url, None], 240 if detect_kind(u) == "hls" else 230, "yt-dlp")
                    else:
                        trace.setdefault(emb, []).append("yt-dlp: nada")

        # verificaciones pendientes: pocos segundos como máximo
        pend = [t for t in verify_tasks if not t.done()]
        if pend:
            await asyncio.wait(pend, timeout=45 if exhaustive else 2.5)
            for t in pend:
                if not t.done():
                    t.cancel()
            await asyncio.gather(*pend, return_exceptions=True)

        # embeds (fallback para iframe). Los muertos NO entran en la cadena.
        for u, info in embeds_found.items():
            score = host_score(u) + 20 - (60 if info["frame_blocked"] else 0) - (100 if not info["alive"] else 0)
            add_candidate({
                "mode": "embed", "server": info["server"], "url": u,
                "alive": info["alive"], "latency_ms": info["ms"], "frame_blocked": info["frame_blocked"], "score": score,
            })
        for emb in raw_embeds[:8]:
            if emb in trace and any("EMBED MUERTO" in n for n in trace[emb]):
                continue
            add_candidate({
                "mode": "embed", "server": server_label(emb, labels), "url": emb,
                "alive": None, "latency_ms": None, "score": host_score(emb),
            })

    candidates.sort(key=lambda c: c.get("score", 0), reverse=True)

    def chain_key(c: dict[str, Any]) -> tuple:
        g = priority_group(c["url"], str(c.get("server", "")))
        return (g if g is not None else 9, 0 if c["mode"] == "stream" else 1, -c.get("score", 0))

    dead_urls = {u for u, n in trace.items() if any("EMBED MUERTO" in x for x in n)}
    chain = sorted(
        (c for c in candidates if c.get("alive") is not False and c["url"] not in dead_urls),
        key=chain_key,
    )
    best = chain[0] if chain else (candidates[0] if candidates else None)

    return {
        "ok": bool(chain),
        "providers_checked": [primary, secondary],
        "best": best,
        "chain": chain,
        "candidates": candidates,
        "debug": {
            "html_loaded": bool(page_html),
            "registry_a": len(reg_a),
            "registry_b": len(reg_b),
            "html_streams": len(html_streams),
            "raw_embeds": len(raw_embeds),
            "final_candidates": len(candidates),
            "elapsed_ms": int((time.perf_counter() - t0) * 1000),
            "notes": notes_global,
            "trace": trace,
        },
    }