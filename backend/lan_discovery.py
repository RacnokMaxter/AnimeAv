from __future__ import annotations

import ipaddress
import json
import socket
import threading
import time
import uuid
from dataclasses import dataclass, field

DISCOVERY_PORT = 47821
WS_PORT = 8766
PEER_TIMEOUT = 7.0


@dataclass
class Peer:
    peer_id: str
    ip: str
    ws_port: int
    last_seen: float


@dataclass
class WatchPartyDiscovery:
    ws_port: int = WS_PORT
    peer_id: str = field(default_factory=lambda: str(uuid.uuid4())[:8])
    peers: dict[str, Peer] = field(default_factory=dict)
    _stop: threading.Event = field(default_factory=threading.Event, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def _local_ipv4_subnets(self) -> list[tuple[str, str]]:
        targets: list[tuple[str, str]] = []
        try:
            hostname = socket.gethostname()
            infos = socket.getaddrinfo(hostname, None, socket.AF_INET, socket.SOCK_DGRAM)
            seen_ips: set[str] = set()
            for info in infos:
                sockaddr = info[4]
                if not sockaddr:
                    continue
                ip = str(sockaddr[0])
                if ip.startswith("127.") or ip in seen_ips:
                    continue
                seen_ips.add(ip)
                net = ipaddress.IPv4Network(f"{ip}/24", strict=False)
                targets.append((ip, str(net.broadcast_address)))
        except Exception:
            pass
        return targets

    def _listen_loop(self) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("", DISCOVERY_PORT))
        sock.settimeout(1.0)

        while not self._stop.is_set():
            try:
                data, addr = sock.recvfrom(1024)
                msg = json.loads(data.decode("utf-8"))
                if msg.get("app") != "animeav":
                    continue
                pid = str(msg["peer_id"])
                if pid == self.peer_id:
                    continue
                peer_ip = str(addr[0])
                with self._lock:
                    self.peers[pid] = Peer(
                        peer_id=pid,
                        ip=peer_ip,
                        ws_port=int(msg.get("ws_port", self.ws_port)),
                        last_seen=time.monotonic(),
                    )
            except socket.timeout:
                continue
            except Exception:
                continue
        sock.close()

    def _broadcast_loop(self) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        payload = json.dumps(
            {"app": "animeav", "peer_id": self.peer_id, "ws_port": self.ws_port}
        ).encode("utf-8")

        while not self._stop.is_set():
            subnets = self._local_ipv4_subnets()
            bcasts = {"255.255.255.255"} | {bcast for _, bcast in subnets}
            for bcast in bcasts:
                try:
                    sock.sendto(payload, (bcast, DISCOVERY_PORT))
                except Exception:
                    continue

            now = time.monotonic()
            with self._lock:
                stale = [k for k, p in self.peers.items() if now - p.last_seen > PEER_TIMEOUT]
                for k in stale:
                    del self.peers[k]

            self._stop.wait(2.0)
        sock.close()

    def start(self) -> None:
        threading.Thread(target=self._listen_loop, daemon=True).start()
        threading.Thread(target=self._broadcast_loop, daemon=True).start()

    def stop(self) -> None:
        self._stop.set()

    def active_target(self) -> tuple[str, int] | None:
        """Devuelve (ip, ws_port) del host si hay peers; None si este PC debe actuar como host."""
        with self._lock:
            if not self.peers:
                return None
            all_ids = sorted([self.peer_id, *self.peers.keys()])
            host_id = all_ids[0]
            if host_id == self.peer_id:
                return None
            host_peer = self.peers[host_id]
            return (host_peer.ip, host_peer.ws_port)