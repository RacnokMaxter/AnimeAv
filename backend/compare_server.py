#!/usr/bin/env python3
"""Compara servidores de video (p. ej. Desu vs HLS) con mediciones reales.

Ejecútalo DESDE LA MÁQUINA donde corre tu backend (la que hace el proxy): ahí se ve
lo mismo que ve la app. Solo usa la librería estándar.

Modo 1: URLs directas (copiadas del log / debug["candidates"] / DevTools)
    python compare_servers.py \
        --url Desu=https://.../index.m3u8 \
        --url HLS=https://.../master.m3u8 \
        --referer https://jkanime.net/ --runs 3

Modo 2: a partir del episodio (usa resolver.py en modo exhaustivo y compara todo lo que responda)
    python compare_servers.py --episode https://jkanime.net/serie/12/ \
        [--registry mi_modulo:crear_registry] [--runs 3]

Mide, por servidor y por ejecución: qué referer / cabeceras aceptan, tiempo hasta la lista,
tiempo hasta el primer segmento, velocidad de descarga frente al bitrate del video (margen
para reproducir sin cortes), y si es VOD completo / cifrado / multicalidad.
"""

from __future__ import annotations

import argparse
import asyncio
import importlib
import json
import re
import socket
import statistics
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import parse_qs, urljoin, urlparse

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
TIMEOUT_S = 10.0


# ---------------------------------------------------------------------------
# HTTP mínimo con tiempos
# ---------------------------------------------------------------------------


def origin(url: str) -> str:
    p = urlparse(url)
    return f"{p.scheme}://{p.netloc}/" if p.scheme and p.netloc else ""


def fetch(url: str, referer: str | None, *, max_bytes: int, rng: str | None = None) -> dict:
    """GET que mide TTFB (hasta cabeceras) y tiempo total leyendo como mucho `max_bytes`."""
    headers = {"User-Agent": UA}
    if referer:
        headers["Referer"] = referer
    if rng:
        headers["Range"] = rng
    req = urllib.request.Request(url, headers=headers)
    out: dict = {"ok": False, "status": None, "ttfb": None, "total": None, "bytes": 0, "ctype": "", "body": b"", "error": ""}
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
            out["ttfb"] = time.perf_counter() - t0
            out["status"] = resp.status
            out["final_url"] = resp.geturl()
            out["ctype"] = (resp.headers.get("Content-Type") or "").lower()
            out["accept_ranges"] = (resp.headers.get("Accept-Ranges") or "").lower()
            out["clen"] = int(resp.headers.get("Content-Length") or 0) or None
            chunks, size = [], 0
            while size < max_bytes:
                chunk = resp.read(min(65536, max_bytes - size))
                if not chunk:
                    break
                chunks.append(chunk)
                size += len(chunk)
            out["body"] = b"".join(chunks)
            out["bytes"] = size
            out["total"] = time.perf_counter() - t0
            out["ok"] = 200 <= resp.status < 400
    except urllib.error.HTTPError as exc:
        out["status"], out["error"] = exc.code, f"HTTP {exc.code}"
        out["ttfb"] = out["total"] = time.perf_counter() - t0
    except (socket.timeout, TimeoutError):
        out["error"] = "timeout"
    except Exception as exc:  # DNS, TLS, reset...
        out["error"] = f"{type(exc).__name__}: {exc}"[:80]
    return out


def referer_variants(url: str, referer: str | None) -> list[tuple[str, str | None]]:
    seen, res = set(), []
    for name, ref in (
        ("referer dado", referer),
        ("origen del referer", origin(referer) if referer else None),
        ("origen del stream", origin(url)),
        ("sin referer", None),
    ):
        if ref not in seen:
            seen.add(ref)
            res.append((name, ref))
    return res


# ---------------------------------------------------------------------------
# Análisis HLS
# ---------------------------------------------------------------------------

_ATTR_RE = re.compile(r'([A-Z0-9\-]+)=("[^"]*"|[^,]*)')


def parse_attrs(line: str) -> dict[str, str]:
    return {k: v.strip('"') for k, v in _ATTR_RE.findall(line.split(":", 1)[1] if ":" in line else line)}


def parse_m3u8(text: str, base: str) -> dict:
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    info: dict = {"master": False, "variants": [], "segments": [], "target": None, "endlist": False, "key": None, "map": None}
    pending_variant: dict | None = None
    pending_dur: float | None = None
    for ln in lines:
        if ln.startswith("#EXT-X-STREAM-INF"):
            a = parse_attrs(ln)
            pending_variant = {"bandwidth": int(a.get("BANDWIDTH") or a.get("AVERAGE-BANDWIDTH") or 0), "res": a.get("RESOLUTION", "")}
            info["master"] = True
        elif ln.startswith("#EXT-X-TARGETDURATION"):
            info["target"] = float(ln.split(":", 1)[1])
        elif ln.startswith("#EXT-X-ENDLIST"):
            info["endlist"] = True
        elif ln.startswith("#EXT-X-KEY"):
            a = parse_attrs(ln)
            if a.get("METHOD", "NONE") != "NONE":
                info["key"] = a.get("METHOD")
        elif ln.startswith("#EXT-X-MAP"):
            uri = parse_attrs(ln).get("URI")
            info["map"] = urljoin(base, uri) if uri else None
        elif ln.startswith("#EXTINF"):
            try:
                pending_dur = float(ln.split(":", 1)[1].split(",", 1)[0])
            except ValueError:
                pending_dur = 0.0
        elif not ln.startswith("#"):
            uri = urljoin(base, ln)
            if pending_variant is not None:
                pending_variant["uri"] = uri
                info["variants"].append(pending_variant)
                pending_variant = None
            elif pending_dur is not None:
                info["segments"].append({"dur": pending_dur, "uri": uri})
                pending_dur = None
    return info


def pick_ref(url: str, referer: str | None, notes: list[str]) -> tuple[dict | None, str | None]:
    """Primer referer con el que la URL responde bien. Devuelve (respuesta, referer)."""
    for name, ref in referer_variants(url, referer):
        r = fetch(url, ref, max_bytes=2_000_000)
        notes.append(f"{name}: {'ok' if r['ok'] else (r['error'] or r['status'])}")
        if r["ok"]:
            return r, ref
    return None, None


def run_hls_once(url: str, referer: str | None, *, segments: int, seg_bytes: int, variant: str) -> dict:
    res: dict = {"ok": False, "why": "", "notes": []}
    t_start = time.perf_counter()
    r, ref = pick_ref(url, referer, res["notes"])
    if r is None:
        res["why"] = "ningún referer funcionó"
        return res
    res["referer_used"] = ref or "(ninguno)"
    res["playlist_ttfb"] = r["ttfb"]
    text = r["body"].decode("utf-8", "replace")
    if not text.lstrip().startswith("#EXTM3U"):
        # puede ser un vídeo directo (mp4) o algo que no es HLS
        if r["ctype"].startswith("video/") or url.lower().split("?")[0].endswith((".mp4", ".webm", ".mkv")):
            return run_direct_once(url, ref, res, t_start)
        res["why"] = f"no es una lista HLS (content-type {r['ctype'] or '?'})"
        return res

    info = parse_m3u8(text, r.get("final_url") or url)
    bandwidth = None
    if info["master"]:
        if not info["variants"]:
            res["why"] = "master sin variantes"
            return res
        vs = sorted(info["variants"], key=lambda v: v["bandwidth"])
        res["variants"] = [f"{v['res'] or '?'}@{v['bandwidth'] // 1000}k" for v in vs]
        chosen = vs[-1] if variant == "highest" else vs[0]
        bandwidth = chosen["bandwidth"] or None
        res["variant_tested"] = f"{chosen['res'] or '?'}@{(bandwidth or 0) // 1000}k"
        mr = fetch(chosen["uri"], ref, max_bytes=2_000_000)
        if not mr["ok"]:
            res["why"] = f"lista de la variante falló ({mr['error'] or mr['status']})"
            return res
        res["media_ttfb"] = mr["ttfb"]
        info = parse_m3u8(mr["body"].decode("utf-8", "replace"), chosen["uri"])
    if not info["segments"]:
        res["why"] = "lista sin segmentos"
        return res

    res["vod"] = info["endlist"]
    res["encrypted"] = info["key"]
    res["n_segments"] = len(info["segments"])
    res["duration_s"] = round(sum(s["dur"] for s in info["segments"]))

    speeds, ttfbs, margins = [], [], []
    for i, seg in enumerate(info["segments"][:segments]):
        sr = fetch(seg["uri"], ref, max_bytes=seg_bytes)
        if not sr["ok"]:
            res["why"] = f"segmento {i + 1} falló ({sr['error'] or sr['status']})"
            return res
        if i == 0:
            res["first_segment_at"] = time.perf_counter() - t_start  # ≈ tiempo hasta poder pintar el primer frame
        ttfbs.append(sr["ttfb"])
        dl_time = max((sr["total"] or 0) - (sr["ttfb"] or 0), 1e-6)
        bps = sr["bytes"] * 8 / dl_time
        speeds.append(bps)
        # Bitrate del contenido: del master, o estimado con el tamaño real del segmento si se leyó entero.
        content_bps = bandwidth
        if not content_bps and sr.get("clen") and seg["dur"] and sr["bytes"] >= sr["clen"]:
            content_bps = sr["clen"] * 8 / seg["dur"]
        if content_bps:
            margins.append(bps / content_bps)
    res["seg_ttfb"] = statistics.median(ttfbs)
    res["mbps"] = statistics.median(speeds) / 1e6
    if margins:
        res["margin"] = statistics.median(margins)
    res["ok"] = True
    return res


def run_direct_once(url: str, ref: str | None, res: dict, t_start: float) -> dict:
    """Vídeo directo (mp4): comprueba Range (seek) y velocidad sobre 2 MB."""
    r = fetch(url, ref, max_bytes=2_000_000, rng="bytes=0-2097151")
    if not r["ok"]:
        res["why"] = f"mp4 falló ({r['error'] or r['status']})"
        return res
    res["direct"] = True
    res["seekable"] = r["status"] == 206 or "bytes" in r.get("accept_ranges", "")
    res["first_segment_at"] = time.perf_counter() - t_start
    res["seg_ttfb"] = r["ttfb"]
    dl = max((r["total"] or 0) - (r["ttfb"] or 0), 1e-6)
    res["mbps"] = r["bytes"] * 8 / dl / 1e6
    res["ok"] = True
    return res


# ---------------------------------------------------------------------------
# Comparación
# ---------------------------------------------------------------------------


def med(xs: list[float]) -> float | None:
    return statistics.median(xs) if xs else None


def p95(xs: list[float]) -> float | None:
    if not xs:
        return None
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(round(0.95 * (len(xs) - 1))))]


def summarize(label: str, runs: list[dict]) -> dict:
    ok = [r for r in runs if r["ok"]]
    s: dict = {"label": label, "runs": len(runs), "success": len(ok) / len(runs) if runs else 0.0}
    s["first_med"] = med([r["first_segment_at"] for r in ok if "first_segment_at" in r])
    s["first_p95"] = p95([r["first_segment_at"] for r in ok if "first_segment_at" in r])
    s["mbps"] = med([r["mbps"] for r in ok if "mbps" in r])
    s["margin"] = med([r["margin"] for r in ok if "margin" in r])
    last = (ok or runs)[-1] if runs else {}
    for k in ("referer_used", "variants", "variant_tested", "vod", "encrypted", "n_segments", "duration_s", "direct", "seekable"):
        if k in last:
            s[k] = last[k]
    failed = [r for r in runs if not r["ok"]]
    s["why"] = failed[-1].get("why", "") if failed else ""
    s["notes"] = failed[-1].get("notes", []) if failed else []
    return s


def fmt(x, nd=2, unit=""):
    return "—" if x is None else f"{x:.{nd}f}{unit}"


def verdict(sums: list[dict]) -> list[str]:
    lines: list[str] = []
    usable = [s for s in sums if s["success"] > 0]
    if not usable:
        return ["Ningún servidor respondió. Revisa los motivos de arriba (referer / bloqueo / URL caducada)."]

    def key(s):
        margin_ok = (s["margin"] or 0) >= 1.5 if s["margin"] is not None else True
        return (-s["success"], not margin_ok, s["first_med"] if s["first_med"] is not None else 1e9)

    ranked = sorted(usable, key=key)
    best = ranked[0]
    lines.append(f"Más conveniente en esta medición: {best['label']}")
    for s in ranked:
        reasons = []
        if s["success"] < 1:
            reasons.append(f"falló en {round((1 - s['success']) * s['runs'])} de {s['runs']} ejecuciones")
        if s["margin"] is not None and s["margin"] < 1.5:
            reasons.append(f"margen de velocidad bajo ({s['margin']:.1f}x; <1.5x se corta)")
        if s.get("encrypted"):
            reasons.append(f"cifrado {s['encrypted']} (el proxy debe reenviar la clave)")
        if s.get("vod") is False and not s.get("direct"):
            reasons.append("lista sin #EXT-X-ENDLIST (no es VOD completo)")
        if s.get("direct") and not s.get("seekable"):
            reasons.append("sin soporte Range: no se podrá saltar/buscar")
        lines.append(f"  - {s['label']}: " + ("; ".join(reasons) if reasons else "sin problemas detectados"))
    lines.append("Regla práctica: gana el que acierta el 100%, tiene margen ≥1.5x y menor tiempo hasta el primer segmento.")
    lines.append("Si Desu es el preferido, basta con que acierte siempre y tenga margen suficiente; HLS solo compensa si Desu falla o va justo.")
    return lines


def print_report(sums: list[dict]) -> None:
    print("\n" + "=" * 78)
    hdr = f"{'servidor':<14}{'éxito':>7}{'1er seg (med)':>15}{'1er seg (p95)':>15}{'Mbit/s':>9}{'margen':>9}"
    print(hdr)
    print("-" * len(hdr))
    for s in sums:
        print(
            f"{s['label']:<14}{s['success'] * 100:>6.0f}%{fmt(s['first_med'], 2, 's'):>15}{fmt(s['first_p95'], 2, 's'):>15}"
            f"{fmt(s['mbps'], 1):>9}{fmt(s['margin'], 1, 'x'):>9}"
        )
    print()
    for s in sums:
        extra = []
        if s.get("referer_used") is not None:
            extra.append(f"referer válido: {s['referer_used']}")
        if s.get("variants"):
            extra.append("calidades: " + ", ".join(s["variants"]))
        if s.get("variant_tested"):
            extra.append(f"probada: {s['variant_tested']}")
        if s.get("n_segments"):
            extra.append(f"{s['n_segments']} segmentos (~{s['duration_s']}s), VOD={'sí' if s.get('vod') else 'no'}")
        if s.get("encrypted"):
            extra.append(f"cifrado {s['encrypted']}")
        print(f"[{s['label']}] " + (" | ".join(extra) if extra else ""))
        if s["why"]:
            print(f"    fallo: {s['why']}")
        if s["success"] < 1 and s["notes"]:
            for n in s["notes"]:
                print(f"    intento: {n}")
    print("\n" + "\n".join(verdict(sums)))
    print("\nNota: medido desde ESTA red. Una sola prueba no es concluyente; usa --runs 5 y repite a distintas horas.")


def analyze(targets: list[tuple[str, str, str | None]], runs: int, segments: int, seg_bytes: int, variant: str) -> None:
    sums = []
    for label, url, referer in targets:
        print(f"→ probando {label}: {url[:100]}{'…' if len(url) > 100 else ''}")
        rs = []
        for i in range(runs):
            rr = run_hls_once(url, referer, segments=segments, seg_bytes=seg_bytes, variant=variant)
            print(f"    ejecución {i + 1}/{runs}: {'ok' if rr['ok'] else 'FALLÓ — ' + rr.get('why', '')}")
            rs.append(rr)
        sums.append(summarize(label, rs))
    print_report(sums)


# ---------------------------------------------------------------------------
# Modo --episode
# ---------------------------------------------------------------------------


def load_registry(spec: str | None):
    if not spec:
        return None
    here = Path(__file__).resolve().parent
    for folder in (here, here.parent, Path.cwd()):
        if str(folder) not in sys.path:
            sys.path.append(str(folder))
    mod, _, attr = spec.partition(":")
    obj = getattr(importlib.import_module(mod), attr or "registry")
    return obj() if callable(obj) and not hasattr(obj, "get") else obj


def _import_resolver():
    """Importa resolver.py desde la carpeta del script o desde la superior (p. ej. backend/)."""
    here = Path(__file__).resolve().parent
    for folder in (here, here.parent, Path.cwd()):
        if (folder / "resolver.py").exists():
            if str(folder) not in sys.path:
                sys.path.insert(0, str(folder))
            break
    try:
        return importlib.import_module("resolver")
    except ImportError as exc:
        sys.exit(f"No pude importar resolver.py (¿tienes httpx instalado en este entorno?): {exc}")


def episode_targets(url: str, registry_spec: str | None) -> list[tuple[str, str, str | None]]:
    resolver = _import_resolver()
    out = asyncio.run(resolver.resolve_episode_candidates(url, load_registry(registry_spec), exhaustive=True))
    dbg = out["debug"]
    print(f"Resolver: {len(out['candidates'])} candidatos en {dbg['elapsed_ms']} ms (registry_a={dbg['registry_a']}, "
          f"registry_b={dbg['registry_b']}, embeds={dbg['raw_embeds']})\n")
    for c in out["candidates"]:
        print(f"  {c['server']:<14}{c['mode']:<8}{('vivo' if c.get('alive') else ('?' if c.get('alive') is None else 'MUERTO')):<8}{(c.get('latency_ms') if c.get('latency_ms') is not None else '?')!s:>6} ms  score={c.get('score')}")
    if dbg.get("trace"):
        print("\nTRACE de servidores preferidos (Desu/VOE): por qué funcionan o fallan")
        for u, notes in dbg["trace"].items():
            print(f"  {u[:110]}")
            for n in notes:
                print(f"      · {n}")
    targets, seen = [], {}
    for c in out["candidates"]:
        if c.get("mode") != "stream" or not c.get("alive"):
            continue
        n = seen[c["server"]] = seen.get(c["server"], 0) + 1
        label = c["server"] if n == 1 else f"{c['server']}#{n}"
        ref = (parse_qs(urlparse(c.get("proxy_url", "")).query).get("referer") or [None])[0]
        targets.append((label, c["url"], ref))
    if not targets:
        sys.exit("\nNo hay streams directos vivos que comparar (mira el TRACE de arriba).")
    print()
    return targets


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", action="append", default=[], metavar="ETIQUETA=URL", help="stream a probar (repetible)")
    ap.add_argument("--referer", help="referer para las --url (p. ej. la página del episodio)")
    ap.add_argument("--episode", help="URL del episodio: usa resolver.py y compara todo lo que responda")
    ap.add_argument("--registry", help="módulo:callable que devuelve tu registry de providers (modo --episode)")
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--segments", type=int, default=3, help="segmentos a descargar por ejecución")
    ap.add_argument("--seg-bytes", type=int, default=4_000_000, help="tope de bytes por segmento")
    ap.add_argument("--variant", choices=("highest", "lowest"), default="highest")
    args = ap.parse_args()

    targets: list[tuple[str, str, str | None]] = []
    if args.episode:
        targets += episode_targets(args.episode, args.registry)
    for item in args.url:
        label, sep, u = item.partition("=")
        if not sep:
            ap.error("--url debe ser ETIQUETA=URL")
        targets.append((label, u, args.referer))
    if not targets:
        ap.error("indica --episode o al menos una --url")
    analyze(targets, args.runs, args.segments, args.seg_bytes, args.variant)


if __name__ == "__main__":
    main()