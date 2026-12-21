"""Lógica de las salas "ver juntos" (independiente de FastAPI para poder probarla).

Modelo:
  * Al crear la sala el servidor entrega una `host_key` secreta; solo quien se conecta con esa clave es
    ANFITRIÓN. Solo el anfitrión puede mandar play / pause / seek / host_pulse / change_media.
  * El servidor lleva la cuenta de quién está dentro y avisa: `welcome`, `presence_state` (lista completa),
    `peer_joined` / `peer_left` (para que el anfitrión vea quién entra y sale).
  * `sync_state` entrega a quien entra el estado actual (ya extrapolado si estaba reproduciendo).
"""

from __future__ import annotations

import json
import secrets
import time
from dataclasses import dataclass, field
from typing import Any

IDLE_ROOM_TTL = 1800.0  # una sala vacía se borra a los 30 min
HOST_ONLY = {"play", "pause", "seek", "host_pulse", "change_media"}


def detect_media_kind(url: str) -> str:
    lower = url.lower().split("?")[0]
    if lower.endswith(".m3u8"):
        return "hls"
    if lower.endswith((".mp4", ".webm", ".mkv")):
        return "mp4"
    return "auto"


def _num(value: Any, default: float = 0.0) -> float:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return default
    if n != n or n < 0 or n > 1_000_000:
        return default
    return n


def clean_name(raw: Any) -> str:
    return " ".join(str(raw or "").split())[:40] or "Invitado"


@dataclass
class Member:
    id: str
    name: str
    ws: Any
    is_host: bool = False


@dataclass
class RoomState:
    room_id: str
    host_key: str = field(default_factory=lambda: secrets.token_urlsafe(9))
    view: str = "menu"
    media_url: str = ""
    media_title: str = ""
    media_kind: str = "auto"
    referer: str | None = None
    playing: bool = False
    position: float = 0.0
    updated_at: float = field(default_factory=time.time)
    last_active: float = field(default_factory=time.time)
    members: dict[str, Member] = field(default_factory=dict)

    def current_position(self) -> float:
        if self.playing:
            return self.position + max(0.0, time.time() - self.updated_at)
        return self.position

    def set_playback(self, playing: bool | None = None, position: float | None = None) -> None:
        now = time.time()
        if playing is not None:
            self.playing = playing
        if position is not None:
            self.position = position
        self.updated_at = now
        self.last_active = now

    def host_present(self) -> bool:
        return any(m.is_host for m in self.members.values())

    def snapshot(self) -> dict[str, Any]:
        return {
            "type": "sync_state",
            "room_id": self.room_id,
            "view": self.view,
            "media_url": self.media_url,
            "media_title": self.media_title,
            "media_kind": self.media_kind,
            "referer": self.referer,
            "playing": self.playing,
            "position": self.current_position(),
            "viewers": len(self.members),
            "host_present": self.host_present(),
        }

    def presence(self) -> dict[str, Any]:
        return {
            "type": "presence_state",
            "viewers": len(self.members),
            "members": [{"id": m.id, "name": m.name, "isHost": m.is_host} for m in self.members.values()],
        }


async def _send(member: Member, payload: dict[str, Any]) -> bool:
    try:
        await member.ws.send_text(json.dumps(payload))
        return True
    except Exception:
        return False


async def broadcast(room: RoomState, payload: dict[str, Any], exclude_id: str | None = None) -> None:
    stale: list[str] = []
    for member in list(room.members.values()):
        if member.id == exclude_id:
            continue
        if not await _send(member, payload):
            stale.append(member.id)
    for mid in stale:
        room.members.pop(mid, None)


async def join(room: RoomState, ws: Any, name: str, host_key: str = "") -> Member:
    is_host = bool(host_key) and secrets.compare_digest(str(host_key).encode(), room.host_key.encode())
    member = Member(id=secrets.token_hex(4), name=clean_name(name), ws=ws, is_host=is_host)
    if is_host:  # el creador recupera el mando aunque quede un socket antiguo colgado
        for other in room.members.values():
            other.is_host = False
    room.members[member.id] = member
    room.last_active = time.time()
    await _send(member, {"type": "welcome", "client_id": member.id, "is_host": is_host, "room_id": room.room_id})
    await _send(member, room.snapshot())
    await broadcast(room, {"type": "peer_joined", "id": member.id, "name": member.name}, exclude_id=member.id)
    await broadcast(room, room.presence())
    return member


async def leave(room: RoomState, member: Member) -> None:
    if room.members.pop(member.id, None) is None:
        return
    room.last_active = time.time()
    await broadcast(room, {"type": "peer_left", "id": member.id, "name": member.name})
    await broadcast(room, room.presence())


async def handle(room: RoomState, member: Member, msg: dict[str, Any]) -> None:
    kind = msg.get("type")
    if kind == "request_sync":
        await _send(member, room.snapshot())
        return
    if kind == "chat":
        text = str(msg.get("text", "")).strip()[:500]
        if text:
            await broadcast(room, {"type": "chat", "name": member.name, "text": text})
        return
    if kind not in HOST_ONLY or not member.is_host:
        return  # los invitados no mandan sobre la reproducción

    if kind == "change_media":
        room.view = "watch"
        room.media_url = str(msg.get("media_url", ""))[:2000]
        room.media_title = str(msg.get("media_title", ""))[:300]
        room.media_kind = str(msg.get("media_kind") or detect_media_kind(room.media_url))
        room.referer = str(msg.get("referer") or room.media_url) or None
        room.set_playback(True, 0.0)
        await broadcast(
            room,
            {
                "type": "change_media", "view": room.view, "media_url": room.media_url,
                "media_title": room.media_title, "media_kind": room.media_kind,
                "referer": room.referer, "playing": True, "position": 0.0,
            },
            exclude_id=member.id,
        )
    elif kind == "host_pulse":
        room.view = str(msg.get("view") or room.view)
        new_url = str(msg.get("media_url") or "")[:2000]
        if new_url:
            if new_url != room.media_url:
                room.media_url = new_url
                room.referer = str(msg.get("referer") or new_url) or None
                room.media_kind = detect_media_kind(new_url)
            elif msg.get("referer"):
                room.referer = str(msg["referer"])
            if msg.get("media_title"):
                room.media_title = str(msg["media_title"])[:300]
        room.set_playback(bool(msg.get("playing", room.playing)), _num(msg.get("position"), room.position))
        await broadcast(
            room,
            {
                "type": "host_pulse", "view": room.view, "media_url": room.media_url,
                "media_title": room.media_title, "referer": room.referer,
                "playing": room.playing, "position": room.position,
            },
            exclude_id=member.id,
        )
    else:  # play / pause / seek
        position = _num(msg.get("position"), room.current_position())
        if kind == "play":
            room.set_playback(True, position)
        elif kind == "pause":
            room.set_playback(False, position)
        else:
            room.set_playback(None, position)
        await broadcast(room, {"type": kind, "position": room.position}, exclude_id=member.id)


def prune(rooms: dict[str, RoomState], now: float | None = None) -> None:
    now = now or time.time()
    for code in [c for c, r in rooms.items() if not r.members and now - r.last_active > IDLE_ROOM_TTL]:
        del rooms[code]
