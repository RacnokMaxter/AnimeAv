"""desktop_adblock.py - bloqueo de anuncios NATIVO para la app de escritorio (pywebview + WebView2, Windows).

Por que no una extension: WebView2/pywebview no cargan extensiones de navegador. Esto es el equivalente, y mejor:
corre FUERA del JavaScript de la pagina, asi que el host no ve "un bloqueador" (no hay sandbox, ni elementos
raros, ni peticiones que fallen por error de red: se responde un 403 limpio).

Que hace:
  1. Red: corta las peticiones a redes publicitarias (lista incluida + listas publicas descargables).
  2. Popups: deniega TODAS las ventanas nuevas. (pywebview por defecto las manda al navegador del sistema.)
  3. Navegacion: cancela que un iframe, o el frame principal, salte a un anuncio.
  4. Escudo JS (popup_guard): se inyecta en TODOS los frames, tambien los de otros dominios, antes de sus
     scripts. window.open() devuelve una ventana fantasma para que no detecten el bloqueo.

Uso (antes de webview.start()):

    import webview, desktop_adblock
    APP = "http://127.0.0.1:8000"
    window = webview.create_window("Mi app", APP)
    desktop_adblock.install(window, APP)
    webview.start()

Si tu propia interfaz necesita abrir un enlace externo (target=_blank), ya no funciona (se deniega todo):
expon una funcion con window.expose / js_api que haga webbrowser.open(url).
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sys
import tempfile
import threading
import time
from collections import Counter
from urllib.parse import urlsplit

try:  # popup_guard.py vive junto a este archivo
    from .popup_guard import AD_HOSTS, is_ad_url, render_shim
except ImportError:
    from popup_guard import AD_HOSTS, is_ad_url, render_shim

log = logging.getLogger("adblock")

# Listas publicas de dominios de anuncios (formato hosts / ABP "||dominio^"). Se descargan en segundo plano y se
# guardan en cache; si no hay red se usa la cache y, en su defecto, solo la lista incluida (popup_guard.AD_HOSTS).
DEFAULT_LISTS = (
    "https://pgl.yoyo.org/adservers/serverlist.php?hostformat=hosts&showintro=0&mimetype=plaintext",
    "https://adguardteam.github.io/AdGuardSDNSFilter/Filters/filter.txt",
)


# ---------------------------------------------------------------------------
# Motor de filtrado (puro Python, sin dependencias de Windows)
# ---------------------------------------------------------------------------

_DOMAIN_RE = re.compile(r"^(?=.{4,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]{0,62}$")
_HOSTS_IPS = {"0.0.0.0", "127.0.0.1", "::1", "::"}
_IGNORE = {"localhost", "localhost.localdomain", "local", "broadcasthost", "ip6-localhost", "ip6-loopback"}
# Opciones ABP que NO restringen el bloqueo a un tipo concreto de recurso (las demas se ignoran: sobre-bloquearian).
_ABP_OPTS_OK = {"third-party", "3p", "all", "popup", "document", "subdocument", "important"}


def parse_list(text: str) -> set[str]:
    """Extrae dominios de una lista en formato hosts, ABP (||dominio^) o un dominio por linea."""
    out: set[str] = set()
    for raw in text.splitlines():
        line = raw.split(" #", 1)[0].strip().lower()
        if not line or line[0] in "!#[" or line.startswith("@@") or "##" in line or "#@#" in line or "#?#" in line:
            continue
        host = None
        if line.startswith("||"):
            body, _, opts = line[2:].partition("$")
            if opts and not all(o in _ABP_OPTS_OK for o in opts.split(",")):
                continue
            body = body.rstrip("^")
            if any(c in body for c in "/*?:|^"):
                continue
            host = body
        else:
            parts = line.split()
            if len(parts) >= 2 and parts[0] in _HOSTS_IPS:
                host = parts[1]
            elif len(parts) == 1:
                host = parts[0]
        if host and host not in _IGNORE and _DOMAIN_RE.match(host):
            out.add(host)
    return out


class AdBlocker:
    """Decide si una URL es publicidad. Coincide por dominio y subdominios (a.b.ads.com -> ads.com)."""

    def __init__(self, allow: tuple[str, ...] = ()):
        self.hosts: set[str] = {h.lower() for h in AD_HOSTS if "." in h}
        self.allow: set[str] = {a.lower().lstrip(".") for a in allow}
        self.stats: Counter[str] = Counter()

    @staticmethod
    def _suffixes(host: str):
        parts = host.split(".")
        for i in range(len(parts) - 1):
            yield ".".join(parts[i:])

    def load(self, text: str) -> int:
        new = parse_list(text)
        self.hosts |= new
        return len(new)

    def is_blocked(self, url: str) -> bool:
        try:
            p = urlsplit(url)
        except ValueError:
            return False
        if p.scheme not in ("http", "https", "ws", "wss"):
            return False
        host = (p.hostname or "").lower()
        if not host:
            return False
        suffixes = list(self._suffixes(host))
        if any(s in self.allow for s in suffixes):
            return False
        return any(s in self.hosts for s in suffixes) or is_ad_url(url)


def _cache_path(cache_dir: str, url: str) -> str:
    return os.path.join(cache_dir, hashlib.sha1(url.encode()).hexdigest()[:16] + ".txt")


def refresh_lists(engine: AdBlocker, urls=DEFAULT_LISTS, cache_dir: str | None = None, max_age_h: float = 72) -> None:
    """Carga YA las listas en cache (sin red) y descarga en segundo plano las que falten o esten viejas."""
    cache_dir = cache_dir or os.path.join(os.environ.get("LOCALAPPDATA") or tempfile.gettempdir(), "adblock_cache")
    os.makedirs(cache_dir, exist_ok=True)
    stale: list[str] = []
    for url in urls:
        path = _cache_path(cache_dir, url)
        if os.path.exists(path):
            with open(path, encoding="utf-8", errors="ignore") as f:
                log.info("lista en cache %s: %d dominios", url[:50], engine.load(f.read()))
            if time.time() - os.path.getmtime(path) < max_age_h * 3600:
                continue
        stale.append(url)

    def download() -> None:
        import urllib.request

        for url in stale:
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 adblock-list-updater"})
                with urllib.request.urlopen(req, timeout=20) as r:
                    text = r.read(25_000_000).decode("utf-8", "ignore")
                with open(_cache_path(cache_dir, url), "w", encoding="utf-8") as f:
                    f.write(text)
                log.info("lista descargada %s: %d dominios", url[:50], engine.load(text))
            except Exception as exc:  # sin red: se queda con la cache / la lista incluida
                log.warning("no se pudo descargar %s: %s", url[:50], type(exc).__name__)

    if stale:
        threading.Thread(target=download, name="adblock-lists", daemon=True).start()


# ---------------------------------------------------------------------------
# Manejadores de eventos de WebView2 (fabricas puras: se pueden probar sin Windows)
# ---------------------------------------------------------------------------


def make_request_handler(engine: AdBlocker, app_origin: str, create_response):
    def handler(sender, args):
        try:
            uri = str(args.Request.Uri)
            if uri.startswith(app_origin) or not engine.is_blocked(uri):
                return
            engine.stats["requests"] += 1
            log.debug("bloqueado: %s", uri[:120])
            resp = create_response()
            try:
                args.Response = resp
            except Exception:
                args.set_Response(resp)
        except Exception:
            log.exception("error en WebResourceRequested")

    return handler


def make_frame_nav_handler(engine: AdBlocker):
    def handler(sender, args):
        try:
            if engine.is_blocked(str(args.Uri)):
                args.Cancel = True
                engine.stats["frame_navigations"] += 1
        except Exception:
            log.exception("error en FrameNavigationStarting")

    return handler


def make_main_nav_handler(engine: AdBlocker, allowed_origins: set[str]):
    allowed = {o.rstrip("/").lower() for o in allowed_origins}

    def handler(sender, args):
        try:
            p = urlsplit(str(args.Uri))
            if p.scheme not in ("http", "https"):
                return  # about:, data:, blob:... (pywebview usa estos para load_html)
            if f"{p.scheme}://{p.netloc}".lower() not in allowed:
                args.Cancel = True
                engine.stats["main_navigations"] += 1
                log.debug("navegacion del frame principal cancelada: %s", str(args.Uri)[:120])
        except Exception:
            log.exception("error en NavigationStarting")

    return handler


def build_script(app_origin: str) -> str:
    """Script que WebView2 ejecuta al crear CADA documento de CADA frame, antes que sus scripts."""
    shim = render_shim("", overlays=True, strict_nav=False)  # el host se toma en runtime: location.hostname
    return (
        "(function(){try{if(location.origin===%s){window.__adblockNative=true;return;}}catch(e){}\n%s\n})();"
        % (json.dumps(app_origin.rstrip("/")), shim)
    )


# ---------------------------------------------------------------------------
# Instalacion en pywebview (solo Windows + renderer EdgeChromium/WebView2)
# ---------------------------------------------------------------------------

_ENGINE: AdBlocker | None = None


def patch_pywebview() -> bool:
    """Sustituye el manejador de ventanas nuevas de pywebview (que las abre en el navegador del sistema).
    Debe ejecutarse ANTES de webview.start()."""
    if sys.platform != "win32":
        return False
    try:
        from webview.platforms import edgechromium as edge
    except Exception as exc:
        log.warning("no pude importar el backend EdgeChromium de pywebview: %s", exc)
        return False
    if getattr(edge.EdgeChrome, "_adblock_patched", False):
        return True

    def deny_new_window(self, sender, args):
        args.set_Handled(True)
        if _ENGINE is not None:
            _ENGINE.stats["popups"] += 1
        log.debug("ventana nueva denegada: %s", str(args.get_Uri())[:120])

    edge.EdgeChrome.on_new_window_request = deny_new_window
    edge.EdgeChrome._adblock_patched = True
    return True


def install(
    window,
    app_origin: str,
    *,
    engine: AdBlocker | None = None,
    lists=DEFAULT_LISTS,
    cache_dir: str | None = None,
    lock_main_frame: bool = True,
    allow: tuple[str, ...] = (),
) -> AdBlocker:
    """Activa el bloqueo. Llamar ANTES de webview.start()."""
    global _ENGINE
    engine = engine or AdBlocker(allow=allow)
    _ENGINE = engine
    app_origin = app_origin.rstrip("/")
    if sys.platform != "win32":
        return engine

    folder = os.path.join(os.environ.get("LOCALAPPDATA") or tempfile.gettempdir(), "AnimeAv")
    os.makedirs(folder, exist_ok=True)
    if not log.handlers:  # registro para comprobar que el bloqueador arranco
        handler = logging.FileHandler(os.path.join(folder, "adblock.log"), encoding="utf-8")
        handler.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
        log.addHandler(handler)
        log.setLevel(logging.INFO)

    if lists:
        refresh_lists(engine, lists, cache_dir)
    if not patch_pywebview():
        log.warning("NO ACTIVO: no se pudo enganchar pywebview")
        return engine

    from webview.platforms import edgechromium as edge

    original_ready = edge.EdgeChrome.on_webview_ready

    def on_fullscreen(sender, args) -> None:
        # pywebview no atiende este evento: sin esto el video no llena el monitor
        try:
            form = window.native
            wanted = bool(sender.ContainsFullScreenElement)
            log.info("PANTALLA COMPLETA pedida=%s ventana=%s", wanted, form.is_fullscreen)
            if wanted != form.is_fullscreen:
                window.toggle_fullscreen()
                if not wanted:
                    form.WindowState = form.old_state  # vuelve a maximizada si lo estaba
        except Exception:
            log.exception("error al cambiar a pantalla completa")

    def wire(core, wv) -> None:
        from Microsoft.Web.WebView2.Core import CoreWebView2WebResourceContext as Ctx

        try:  # incluye las peticiones de iframes de otros dominios
            from Microsoft.Web.WebView2.Core import CoreWebView2WebResourceRequestSourceKinds as Kinds

            core.AddWebResourceRequestedFilter("*", Ctx.All, Kinds.All)
        except Exception:
            core.AddWebResourceRequestedFilter("*", Ctx.All)
        # respuesta 200 vacia: el reproductor no ve un error de carga
        core.WebResourceRequested += make_request_handler(
            engine,
            app_origin,
            lambda: core.Environment.CreateWebResourceResponse(None, 200, "OK", "Access-Control-Allow-Origin: *"),
        )
        core.ContainsFullScreenElementChanged += on_fullscreen
        core.FrameNavigationStarting += make_frame_nav_handler(engine)
        if lock_main_frame:
            wv.NavigationStarting += make_main_nav_handler(engine, {app_origin})
        core.AddScriptToExecuteOnDocumentCreatedAsync(build_script(app_origin))
        log.info("ACTIVO (%d dominios)", len(engine.hosts))

    def on_ready(self, sender, args):
        if args.IsSuccess:
            try:  # se registra ANTES de que pywebview cargue la primera pagina
                wire(sender.CoreWebView2, sender)
            except Exception:
                log.exception("NO ACTIVO: error al configurar WebView2")
        original_ready(self, sender, args)

    edge.EdgeChrome.on_webview_ready = on_ready
    return engine
