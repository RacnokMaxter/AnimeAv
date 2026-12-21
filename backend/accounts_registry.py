"""Registro cifrado de cuentas: el archivo `data/cuentas`.

Cada vez que un usuario se registra o inicia sesión se anota aquí (usuario, correo, primer y último
acceso, nº de accesos). TODO el contenido del archivo va cifrado; nunca se guardan contraseñas aquí.

Cifrado (solo biblioteca estándar, sin instalar nada):
  * clave maestra de 32 bytes: variable de entorno ANIMEAV_CUENTAS_KEY, o el archivo `data/cuentas.key`
    (se crea solo la primera vez, con permisos 600). Si pierdes esa clave no se puede leer `cuentas`.
  * flujo de claves HMAC-SHA256 en modo contador + etiqueta HMAC-SHA256 (cifrar y luego autenticar).
Para leerlo:  python backend/ver_cuentas.py
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DATA_DIR = Path(__file__).resolve().parent / "data"
CUENTAS_PATH = DATA_DIR / "cuentas"
KEY_PATH = DATA_DIR / "cuentas.key"
_MAGIC = b"AVC1"
_LOCK = threading.RLock()


def _master_key() -> bytes:
    env = os.getenv("ANIMEAV_CUENTAS_KEY", "").strip()
    if env:
        return hashlib.sha256(env.encode("utf-8")).digest()
    with _LOCK:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        try:
            fd = os.open(KEY_PATH, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            return base64.urlsafe_b64decode(KEY_PATH.read_text(encoding="ascii").strip())
        key = secrets.token_bytes(32)
        with os.fdopen(fd, "w", encoding="ascii") as fh:
            fh.write(base64.urlsafe_b64encode(key).decode("ascii"))
        return key


def _subkeys(master: bytes) -> tuple[bytes, bytes]:
    return (
        hmac.new(master, b"animeav-cuentas-enc", hashlib.sha256).digest(),
        hmac.new(master, b"animeav-cuentas-mac", hashlib.sha256).digest(),
    )


def _keystream(enc_key: bytes, nonce: bytes, length: int) -> bytes:
    out = bytearray()
    counter = 0
    while len(out) < length:
        out += hmac.new(enc_key, nonce + counter.to_bytes(8, "big"), hashlib.sha256).digest()
        counter += 1
    return bytes(out[:length])


def encrypt(plain: bytes, master: bytes | None = None) -> bytes:
    enc_key, mac_key = _subkeys(master or _master_key())
    nonce = secrets.token_bytes(16)
    stream = _keystream(enc_key, nonce, len(plain))
    ct = bytes(a ^ b for a, b in zip(plain, stream))
    tag = hmac.new(mac_key, _MAGIC + nonce + ct, hashlib.sha256).digest()
    return base64.b64encode(_MAGIC + nonce + ct + tag)


def decrypt(blob: bytes, master: bytes | None = None) -> bytes:
    enc_key, mac_key = _subkeys(master or _master_key())
    raw = base64.b64decode(blob.strip())
    if len(raw) < len(_MAGIC) + 16 + 32 or raw[: len(_MAGIC)] != _MAGIC:
        raise ValueError("formato de 'cuentas' no reconocido")
    nonce, ct, tag = raw[4:20], raw[20:-32], raw[-32:]
    expected = hmac.new(mac_key, _MAGIC + nonce + ct, hashlib.sha256).digest()
    if not hmac.compare_digest(tag, expected):
        raise ValueError("clave incorrecta o archivo 'cuentas' alterado")
    stream = _keystream(enc_key, nonce, len(ct))
    return bytes(a ^ b for a, b in zip(ct, stream))


def load_accounts() -> dict[str, dict[str, Any]]:
    with _LOCK:
        if not CUENTAS_PATH.exists():
            return {}
        data = json.loads(decrypt(CUENTAS_PATH.read_bytes()).decode("utf-8"))
        return data if isinstance(data, dict) else {}


def _write(data: dict[str, dict[str, Any]]) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp = CUENTAS_PATH.with_suffix(".tmp")
    tmp.write_bytes(encrypt(json.dumps(data, ensure_ascii=False).encode("utf-8")))
    os.replace(tmp, CUENTAS_PATH)


def record_login(username: str, email: str = "") -> None:
    """Anota (o actualiza) al usuario en el archivo cifrado `cuentas`."""
    key = (username or "").strip().lower()
    if not key:
        return
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with _LOCK:
        try:
            data = load_accounts()
        except Exception:
            # Archivo ilegible (clave perdida / dañado): se aparta para no pisarlo y se empieza otro.
            if CUENTAS_PATH.exists():
                CUENTAS_PATH.replace(CUENTAS_PATH.with_name(f"cuentas.ilegible-{int(time.time())}"))
            data = {}
        entry = data.get(key) or {"username": username.strip(), "first_login": now, "logins": 0}
        entry["username"] = username.strip()
        entry["email"] = (email or "").strip().lower()
        entry["last_login"] = now
        entry["logins"] = int(entry.get("logins", 0)) + 1
        data[key] = entry
        _write(data)
