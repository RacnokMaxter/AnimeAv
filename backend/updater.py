from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import urllib.request

GITHUB_LATEST_API = "https://api.github.com/repos/RacnokMaxter/AnimeAv/releases/latest"
EXPECTED_WINDOWS_ZIP = "AnimeAv-windows-x64.zip"


def parse_version(v: str) -> tuple[int, ...]:
    cleaned = v.strip().lstrip("vV")
    parts = []
    for token in cleaned.split("."):
        digits = "".join(ch for ch in token if ch.isdigit())
        parts.append(int(digits) if digits else 0)
    return tuple(parts)


def get_local_version() -> str:
    candidates: list[Path] = []
    if getattr(sys, "frozen", False):
        exe_dir = Path(sys.executable).resolve().parent
        candidates.extend([exe_dir / "version.txt", exe_dir / "_internal" / "version.txt"])
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(Path(meipass) / "version.txt")
    repo_root = Path(__file__).resolve().parent.parent
    candidates.extend([repo_root / "version.txt", repo_root / "_internal" / "version.txt"])

    for version_file in candidates:
        if version_file.is_file():
            val = version_file.read_text(encoding="utf-8-sig").strip().lstrip("vV")
            if val:
                return val
    return "1.1.0"


def _pick_windows_zip_asset(assets: list[dict]) -> dict | None:
    exact = next((a for a in assets if a.get("name") == EXPECTED_WINDOWS_ZIP), None)
    if exact:
        return exact

    for asset in assets:
        name = (asset.get("name") or "").lower()
        if name.endswith(".zip") and "setup" not in name and "installer" not in name:
            return asset
    return None


def _fetch_expected_sha256(assets: list[dict], asset_name: str | None) -> str | None:
    if not asset_name:
        return None

    sums_asset = next(
        (a for a in assets if (a.get("name") or "").lower() == "sha256sums.txt"),
        None,
    )
    if not sums_asset or not sums_asset.get("browser_download_url"):
        return None

    req = urllib.request.Request(
        sums_asset["browser_download_url"],
        headers={"User-Agent": "AnimeAv-Updater"},
    )
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            content = resp.read().decode("utf-8", errors="replace")
    except Exception:
        return None

    for line in content.splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and parts[-1].lstrip("*") == asset_name:
            return parts[0].lower()
    return None


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest().lower()


def check_for_update() -> dict:
    current = get_local_version()
    req = urllib.request.Request(
        GITHUB_LATEST_API,
        headers={"User-Agent": "AnimeAv-Updater", "Accept": "application/vnd.github+json"},
    )
    with urllib.request.urlopen(req, timeout=8) as resp:
        data = json.loads(resp.read().decode("utf-8"))

    latest = (data.get("tag_name") or current).strip().lstrip("vV")
    assets = data.get("assets") or []
    zip_asset = _pick_windows_zip_asset(assets)
    zip_url = zip_asset.get("browser_download_url") if zip_asset else None
    raw_name = zip_asset.get("name") if zip_asset else None
    zip_name = str(raw_name).strip() if raw_name else EXPECTED_WINDOWS_ZIP
    expected_sha256 = _fetch_expected_sha256(assets, zip_name) if zip_asset else None

    setup_asset = next(
        (
            a
            for a in assets
            if (a.get("name") or "").lower().endswith(".exe")
            and (
                "setup" in (a.get("name") or "").lower()
                or "installer" in (a.get("name") or "").lower()
            )
        ),
        None,
    )

    has_update = parse_version(latest) > parse_version(current)
    return {
        "current_version": current,
        "latest_version": latest,
        "has_update": has_update,
        "download_url": zip_url,
        "sha256": expected_sha256,
        "setup_url": setup_asset.get("browser_download_url") if setup_asset else None,
        "notes": data.get("body", ""),
    }


def start_onedir_update(
    zip_url: str, target_version: str, expected_sha256: str | None = None
) -> None:
    if not getattr(sys, "frozen", False):
        raise RuntimeError("La auto-actualización de carpeta solo aplica al ejecutable compilado.")
    if not zip_url:
        raise ValueError("No se encontró un paquete ZIP válido en el Release.")

    clean_ver = target_version.strip().lstrip("vV")
    app_dir = Path(sys.executable).resolve().parent
    exe_path = Path(sys.executable).resolve()
    work_dir = Path(tempfile.mkdtemp(prefix="animeav_upd_"))
    zip_path = work_dir / "update.zip"

    urllib.request.urlretrieve(zip_url, zip_path)
    if expected_sha256:
        actual_sha256 = _sha256_file(zip_path)
        if actual_sha256 != expected_sha256.lower():
            raise ValueError(
                "El hash SHA-256 del ZIP descargado no coincide con SHA256SUMS.txt."
            )

    script_path = work_dir / "apply_update.ps1"
    script_path.write_text(
        f"""
$ErrorActionPreference = "Stop"
$pidToWait = {os.getpid()}
$zipFile = "{zip_path}"
$extractDir = "{work_dir}\\extracted"
$appDir = "{app_dir}"
$exePath = "{exe_path}"
$targetVer = "{clean_ver}"

while (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue) {{
    Start-Sleep -Milliseconds 300
}}

Expand-Archive -Path $zipFile -DestinationPath $extractDir -Force

$nested = Join-Path $extractDir "AnimeAv"
$sourceDir = if (Test-Path (Join-Path $nested "AnimeAv.exe")) {{ $nested }} else {{ $extractDir }}

robocopy $sourceDir $appDir /E /NFL /NDL /NJH /NJS /XF "config.json" | Out-Null

if ($targetVer) {{
    Set-Content -Path (Join-Path $appDir "version.txt") -Value $targetVer -NoNewline -Encoding ASCII
    $internalDir = Join-Path $appDir "_internal"
    if (Test-Path $internalDir) {{
        Set-Content -Path (Join-Path $internalDir "version.txt") -Value $targetVer -NoNewline -Encoding ASCII
    }}
}}

Start-Process -FilePath $exePath -WorkingDirectory $appDir
""",
        encoding="utf-8",
    )

    subprocess.Popen(
        [
            "powershell.exe",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
            str(script_path),
        ],
        close_fds=True,
    )