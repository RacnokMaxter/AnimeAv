"""Almacenamiento y comprobación de credenciales y listas de anime por usuario."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
from pathlib import Path
from typing import Any

DATA_DIR = Path(__file__).resolve().parent / "data"
USERS_DB_PATH = DATA_DIR / "users_auth_store.json"


def _ensure_store() -> dict[str, Any]:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not USERS_DB_PATH.exists():
        initial = {"users": {}}
        USERS_DB_PATH.write_text(json.dumps(initial, indent=2, ensure_ascii=False), encoding="utf-8")
        return initial
    try:
        data = json.loads(USERS_DB_PATH.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("users"), dict):
            return data
    except Exception:
        pass
    return {"users": {}}


def _save_store(data: dict[str, Any]) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp_path = USERS_DB_PATH.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp_path, USERS_DB_PATH)


def hash_password(password: str, salt_hex: str | None = None) -> dict[str, str]:
    salt = bytes.fromhex(salt_hex) if salt_hex else secrets.token_bytes(16)
    digest = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=16384,
        r=8,
        p=1,
        dklen=64,
    )
    return {
        "salt": salt.hex(),
        "hash": digest.hex(),
    }


def verify_password(password: str, salt_hex: str, expected_hash_hex: str) -> bool:
    computed = hash_password(password, salt_hex)["hash"]
    return hmac.compare_digest(computed, expected_hash_hex)


def register_user(username: str, password: str, email: str = "") -> tuple[bool, str]:
    clean_user = (username or "").strip()
    if len(clean_user) < 2:
        return False, "El usuario debe tener al menos 2 caracteres."
    if not password or len(password) < 4:
        return False, "La contraseña debe tener al menos 4 caracteres."

    store = _ensure_store()
    key = clean_user.lower()
    if key in store["users"]:
        return False, "Ese usuario ya existe."

    creds = hash_password(password)
    store["users"][key] = {
        "username": clean_user,
        "email": (email or "").strip().lower(),
        "password_salt": creds["salt"],
        "password_hash": creds["hash"],
        "saved_anime": [],
    }
    _save_store(store)
    return True, "Usuario registrado correctamente."


def verify_login(username_or_email: str, password: str) -> tuple[bool, str, dict[str, Any] | None]:
    identifier = (username_or_email or "").strip().lower()
    if not identifier or not password:
        return False, "Completa usuario y contraseña.", None

    store = _ensure_store()
    matched_user = None
    for _, user_record in store["users"].items():
        uname = str(user_record.get("username", "")).lower()
        uemail = str(user_record.get("email", "")).lower()
        if identifier in (uname, uemail):
            matched_user = user_record
            break

    if not matched_user:
        return False, "Credenciales inválidas.", None

    ok = verify_password(
        password,
        str(matched_user.get("password_salt", "")),
        str(matched_user.get("password_hash", "")),
    )
    if not ok:
        return False, "Credenciales inválidas.", None

    safe_user = {
        "username": matched_user["username"],
        "email": matched_user.get("email", ""),
        "saved_anime": matched_user.get("saved_anime", []),
    }
    return True, "Inicio de sesión correcto.", safe_user


def save_user_anime(username: str, anime_data: dict[str, Any]) -> tuple[bool, list[dict[str, Any]]]:
    key = (username or "").strip().lower()
    store = _ensure_store()
    user_record = store["users"].get(key)
    if not user_record:
        return False, []

    anime_list: list[dict[str, Any]] = list(user_record.get("saved_anime", []))
    anime_id = str(anime_data.get("url") or anime_data.get("title") or "").strip().lower()
    if not anime_id:
        return False, anime_list

    entry = {
        "id": anime_id,
        "title": anime_data.get("title", ""),
        "url": anime_data.get("url", ""),
        "poster": anime_data.get("poster", ""),
        "format": anime_data.get("format", ""),
        "genres": anime_data.get("genres", []),
        "notes": anime_data.get("notes", ""),
        "saved_by": user_record["username"],
    }

    replaced = False
    for idx, existing in enumerate(anime_list):
        existing_id = str(existing.get("id") or existing.get("url") or existing.get("title") or "").lower()
        if existing_id == anime_id:
            anime_list[idx] = entry
            replaced = True
            break

    if not replaced:
        anime_list.append(entry)

    user_record["saved_anime"] = anime_list
    _save_store(store)
    return True, anime_list


def remove_user_anime(username: str, anime_id: str) -> tuple[bool, list[dict[str, Any]]]:
    key = (username or "").strip().lower()
    target = (anime_id or "").strip().lower()
    store = _ensure_store()
    user_record = store["users"].get(key)
    if not user_record:
        return False, []

    anime_list = [
        item
        for item in user_record.get("saved_anime", [])
        if str(item.get("id") or item.get("url") or item.get("title") or "").lower() != target
    ]
    user_record["saved_anime"] = anime_list
    _save_store(store)
    return True, anime_list


def get_user_anime(username: str) -> list[dict[str, Any]]:
    key = (username or "").strip().lower()
    store = _ensure_store()
    user_record = store["users"].get(key)
    if not user_record:
        return []
    return list(user_record.get("saved_anime", []))
