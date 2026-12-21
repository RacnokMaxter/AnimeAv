
class _NullStream:
    def write(self, data): return len(data) if data else 0
    def flush(self): pass
    def isatty(self): return False

def _ensure_streams():
    import sys
    if getattr(sys.stdout, "isatty", None) is None:
        sys.stdout = _NullStream()
    if getattr(sys.stderr, "isatty", None) is None:
        sys.stderr = _NullStream()

import os
import io, sys, traceback
if sys.stdout is None:
    sys.stdout = open(os.devnull, 'w', encoding='utf-8') if 'os' in globals() else io.StringIO()
if sys.stderr is None:
    sys.stderr = sys.stdout
from __future__ import annotations

import dataclasses
import importlib.util
import os
import socket
import sys
import threading
import time
import traceback
import urllib.request
import webbrowser
from pathlib import Path
from urllib.parse import urlparse
from types import ModuleType


def get_data_dir() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
    data_dir = base / "AnimeAv"
    data_dir.mkdir(parents=True, exist_ok=True)
    return data_dir


def log_msg(log_path: Path, message: str) -> None:
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{stamp}] {message}\n"
    try:
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(line)
    except Exception:
        pass


def resolve_app_root() -> Path:
    exe_dir = Path(sys.executable).resolve().parent
    meipass = Path(getattr(sys, "_MEIPASS", exe_dir))
    repo_root = Path(__file__).resolve().parent.parent

    candidates = [
        exe_dir / "app",
        exe_dir,
        exe_dir / "_internal",
        meipass,
        repo_root,
    ]
    for candidate in candidates:
        if (candidate / "backend" / "main.py").exists() and (candidate / "web").exists():
            return candidate
    return meipass


def find_free_port(start_port: int = 8000, attempts: int = 50) -> int:
    for port in range(start_port, start_port + attempts):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    return start_port


def patch_dataclass_is_type() -> None:
    orig_is_type = getattr(dataclasses, "_is_type", None)
    if not callable(orig_is_type) or getattr(orig_is_type, "_animeav_patched", False):
        return

    def safe_is_type(annotation, globalns, localns, type_params, is_cls, *, _seen=None):
        try:
            return orig_is_type(annotation, globalns, localns, type_params, is_cls)
        except AttributeError:
            return False

    safe_is_type._animeav_patched = True  # type: ignore[attr-defined]
    dataclasses._is_type = safe_is_type  # type: ignore[attr-defined]


def load_backend_module(backend_main: Path) -> ModuleType:
    pkg_name = "backend"
    mod_name = "backend.main"

    if pkg_name not in sys.modules:
        pkg_spec = importlib.util.spec_from_loader(pkg_name, loader=None, is_package=True)
        if pkg_spec is not None:
            pkg_mod = importlib.util.module_from_spec(pkg_spec)
            pkg_mod.__path__ = [str(backend_main.parent)]
            sys.modules[pkg_name] = pkg_mod

    spec = importlib.util.spec_from_file_location(mod_name, str(backend_main))
    if spec is None or spec.loader is None:
        raise ImportError(f"No se pudo crear spec para {backend_main}")

    module = importlib.util.module_from_spec(spec)
    module.__package__ = pkg_name
    sys.modules[mod_name] = module
    spec.loader.exec_module(module)
    return module


def run_backend_server(module: ModuleType, port: int, log_path: Path) -> None:
    _ensure_streams()
    try:
        if hasattr(module, "run_server") and callable(module.run_server):
            log_msg(log_path, f"Iniciando backend.main.run_server en puerto {port}")
            module.run_server()
            return

        if hasattr(module, "app"):
            import uvicorn

            log_msg(log_path, f"Iniciando Uvicorn en 127.0.0.1:{port}")
            uvicorn.run(
                module.app,
                host="127.0.0.1",
                port=port,
                log_level="warning",
                access_log=False,
            , log_config=None)
            return

        log_msg(log_path, "ERROR: backend/main.py no expone run_server ni app")
    except Exception:
        log_msg(log_path, "BACKEND_CRASH:\n" + traceback.format_exc())


def wait_for_backend(url: str, log_path: Path, retries: int = 60) -> bool:
    for _ in range(retries):
        try:
            with urllib.request.urlopen(f"{url}/", timeout=0.5):
                log_msg(log_path, f"Backend listo en {url}")
                return True
        except Exception:
            time.sleep(0.25)
    log_msg(log_path, f"TIMEOUT esperando respuesta en {url}")
    return False


class DesktopApi:
    """Funciones que la pagina puede pedirle al exe. Solo abre enlaces de GitHub (actualizaciones)."""

    def open_external(self, url):
        try:
            host = (urlparse(str(url)).hostname or "").lower()
            if host == "github.com" or host.endswith(".github.com"):
                webbrowser.open(str(url))
                return True
        except Exception:
            pass
        return False


def open_ui(url: str, log_path: Path) -> None:
    try:
        import webview

        # Las ventanas emergentes de los servidores de video (UPNshare, VOE...) se descartan en vez de abrirse
        # en el navegador. Los enlaces legitimos (GitHub) pasan por DesktopApi.open_external.
        try:
            webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = False
        except Exception as exc:
            log_msg(log_path, f"No se pudo ajustar OPEN_EXTERNAL_LINKS_IN_BROWSER ({exc})")

        log_msg(log_path, f"Abriendo ventana nativa pywebview en {url}")
        webview.create_window(
            "AnimeAv", url, width=1280, height=800, min_size=(960, 600), js_api=DesktopApi()
        )
        webview.start(gui="edgechromium")
    except Exception as exc:
        log_msg(log_path, f"Fallback a navegador ({exc})")
        log_msg(log_path, traceback.format_exc())
        raise RuntimeError(f"Fallo iniciando pywebview: {exc}") from exc


def main() -> None:
    data_dir = get_data_dir()
    log_path = data_dir / "startup.log"
    app_root = resolve_app_root()

    log_msg(log_path, f"BOOT app_root={app_root} exe={sys.executable}")

    for path_item in (app_root, app_root / "backend", app_root / "desktop"):
        if path_item.exists() and str(path_item) not in sys.path:
            sys.path.insert(0, str(path_item))

    os.environ["ANIMEAV_DATA_DIR"] = str(data_dir)
    os.environ["ANIMEAV_WEB_DIR"] = str(app_root / "web")

    patch_dataclass_is_type()

    backend_main = app_root / "backend" / "main.py"
    if not backend_main.exists():
        raise FileNotFoundError(f"No se encontro {backend_main}")

    module = load_backend_module(backend_main)
    port = find_free_port(8000)
    os.environ["ANIMEAV_PORT"] = str(port)
    url = f"http://127.0.0.1:{port}"

    server_thread = threading.Thread(
        target=run_backend_server,
        args=(module, port, log_path),
        daemon=True,
    )
    server_thread.start()

    wait_for_backend(url, log_path)
    open_ui(url, log_path)


if __name__ == "__main__":
    startup_log = get_data_dir() / "startup.log"
    try:
        main()
    except Exception:
        log_msg(startup_log, "FATAL:\n" + traceback.format_exc())
        raise