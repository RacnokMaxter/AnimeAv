from __future__ import annotations
import webview


class _SafeStream:
    def __init__(self, target=None):
        self._target = target
    def write(self, data):
        if self._target is not None:
            return self._target.write(data)
        return len(data) if data else 0
    def flush(self):
        if self._target is not None:
            self._target.flush()
    def isatty(self):
        return False

def _shield_stdio():
    import io, sys
    if sys.stdout is None:
        sys.stdout = _SafeStream(io.StringIO())
    elif not hasattr(sys.stdout, "isatty"):
        sys.stdout = _SafeStream(sys.stdout)
    if sys.stderr is None:
        sys.stderr = sys.stdout
    elif not hasattr(sys.stderr, "isatty"):
        sys.stderr = _SafeStream(sys.stderr)

def _log_launcher_error(text: str) -> None:
    import datetime, os
    log_dir = Path(os.environ.get("LOCALAPPDATA", ".")) / "AnimeAv"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_file = log_dir / "launcher_error.log"
    ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with log_file.open("a", encoding="utf-8") as fh:
        fh.write(f"[{ts}] {text}\n")

import traceback
import os
import socket
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

import uvicorn

HOST = "127.0.0.1"
DEFAULT_PORT = 8765
APP_VERSION = "1.1.0"


def get_base_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys._MEIPASS)  # type: ignore[attr-defined]
    return Path(__file__).resolve().parent


def get_data_dir() -> Path:
    base = Path(os.getenv("LOCALAPPDATA", Path.home())) / "AnimeAv"
    base.mkdir(parents=True, exist_ok=True)
    return base


def find_free_port(start: int = DEFAULT_PORT) -> int:
    for port in range(start, start + 50):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex((HOST, port)) != 0:
                return port
    return start


def wait_for_server(url: str, timeout: float = 45.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"{url}/api/health", timeout=1.0) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(0.25)
    return False


def run_server(port: int) -> None:
    _shield_stdio()
    data_dir = str(get_data_dir())
    os.environ["ANIMEAV_DATA_DIR"] = data_dir
    base_dir = Path(get_base_dir())
    backend_dir = base_dir / "backend"
    if not (backend_dir / "main.py").exists() and (base_dir / "_internal" / "backend" / "main.py").exists():
        backend_dir = base_dir / "_internal" / "backend"
    sys.path.insert(0, str(backend_dir))
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location("animeav_backend_main", backend_dir / "main.py")
        if spec is None or spec.loader is None:
            raise ImportError(f"No se pudo cargar {backend_dir / 'main.py'}")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        _log_launcher_error(f"RUN_SERVER: cargando {backend_dir / 'main.py'} en puerto {port}")
        spec.loader.exec_module(mod)
        _log_launcher_error("RUN_SERVER: main.py importado; iniciando uvicorn.Server")
        config = uvicorn.Config(
            mod.app,
            host=HOST,
            port=port,
            log_level="warning",
            workers=1,
            log_config=None,
        )
        server = uvicorn.Server(config)
        server.run()
        _log_launcher_error(f"RUN_SERVER: server.run() retorno (started={server.started}, should_exit={server.should_exit})")
    except BaseException:
        import traceback
        _log_launcher_error(traceback.format_exc())
        raise

def main() -> None:
    port = find_free_port(DEFAULT_PORT)
    url = f"http://{HOST}:{port}"

    server_thread = threading.Thread(target=run_server, args=(port,), daemon=True)
    server_thread.start()

    if not wait_for_server(url):
        raise RuntimeError("El backend local no respondió a tiempo en /health.")

    try:
        _log_launcher_error(f"WEBVIEW: abriendo ventana nativa en {url}")
        window = webview.create_window("AnimeAv", url, width=1280, height=800)
        try:
            import desktop_adblock
            desktop_adblock.install(window, url)
        except Exception:
            _log_launcher_error("ADBLOCK_FAIL: " + traceback.format_exc())
        webview.start()
    except BaseException as exc:
        _log_launcher_error("WEBVIEW_FAIL: " + type(exc).__name__ + ": " + str(exc) + "\n" + traceback.format_exc())
        webbrowser.open(url)
        while server_thread.is_alive():
            server_thread.join(timeout=1.0)

    try:
        while server_thread.is_alive():
            time.sleep(1.0)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()