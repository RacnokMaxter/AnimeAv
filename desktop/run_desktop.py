import importlib.util
import os
import socket
import sys
import threading
import time
import traceback
import urllib.request
from pathlib import Path


def get_data_dir() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
    d = base / "AnimeAv"
    d.mkdir(parents=True, exist_ok=True)
    return d


def log_msg(log_path: Path, msg: str) -> None:
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}\n"
    try:
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(line)
    except Exception:
        pass


def resolve_app_root() -> Path:
    exe_dir = Path(sys.executable).resolve().parent
    candidates = [
        exe_dir / "app",
        exe_dir,
        exe_dir / "_internal",
        Path(getattr(sys, "_MEIPASS", exe_dir)),
        Path(__file__).resolve().parent.parent,
    ]
    for c in candidates:
        if (c / "backend" / "main.py").exists() and (c / "web").exists():
            return c
    return Path(getattr(sys, "_MEIPASS", exe_dir))


def find_free_port(start: int = 8000) -> int:
    for port in range(start, start + 50):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    return start


def load_backend_module(backend_main: Path):
    pkg_name = "backend"
    mod_name = "backend.main"
    if pkg_name not in sys.modules:
        pkg_spec = importlib.util.spec_from_loader(pkg_name, loader=None, is_package=True)
        pkg_mod = importlib.util.module_from_spec(pkg_spec)
        pkg_mod.__path__ = [str(backend_main.parent)]
        sys.modules[pkg_name] = pkg_mod

    spec = importlib.util.spec_from_file_location(mod_name, str(backend_main))
    mod = importlib.util.module_from_spec(spec)
    mod.__package__ = pkg_name
    sys.modules[mod_name] = mod
    assert spec and spec.loader
    spec.loader.exec_module(mod)
    return mod


def run_backend_guarded(mod, port: int, log_path: Path) -> None:
    try:
        if hasattr(mod, "run_server"):
            log_msg(log_path, f"Ejecutando backend.main.run_server en puerto {port}")
            mod.run_server()
        elif hasattr(mod, "app"):
            import uvicorn
            log_msg(log_path, f"Ejecutando uvicorn en 127.0.0.1:{port}")
            uvicorn.run(mod.app, host="127.0.0.1", port=port, log_level="warning", access_log=False)
        else:
            log_msg(log_path, "ERROR: backend/main.py no expone run_server ni app")
    except Exception:
        log_msg(log_path, "BACKEND_CRASH:\n" + traceback.format_exc())


def main() -> None:
    data_dir = get_data_dir()
    log_path = data_dir / "startup.log"
    app_root = resolve_app_root()

    log_msg(log_path, f"BOOT app_root={app_root} exe={sys.executable}")

    for p in (app_root, app_root / "backend", app_root / "desktop"):
        if p.exists() and str(p) not in sys.path:
            sys.path.insert(0, str(p))

    os.environ["ANIMEAV_DATA_DIR"] = str(data_dir)
    os.environ["ANIMEAV_WEB_DIR"] = str(app_root / "web")

    backend_main = app_root / "backend" / "main.py"
    if not backend_main.exists():
        raise FileNotFoundError(f"Falta {backend_main}")

    mod = load_backend_module(backend_main)
    port = find_free_port(8000)
    url = f"http://127.0.0.1:{port}"

    threading.Thread(target=run_backend_guarded, args=(mod, port, log_path), daemon=True).start()

    ready = False
    for _ in range(60):
        try:
            with urllib.request.urlopen(f"{url}/", timeout=0.5):
                ready = True
                log_msg(log_path, f"Backend listo en {url}")
                break
        except Exception:
            time.sleep(0.25)

    if not ready:
        log_msg(log_path, f"TIMEOUT esperando {url}")

    import webview
    log_msg(log_path, f"Abriendo ventana pywebview en {url}")
    webview.create_window("AnimeAv", url, width=1280, height=800, min_size=(960, 600))
    webview.start(gui="edgechromium")


if __name__ == "__main__":
    data_dir = get_data_dir()
    log_path = data_dir / "startup.log"
    try:
        main()
    except Exception:
        log_msg(log_path, "FATAL:\n" + traceback.format_exc())
        raise