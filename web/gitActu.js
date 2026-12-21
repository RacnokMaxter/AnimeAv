const STORAGE_CFG_KEY = "animeav_gitactu_cfg_v1";
const DISMISSED_KEY = "animeav_gitactu_dismissed_v1";
const EXPECTED_WINDOWS_ZIP = "AnimeAv-windows-x64.zip";

function normalizeVersion(v) {
    return String(v || "").replace(/^v/i, "").trim();
}

function readConfig() {
    const globalCfg = window.__ANIMEAV_GITHUB__ || {};
    let savedCfg = {};
    try {
        savedCfg = JSON.parse(localStorage.getItem(STORAGE_CFG_KEY) || "{}");
    } catch (_) {}
    return {
        owner: String(globalCfg.owner || savedCfg.owner || "RacnokMaxter").trim(),
        repo: String(globalCfg.repo || savedCfg.repo || "AnimeAv").trim(),
        currentVersion: normalizeVersion(globalCfg.currentVersion || savedCfg.currentVersion || ""),
        apiBase: String(globalCfg.apiBase || window.location.origin).trim(),
    };
}

export function setGitActuConfig({ owner, repo, currentVersion }) {
    try {
        localStorage.setItem(
            STORAGE_CFG_KEY,
            JSON.stringify({ owner, repo, currentVersion: normalizeVersion(currentVersion) })
        );
    } catch (_) {}
}

function compareVersions(latestRaw, currentRaw) {
    const parse = (v) =>
        normalizeVersion(v)
            .split(/[^0-9]+/)
            .filter(Boolean)
            .map((n) => Number(n));
    const a = parse(latestRaw);
    const b = parse(currentRaw);
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
        const x = a[i] || 0;
        const y = b[i] || 0;
        if (x > y) return 1;
        if (x < y) return -1;
    }
    return 0;
}

async function syncVersionFromBackend(cfg) {
    try {
        const res = await fetch(`${cfg.apiBase}/api/version`, { cache: "no-store" });
        if (!res.ok) return cfg.currentVersion;
        const data = await res.json();
        const ver = normalizeVersion(data?.version);
        if (ver) {
            cfg.currentVersion = ver;
            window.__ANIMEAV_GITHUB__ = Object.assign({}, window.__ANIMEAV_GITHUB__ || {}, {
                owner: cfg.owner,
                repo: cfg.repo,
                currentVersion: ver,
            });
            setGitActuConfig({ owner: cfg.owner, repo: cfg.repo, currentVersion: ver });
        }
    } catch (_) {}
    return cfg.currentVersion;
}

function pickWindowsZipAsset(assets) {
    return (
        assets.find((a) => a.name === EXPECTED_WINDOWS_ZIP) ||
        assets.find((a) => {
            const name = String(a.name || "").toLowerCase();
            return name.endsWith(".zip") && !name.includes("setup") && !name.includes("installer");
        }) ||
        null
    );
}

export async function checkGitHubRelease({ owner, repo, currentVersion, onUpdateAvailable }) {
    if (!owner || !repo || !currentVersion) return null;
    try {
        const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/latest`, {
            headers: { Accept: "application/vnd.github+json" },
        });
        if (!res.ok) return null;
        const release = await res.json();
        const latestTag = String(release.tag_name || "").trim();
        if (!latestTag || compareVersions(latestTag, currentVersion) <= 0) return null;

        const assets = Array.isArray(release.assets) ? release.assets : [];
        const apkAsset = assets.find((a) => /\.apk$/i.test(a.name || ""));
        const zipAsset = pickWindowsZipAsset(assets);
        const setupAsset = assets.find((a) => {
            const name = String(a.name || "").toLowerCase();
            return name.endsWith(".exe") && (name.includes("setup") || name.includes("installer"));
        });
        const info = {
            version: latestTag,
            notes: release.body || "",
            htmlUrl: release.html_url || "",
            apkUrl: apkAsset?.browser_download_url || "",
            zipUrl: zipAsset?.browser_download_url || "",
            setupUrl: setupAsset?.browser_download_url || "",
        };
        onUpdateAvailable?.(info);
        return info;
    } catch (_) {
        return null;
    }
}

function injectBannerStyles() {
    if (document.getElementById("gitactu-styles")) return;
    const style = document.createElement("style");
    style.id = "gitactu-styles";
    style.textContent = `
        .gitactu-banner {
            position: fixed;
            right: 18px;
            bottom: 18px;
            max-width: 380px;
            padding: 16px 18px;
            border-radius: 16px;
            background: #111827;
            border: 1px solid rgba(56, 189, 248, 0.42);
            box-shadow: 0 20px 44px rgba(2, 6, 23, 0.78);
            color: #f8fafc;
            z-index: 2000;
            display: flex;
            flex-direction: column;
            gap: 10px;
        }
        .gitactu-banner strong { font-size: 14px; }
        .gitactu-banner p { margin: 0; font-size: 12px; color: #cbd5e1; line-height: 1.45; }
        .gitactu-actions { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
        .gitactu-btn {
            padding: 8px 13px;
            border-radius: 10px;
            border: 1px solid rgba(148, 163, 184, 0.28);
            background: rgba(30, 41, 59, 0.9);
            color: #f8fafc;
            font-size: 12px;
            font-weight: 700;
            cursor: pointer;
        }
        .gitactu-btn.primary {
            background: linear-gradient(135deg, #0284c7, #4f46e5);
            border-color: transparent;
        }
    `;
    document.head.appendChild(style);
}

function isAndroidRuntime() {
    const ua = navigator.userAgent || "";
    return /android/i.test(ua) || Boolean(window.Capacitor?.isNativePlatform?.());
}

function showUpdateBanner(cfg, info, onToast) {
    try {
        if (sessionStorage.getItem(DISMISSED_KEY) === info.version) return;
    } catch (_) {}
    if (document.getElementById("gitactu-banner")) return;

    injectBannerStyles();
    const banner = document.createElement("div");
    banner.id = "gitactu-banner";
    banner.className = "gitactu-banner";
    banner.innerHTML = `
        <strong>Nueva versión disponible: ${info.version}</strong>
        <p>Actual: ${cfg.currentVersion}. ${isAndroidRuntime() ? "Descarga el APK para actualizar sin borrar tus datos." : "Aplica el paquete desde GitHub en este equipo."}</p>
        <div class="gitactu-actions">
            <button type="button" class="gitactu-btn" id="gitactu-later">Después</button>
            <button type="button" class="gitactu-btn primary" id="gitactu-apply">Actualizar ahora</button>
        </div>
    `;
    document.body.appendChild(banner);

    banner.querySelector("#gitactu-later")?.addEventListener("click", () => {
        try {
            sessionStorage.setItem(DISMISSED_KEY, info.version);
        } catch (_) {}
        banner.remove();
    });

    banner.querySelector("#gitactu-apply")?.addEventListener("click", async () => {
        const btn = banner.querySelector("#gitactu-apply");
        if (btn) btn.textContent = "Actualizando...";

        if (isAndroidRuntime()) {
            const targetUrl = info.apkUrl || info.htmlUrl;
            if (targetUrl) window.open(targetUrl, "_blank", "noopener,noreferrer");
            onToast?.("Abriendo descarga del APK...");
            banner.remove();
            return;
        }

        if (!info.zipUrl) {
            if (info.htmlUrl) window.open(info.htmlUrl, "_blank", "noopener,noreferrer");
            onToast?.("No hay ZIP de Windows en el Release; abriendo GitHub...");
            banner.remove();
            return;
        }

        try {
            const res = await fetch(`${cfg.apiBase}/api/update/apply`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ zip_url: info.zipUrl, version: info.version }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok) {
                if (info.htmlUrl) window.open(info.htmlUrl, "_blank", "noopener,noreferrer");
                onToast?.(data.detail || "Abre el Release en GitHub para actualizar");
                return;
            }
            onToast?.("Actualización aplicada. Recargando...");
            setTimeout(() => window.location.reload(), 1200);
        } catch (_) {
            if (info.htmlUrl) window.open(info.htmlUrl, "_blank", "noopener,noreferrer");
            onToast?.("No se pudo auto-aplicar en local");
        } finally {
            banner.remove();
        }
    });
}

export async function initGitActu({ onToast } = {}) {
    const cfg = readConfig();
    await syncVersionFromBackend(cfg);
    if (!cfg.owner || !cfg.repo || !cfg.currentVersion) return;
    return checkGitHubRelease({
        owner: cfg.owner,
        repo: cfg.repo,
        currentVersion: cfg.currentVersion,
        onUpdateAvailable: (info) => showUpdateBanner(cfg, info, onToast),
    });
}