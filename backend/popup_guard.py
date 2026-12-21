"""popup_guard.py - anti-popups para embeds de terceros.

Capas, de la más fiable a la menos:

1. Stream directo (resolver.py + /api/proxy): se reproduce en TU reproductor, no corre JS ajeno -> 0 anuncios.
2. Embed "guardado" (/api/embed): el backend descarga el embed, neutraliza sus anuncios y le inyecta un
   escudo ANTES de cualquier script suyo. Se sirve con `Content-Security-Policy: sandbox ...`, asi que el
   navegador bloquea popups y navegacion del top aunque el escudo fallara. El escudo hace que
   window.open() "funcione" (devuelve una ventana fantasma) para que el host no detecte el bloqueo.
3. Embed crudo con <iframe sandbox>: ultimo recurso. El bloqueo es del navegador, pero window.open()
   devuelve null y algunos hosts lo detectan y se niegan a reproducir.

Este modulo no importa resolver.py (evita ciclos). La parte de sanitizado es pura (sin red);
httpx / fastapi solo se importan dentro de register_embed_route().
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import html as html_lib
import ipaddress
import json
import os
import re
import secrets
from urllib.parse import quote, urljoin, urlparse

# ---------------------------------------------------------------------------
# Filtro de anuncios (hosts + patrones fuertes). Ampliable: es una lista viva.
# ---------------------------------------------------------------------------

AD_HOSTS = (
    "doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google",
    "popads.net", "popcash.net", "propellerads.com", "adsterra.com", "highperformanceformat.com",
    "effectivegatecpm.com", "profitableratecpm.com", "exoclick.com", "exosrv.com", "realsrv.com",
    "juicyads.com", "trafficjunky.com", "clickadu.com", "hilltopads.net", "monetag.com",
    "onclickads.net", "adcash.com", "richads.com", "a-ads.com", "admaven.com", "mgid.com",
    "tsyndicate.com", "adskeeper.com", "trafficstars.com", "zilla-networks.com",
)
_STRONG_AD_RE = re.compile(r"pop(?:under|unders|ads|cash)|adsterra|exoclick|clickadu|juicyads|propellerads|hilltopads|onclickads", re.I)
_AD_CODE_RE = re.compile("|".join(re.escape(h) for h in AD_HOSTS) + "|" + _STRONG_AD_RE.pattern, re.I)


def is_ad_url(url: str) -> bool:
    """True si la URL es de una red publicitaria conocida o huele a popunder."""
    host = urlparse(url if "//" in url else "//" + url).netloc.lower()
    return any(h in host for h in AD_HOSTS) or bool(_STRONG_AD_RE.search(url))


# ---------------------------------------------------------------------------
# Sandbox y URLs firmadas
# ---------------------------------------------------------------------------

# Embed servido por /api/embed: sin allow-same-origin (origen opaco) para que su JS no toque tu app.
SANDBOX_GUARDED = "allow-scripts allow-forms allow-presentation"
# Embed crudo: allow-same-origin se refiere al origen DEL HOST (no al tuyo), necesario para su storage.
SANDBOX_RAW = "allow-scripts allow-same-origin allow-forms allow-presentation"

# Origen DEDICADO para /api/embed (p. ej. https://embed.tudominio.com, o http://127.0.0.1:8001 si tu app va en
# localhost). Con él el embed se sirve SIN sandbox (hosts como VOE/UPNshare se niegan a reproducir en un iframe
# con sandbox) sin que su JS pueda tocar tus cookies/APIs, porque vive en otro origen.
# Sin EMBED_ORIGIN se mantiene el modo estricto (CSP sandbox), que es el unico seguro en el mismo origen.
EMBED_ORIGIN = (os.environ.get("EMBED_ORIGIN") or "").rstrip("/")
STRICT = not EMBED_ORIGIN or os.environ.get("EMBED_GUARD_STRICT") == "1"

# La clave debe ser la MISMA en la app principal y en el servidor de embeds (y entre workers).
if EMBED_ORIGIN and not os.environ.get("EMBED_GUARD_SECRET"):
    raise RuntimeError("Define EMBED_GUARD_SECRET (igual en la app y en el servidor de embeds) junto a EMBED_ORIGIN")
_SECRET = (os.environ.get("EMBED_GUARD_SECRET") or secrets.token_hex(16)).encode()


def _sig(url: str, referer: str | None) -> str:
    return hmac.new(_SECRET, f"{url}\n{referer or ''}".encode(), hashlib.sha256).hexdigest()[:24]


def guard_url(url: str, referer: str | None = None) -> str:
    out = f"{EMBED_ORIGIN}/api/embed?url={quote(url, safe='')}"
    if referer:
        out += f"&referer={quote(referer, safe='')}"
    return out + f"&sig={_sig(url, referer)}"


def verify_sig(url: str, referer: str | None, sig: str | None) -> bool:
    return hmac.compare_digest(_sig(url, referer), sig or "")


def embed_guard_fields(url: str, referer: str | None = None) -> dict[str, str]:
    """Campos extra para los candidatos mode='embed' del resolver."""
    return {
        "guard_url": guard_url(url, referer),
        "guard_sandbox": SANDBOX_GUARDED if STRICT else "",  # "" = el iframe NO lleva atributo sandbox
        "raw_sandbox": SANDBOX_RAW,  # solo para el embed crudo; VOE/UPNshare lo rechazan
    }


# ---------------------------------------------------------------------------
# Escudo JS (se ejecuta dentro del embed, antes que cualquier script del host)
# ---------------------------------------------------------------------------

_SHIM_JS = r"""
(function () {
  'use strict';
  var W = window, D = document, noop = function () {};
  var PAGE_HOST = __PAGE_HOST__ || location.hostname, AD = new RegExp(__AD_RE__, 'i'), OVERLAYS = __OVERLAYS__, STRICT_NAV = __STRICT_NAV__, count = 0;

  function say(t, d) { try { if (W.parent !== W) W.parent.postMessage({ pg: t, d: d || null }, '*'); } catch (e) {} }
  function native(fn, name) {
    try { Object.defineProperty(fn, 'toString', { value: function () { return 'function ' + name + '() { [native code] }'; } }); } catch (e) {}
    return fn;
  }
  function blocked(kind, url) { count++; say('blocked', { kind: kind, url: String(url || '').slice(0, 200), n: count }); }
  function site(h) { return String(h || '').toLowerCase().split('.').slice(-2).join('.'); }
  function abs(u) { try { return new URL(u, D.baseURI); } catch (e) { return null; } }
  function sameSite(u) { var a = abs(u); return !!a && site(a.hostname) === site(PAGE_HOST); }

  /* 1) window.open: no abre nada, pero devuelve una ventana "fantasma" para que no detecten el bloqueo */
  function ghost(url) {
    var closed = false, href = String(url || '');
    var loc = { href: href, assign: noop, replace: noop, reload: noop, toString: function () { return href; } };
    var doc = new Proxy({}, {
      get: function (_, k) {
        if (k === 'body' || k === 'head' || k === 'documentElement') return doc;
        return (typeof k === 'symbol' || k === 'then') ? undefined : noop;
      },
      set: function () { return true; }
    });
    return new Proxy({}, {
      get: function (_, k) {
        if (k === 'closed') return closed;
        if (k === 'close') return function () { closed = true; };
        if (k === 'location') return loc;
        if (k === 'document') return doc;
        if (k === 'opener') return null;
        return (typeof k === 'symbol' || k === 'then') ? undefined : noop;
      },
      set: function () { return true; }
    });
  }
  var fakeOpen = native(function open(url) { blocked('open', url); return ghost(url); }, 'open');
  try { Object.defineProperty(W, 'open', { value: fakeOpen, writable: false, configurable: false }); }
  catch (e) { try { W.open = fakeOpen; } catch (e2) {} }

  /* 2) enlaces y formularios que abren pestanas nuevas */
  function hostile(a) {
    if (!a || !a.href) return false;
    var t = (a.target || '').toLowerCase();
    return t === '_blank' || t === '_top' || t === '_parent' || t === '_new' || (!sameSite(a.href) && AD.test(a.href));
  }
  D.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a') : null;
    if (a && hostile(a)) { e.preventDefault(); blocked('link', a.href); }
  }, true);
  try {
    var oc = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = native(function click() {
      if (hostile(this)) { blocked('link', this.href); return; }
      return oc.apply(this, arguments);
    }, 'click');
    var os = HTMLFormElement.prototype.submit;
    HTMLFormElement.prototype.submit = native(function submit() {
      if (/^_(blank|top|parent|new)$/i.test(this.target || '')) { blocked('form', this.action); return; }
      return os.apply(this, arguments);
    }, 'submit');
  } catch (e) {}

  /* 3) redirecciones del propio iframe hacia anuncios (Navigation API: Chromium) */
  try {
    if (W.navigation && W.navigation.addEventListener) {
      W.navigation.addEventListener('navigate', function (e) {
        if (!e.cancelable || e.destination.sameDocument || e.navigationType === 'reload' || e.navigationType === 'traverse') return;
        var u = e.destination.url;
        if (AD.test(u) || (STRICT_NAV && !sameSite(u))) { e.preventDefault(); blocked('navigate', u); }
      });
    }
  } catch (e) {}

  /* 4) anti-detector: cebos tipicos y storage/cookies en memoria si el sandbox los bloquea */
  try { W.adsbygoogle = W.adsbygoogle || { push: noop, loaded: true }; W.canRunAds = true; } catch (e) {}
  function mem() {
    var d = {};
    return {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(d, k) ? d[k] : null; },
      setItem: function (k, v) { d[k] = String(v); },
      removeItem: function (k) { delete d[k]; },
      clear: function () { d = {}; },
      key: function (i) { return Object.keys(d)[i] || null; },
      get length() { return Object.keys(d).length; }
    };
  }
  ['localStorage', 'sessionStorage'].forEach(function (n) {
    try { void W[n]; W[n].getItem('_pg'); }
    catch (e) { try { Object.defineProperty(W, n, { value: mem(), configurable: true }); } catch (e2) {} }
  });
  try { void D.cookie; } catch (e) {
    var jar = {};
    try {
      Object.defineProperty(D, 'cookie', {
        configurable: true,
        get: function () { return Object.keys(jar).map(function (k) { return k + '=' + jar[k]; }).join('; '); },
        set: function (s) { var p = String(s).split(';')[0], i = p.indexOf('='); if (i > 0) jar[p.slice(0, i).trim()] = p.slice(i + 1); }
      });
    } catch (e2) {}
  }

  /* 5) capas transparentes de pantalla completa que los anuncios anaden para "robar" el primer clic */
  if (OVERLAYS && W.MutationObserver) {
    var bad = function (el) {
      if (!el || el.nodeType !== 1 || !/^(DIV|A|SPAN|INS|SECTION)$/.test(el.tagName)) return false;
      if (el.childElementCount || (el.textContent || '').trim()) return false;
      var cs = W.getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'absolute') return false;
      var r = el.getBoundingClientRect();
      if (r.width < W.innerWidth * 0.8 || r.height < W.innerHeight * 0.8) return false;
      var clear = parseFloat(cs.opacity) < 0.05 || cs.backgroundColor === 'transparent' || /,\s*0\)$/.test(cs.backgroundColor);
      return clear && (parseInt(cs.zIndex, 10) || 0) >= 100;
    };
    new MutationObserver(function (ms) {
      ms.forEach(function (m) {
        m.addedNodes.forEach(function (n) {
          setTimeout(function () { if (bad(n)) { n.remove(); blocked('overlay', ''); } }, 60);
        });
      });
    }).observe(D.documentElement, { childList: true, subtree: true });
  }

  say('ready');
})();
"""


def render_shim(page_url: str, overlays: bool = True, strict_nav: bool = True) -> str:
    host = json.dumps(urlparse(page_url).hostname or "").replace("<", "\\u003c")
    ad_re = json.dumps(_AD_CODE_RE.pattern).replace("<", "\\u003c")
    return _SHIM_JS.replace("__PAGE_HOST__", host).replace("__AD_RE__", ad_re).replace("__OVERLAYS__", "true" if overlays else "false").replace("__STRICT_NAV__", "true" if strict_nav else "false")


# ---------------------------------------------------------------------------
# Sanitizado del HTML del embed
# ---------------------------------------------------------------------------

_SCRIPT_RE = re.compile(r"<script\b([^>]*)>(.*?)</script\s*>", re.I | re.S)
_IFRAME_RE = re.compile(r"<iframe\b[^>]*>", re.I)
_SRC_RE = re.compile(r"""(?<![\w-])src\s*=\s*(["']?)([^"'\s>]*)\1""", re.I)
_HREF_RE = re.compile(r"""(?<![\w-])href\s*=\s*(["']?)([^"'\s>]*)\1""", re.I)
_BASE_RE = re.compile(r"<base\b[^>]*>", re.I)
_TARGET_RE = re.compile(r"""\s+target\s*=\s*(?:"_(?:blank|top|parent|new)"|'_(?:blank|top|parent|new)'|_(?:blank|top|parent|new))""", re.I)
_HEAD_RE = re.compile(r"<head\b[^>]*>", re.I)
_HTML_RE = re.compile(r"<html\b[^>]*>", re.I)
_DOCTYPE_RE = re.compile(r"^\s*<!doctype[^>]*>", re.I)

# Un <script src="data:..."> vacio SI dispara 'load' (un src bloqueado dispararia 'error' y delataria el bloqueo).
_EMPTY_SCRIPT_SRC = "data:text/javascript;charset=utf-8,%2F%2Fblocked"


def _inject_top(doc: str, block: str) -> str:
    for rx in (_HEAD_RE, _HTML_RE, _DOCTYPE_RE):
        m = rx.search(doc)
        if m:
            return doc[: m.end()] + block + doc[m.end():]
    return block + doc


def sanitize_embed_html(doc: str, final_url: str, *, overlays: bool = True) -> tuple[str, dict[str, int]]:
    """Neutraliza anuncios del HTML y le inyecta <base> + escudo. Devuelve (html, estadisticas)."""
    stats = {"scripts": 0, "iframes": 0}

    def fix_script(m: re.Match) -> str:
        attrs, body = m.group(1), m.group(2)
        src = _SRC_RE.search(attrs)
        if src:
            if not is_ad_url(src.group(2)):
                return m.group(0)
            stats["scripts"] += 1
            return "<script" + _SRC_RE.sub(f'src="{_EMPTY_SCRIPT_SRC}"', attrs, count=1) + "></script>"
        if body and _AD_CODE_RE.search(body):
            stats["scripts"] += 1
            return f"<script{attrs}>/*blocked*/</script>"
        return m.group(0)

    def fix_iframe(m: re.Match) -> str:
        tag = m.group(0)
        src = _SRC_RE.search(tag)
        if src and is_ad_url(src.group(2)):
            stats["iframes"] += 1
            return _SRC_RE.sub('src="about:blank"', tag, count=1)
        return tag

    doc = _SCRIPT_RE.sub(fix_script, doc)
    doc = _IFRAME_RE.sub(fix_iframe, doc)
    doc = _TARGET_RE.sub("", doc)

    base_href = final_url
    old_base = _BASE_RE.search(doc)
    if old_base:
        h = _HREF_RE.search(old_base.group(0))
        if h:
            base_href = urljoin(final_url, h.group(2))
        doc = _BASE_RE.sub("", doc)

    block = (
        '<meta charset="utf-8">'
        f'<base href="{html_lib.escape(base_href, quote=True)}">'
        f"<script>{render_shim(final_url, overlays)}</script>"
    )
    return _inject_top(doc, block), stats


# ---------------------------------------------------------------------------
# Ruta /api/embed (FastAPI / Starlette)
# ---------------------------------------------------------------------------

_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)


async def _is_public_host(url: str) -> bool:
    """Anti-SSRF: solo hosts que resuelven a IPs publicas."""
    host = urlparse(url).hostname
    if not host or urlparse(url).scheme not in ("http", "https"):
        return False
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(host, None)
    except OSError:
        return False
    try:
        return bool(infos) and all(ipaddress.ip_address(i[4][0].split("%")[0]).is_global for i in infos)
    except ValueError:
        return False


def _origin(url: str | None) -> str | None:
    p = urlparse(url or "")
    return f"{p.scheme}://{p.netloc}/" if p.scheme and p.netloc else None


async def _fetch_html(url: str, referers: list[str | None], max_bytes: int = 2_000_000, max_hops: int = 4):
    """GET con varios referers y redirecciones manuales (cada salto se valida). -> (url_final, texto) | None"""
    import httpx

    async with httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=5.0), follow_redirects=False) as client:
        for ref in dict.fromkeys(referers):
            cur = url
            for _ in range(max_hops + 1):
                if is_ad_url(cur) or not await _is_public_host(cur):
                    break
                headers = {"User-Agent": _UA, "Accept": "text/html,*/*;q=0.8", "Accept-Language": "es-ES,es;q=0.9,en;q=0.8"}
                if ref:
                    headers["Referer"] = ref
                try:
                    async with client.stream("GET", cur, headers=headers) as r:
                        loc = r.headers.get("location")
                        if r.status_code in (301, 302, 303, 307, 308) and loc:
                            cur = urljoin(str(r.url), loc)
                            continue
                        if r.status_code >= 400 or "html" not in (r.headers.get("content-type") or "").lower():
                            break
                        buf, size = [], 0
                        async for chunk in r.aiter_bytes():
                            buf.append(chunk)
                            size += len(chunk)
                            if size >= max_bytes:
                                break
                        m = re.search(r"charset=([\w-]+)", r.headers.get("content-type") or "", re.I)
                        try:
                            text = b"".join(buf).decode(m.group(1) if m else "utf-8", "replace")
                        except LookupError:
                            text = b"".join(buf).decode("utf-8", "replace")
                        return str(r.url), text
                except httpx.HTTPError:
                    break
    return None


def register_embed_route(app, path: str = "/api/embed", *, overlays: bool = True) -> None:
    """Registra GET /api/embed?url=&referer=&sig= en una app FastAPI/Starlette."""
    from fastapi import Query
    from fastapi.responses import Response

    @app.get(path)
    async def embed_guard(url: str = Query(...), referer: str | None = Query(None), sig: str = Query("")):
        if not verify_sig(url, referer, sig):
            return Response("firma invalida", status_code=403)
        got = await _fetch_html(url, [referer, _origin(referer), _origin(url), None])
        if got is None:
            return Response("no se pudo cargar el embed", status_code=502)
        final_url, text = got
        out, stats = sanitize_embed_html(text, final_url, overlays=overlays)
        headers = {
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Cache-Control": "no-store",
            "X-Guard-Stripped": f"scripts={stats['scripts']};iframes={stats['iframes']}",
        }
        if STRICT:  # el navegador lo aplica aunque el escudo fallara: sin popups, sin navegar el top, origen opaco
            headers["Content-Security-Policy"] = f"sandbox {SANDBOX_GUARDED}"
        return Response(out.encode("utf-8"), media_type="text/html; charset=utf-8", headers=headers)


def create_embed_app():
    """App minima que solo sirve /api/embed. Ejecutala en el origen dedicado (EMBED_ORIGIN)."""
    from fastapi import FastAPI

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    register_embed_route(app)
    return app


if __name__ == "__main__":
    # EMBED_GUARD_SECRET=... EMBED_ORIGIN=http://127.0.0.1:8001 python popup_guard.py --port 8001
    import argparse

    import uvicorn

    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8001)
    a = ap.parse_args()
    uvicorn.run(create_embed_app(), host=a.host, port=a.port)
