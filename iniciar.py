from __future__ import annotations

import argparse
import os
import socket
import subprocess
import sys
import time
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BACKEND_DIR = ROOT / "backend"
DESKTOP_SCRIPT = ROOT / "desktop" / "run_desktop.py"


def resolve_python() -> str:
    venv_python = ROOT / ".venv" / "Scripts" / "python.exe"
    if venv_python.exists():
        return str(venv_python)
    return sys.executable


def is_port_open(host: str, port: int) -> bool:
    check_host = "127.0.0.1" if host in ("0.0.0.0", "::") else host
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.4)
        return sock.connect_ex((check_host, port)) == 0


def wait_for_server(host: str, port: int, timeout: float = 15.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if is_port_open(host, port):
            return True
        time.sleep(0.25)
    return False


def main() -> int:
    parser = argparse.ArgumentParser(description="Inicia Watch Party (Backend + opcionalmente Desktop).")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--no-reload", action="store_true", help="Desactiva el auto-reload de Uvicorn.")
    parser.add_argument("--desktop", action="store_true", help="Abre también desktop/run_desktop.py si existe.")
    parser.add_argument("--open-browser", action="store_true", help="Abre http://127.0.0.1:<port> al iniciar.")
    args = parser.parse_args()

    if not BACKEND_DIR.exists():
        print(f"[ERROR] No se encontró {BACKEND_DIR}", file=sys.stderr)
        return 1

    python_exe = resolve_python()
    env = os.environ.copy()
    existing_pp = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = str(BACKEND_DIR) if not existing_pp else f"{BACKEND_DIR}{os.pathsep}{existing_pp}"

    uvicorn_cmd = [
        python_exe,
        "-m",
        "uvicorn",
        "main:app",
        "--host",
        args.host,
        "--port",
        str(args.port),
    ]
    if not args.no_reload:
        uvicorn_cmd.append("--reload")

    print(f"[Watch Party] Python: {python_exe}")
    print(f"[Watch Party] Backend: http://127.0.0.1:{args.port}")

    backend_proc = subprocess.Popen(uvicorn_cmd, cwd=str(BACKEND_DIR), env=env)
    desktop_proc: subprocess.Popen[bytes] | None = None

    try:
        if args.open_browser and wait_for_server(args.host, args.port):
            webbrowser.open(f"http://127.0.0.1:{args.port}")

        if args.desktop:
            if DESKTOP_SCRIPT.exists() and wait_for_server(args.host, args.port):
                print("[Watch Party] Iniciando ventana de escritorio...")
                desktop_proc = subprocess.Popen([python_exe, str(DESKTOP_SCRIPT)], cwd=str(ROOT), env=env)
            else:
                print("[WARN] No se encontró desktop/run_desktop.py; se mantiene solo el backend.")

        return backend_proc.wait()
    except KeyboardInterrupt:
        print("\n[Watch Party] Deteniendo procesos...")
        return 0
    finally:
        for proc in (desktop_proc, backend_proc):
            if proc is not None and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()


if __name__ == "__main__":
    raise SystemExit(main())