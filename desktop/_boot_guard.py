import os, sys, traceback
from pathlib import Path

log_dir = Path(os.environ.get("LOCALAPPDATA", ".")) / "AnimeAv"
log_dir.mkdir(parents=True, exist_ok=True)
log_file = log_dir / "startup.log"

base_dir = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent.parent))
for p in (base_dir, base_dir / "backend", base_dir / "desktop"):
    if p.exists() and str(p) not in sys.path:
        sys.path.insert(0, str(p))

def _log(msg):
    with open(log_file, "a", encoding="utf-8") as f:
        f.write(msg + "\n")

_log(f"BOOT base={base_dir} web_exists={(base_dir / 'web').exists()} argv={sys.argv}")
