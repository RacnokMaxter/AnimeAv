from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class PythonAnywhereConfig:
    enabled: bool = True
    base_url: str = "https://TU_USUARIO.pythonanywhere.com"
    api_prefix: str = "/api/v1"
    timeout_seconds: float = 8.0
    retry_attempts: int = 2
    retry_backoff_seconds: float = 0.5
    offline_fallback: bool = True
    token_env_var: str = "ANIMEAV_PA_TOKEN"
    client_platform: str = "unknown"  # "windows_exe" | "android_apk" | "web"

    # Endpoints ligeros solo para datos de usuario (no scraping)
    auth_login_path: str = "/auth/login"
    auth_register_path: str = "/auth/register"
    profile_path: str = "/user/profile"
    sync_pull_path: str = "/sync/pull"
    sync_push_path: str = "/sync/push"

    @property
    def api_base(self) -> str:
        return f"{self.base_url.rstrip('/')}/{self.api_prefix.strip('/')}"

    @property
    def bearer_token(self) -> str:
        return os.environ.get(self.token_env_var, "").strip()

    def url(self, endpoint_path: str) -> str:
        path = endpoint_path if endpoint_path.startswith("/") else f"/{endpoint_path}"
        return f"{self.api_base}{path}"

    def headers(self, token: str | None = None) -> dict[str, str]:
        auth_token = (token or self.bearer_token).strip()
        hdrs = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "X-AnimeAv-Client": self.client_platform,
        }
        if auth_token:
            hdrs["Authorization"] = f"Bearer {auth_token}"
        return hdrs


def get_cache_dir() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
    cache_dir = base / "AnimeAv" / "user_cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    return cache_dir


def load_pythonanywhere_config(platform: str | None = None) -> PythonAnywhereConfig:
    default_cfg = PythonAnywhereConfig()
    return PythonAnywhereConfig(
        enabled=_env_bool("ANIMEAV_PA_ENABLED", default_cfg.enabled),
        base_url=os.environ.get("ANIMEAV_PA_BASE_URL", default_cfg.base_url).strip(),
        api_prefix=os.environ.get("ANIMEAV_PA_API_PREFIX", default_cfg.api_prefix).strip(),
        timeout_seconds=float(os.environ.get("ANIMEAV_PA_TIMEOUT", default_cfg.timeout_seconds)),
        retry_attempts=int(os.environ.get("ANIMEAV_PA_RETRIES", default_cfg.retry_attempts)),
        retry_backoff_seconds=float(
            os.environ.get("ANIMEAV_PA_BACKOFF", default_cfg.retry_backoff_seconds)
        ),
        offline_fallback=_env_bool("ANIMEAV_PA_OFFLINE_FALLBACK", default_cfg.offline_fallback),
        client_platform=(platform or os.environ.get("ANIMEAV_PLATFORM") or default_cfg.client_platform),
    )