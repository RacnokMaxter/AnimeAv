from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from backend.pythonanywhere_config import PythonAnywhereConfig, get_cache_dir


class UserSyncClient:
    def __init__(self, config: PythonAnywhereConfig, cache_dir: Path | None = None) -> None:
        self.config = config
        self.cache_dir = cache_dir or get_cache_dir()
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self._snapshot_path = self.cache_dir / "user_state.json"
        self._queue_path = self.cache_dir / "pending_push.json"

    def _request_json(
        self,
        method: str,
        endpoint: str,
        payload: dict[str, Any] | None = None,
        token: str | None = None,
    ) -> tuple[bool, dict[str, Any] | None, str | None]:
        if not self.config.enabled:
            return False, None, "pythonanywhere_disabled"

        url = self.config.url(endpoint)
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = self.config.headers(token=token)

        last_err: str | None = None
        for attempt in range(self.config.retry_attempts + 1):
            req = urllib.request.Request(url=url, data=body, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=self.config.timeout_seconds) as resp:
                    raw = resp.read().decode("utf-8")
                    data = json.loads(raw) if raw else {}
                    return True, data, None
            except urllib.error.HTTPError as exc:
                last_err = f"http_{exc.code}"
                if 400 <= exc.code < 500 and exc.code != 429:
                    break
            except Exception as exc:
                last_err = f"network_error:{type(exc).__name__}"

            if attempt < self.config.retry_attempts:
                time.sleep(self.config.retry_backoff_seconds * (attempt + 1))

        return False, None, last_err

    def read_local_snapshot(self) -> dict[str, Any]:
        if not self._snapshot_path.exists():
            return {"favorites": [], "history": [], "settings": {}, "updated_at": 0}
        return json.loads(self._snapshot_path.read_text(encoding="utf-8"))

    def write_local_snapshot(self, state: dict[str, Any]) -> None:
        self._snapshot_path.write_text(
            json.dumps(state, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

    def _enqueue_push(self, state: dict[str, Any]) -> None:
        queue = []
        if self._queue_path.exists():
            queue = json.loads(self._queue_path.read_text(encoding="utf-8"))
        queue.append({"queued_at": time.time(), "state": state})
        self._queue_path.write_text(json.dumps(queue, ensure_ascii=False), encoding="utf-8")

    def pull_user_state(self, token: str | None = None) -> dict[str, Any]:
        ok, data, err = self._request_json("GET", self.config.sync_pull_path, token=token)
        if ok and isinstance(data, dict):
            self.write_local_snapshot(data)
            return {"ok": True, "source": "remote", "state": data}

        if self.config.offline_fallback:
            return {"ok": False, "source": "cache", "error": err, "state": self.read_local_snapshot()}
        return {"ok": False, "source": "none", "error": err, "state": None}

    def push_user_state(self, state: dict[str, Any], token: str | None = None) -> dict[str, Any]:
        self.write_local_snapshot(state)
        ok, data, err = self._request_json("POST", self.config.sync_push_path, payload=state, token=token)
        if ok:
            self.flush_queue(token=token)
            return {"ok": True, "source": "remote", "response": data}

        self._enqueue_push(state)
        return {"ok": False, "source": "queued", "error": err}

    def flush_queue(self, token: str | None = None) -> int:
        if not self._queue_path.exists():
            return 0
        queue = json.loads(self._queue_path.read_text(encoding="utf-8"))
        remaining = []
        sent = 0
        for item in queue:
            ok, _, _ = self._request_json(
                "POST",
                self.config.sync_push_path,
                payload=item.get("state", {}),
                token=token,
            )
            if ok:
                sent += 1
            else:
                remaining.append(item)

        if remaining:
            self._queue_path.write_text(json.dumps(remaining, ensure_ascii=False), encoding="utf-8")
        else:
            self._queue_path.unlink(missing_ok=True)
        return sent