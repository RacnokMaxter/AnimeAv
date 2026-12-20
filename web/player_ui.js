import { PlayerEngine } from "/player_engine.js";

const JUNK_SERVER_PATTERNS = [/uns\.bio/i, /zilla-networks/i, /doubleclick/i, /googlesyndication/i, /^https?:\/\//i];

function sanitizeServers(raw) {
    const seen = new Set();
    const clean = [];
    for (const srv of Array.isArray(raw) ? raw : []) {
        const label = String(srv?.server || "").trim();
        const target = String(srv?.proxy_url || srv?.url || "").trim();
        if (!target || !label || JUNK_SERVER_PATTERNS.some((rx) => rx.test(label))) continue;
        const key = `${label.toLowerCase()}|${target.replace(/&referer=.*$/i, "")}`;
        if (seen.has(key)) continue;
        seen.add(key);
        clean.push({ ...srv, server: label });
    }
    return clean;
}

const IS_ANDROID = /Android/i.test(navigator.userAgent || "");
const POPUP_SERVER = /upn|uns\./i;
const ANDROID_ONLY = /voe|upn/i;

function serverKey(srv) {
    return String(srv.server || "").toLowerCase().replace(/[^a-z0-9]+/g, "").replace(/\d+$/, "") || "servidor";
}

// Agrupa candidatos del mismo servidor (mismo nombre) en un solo botón; conserva el orden de prioridad.
function groupServers(list) {
    const groups = new Map();
    for (const srv of list) {
        const k = serverKey(srv);
        if (!groups.has(k)) groups.set(k, { label: srv.server, items: [] });
        groups.get(k).items.push(srv);
    }
    return [...groups.values()];
}

export function createPlayerController({ apiBase, refs, cache, getRoomContext, onSaveState, onScrub }) {
    let playbackToken = 0;
    let serverBarEl = null;
    let statusEl = null;
    const btnByCand = new Map();
    const serversCache = new Map(); // epUrl -> Promise<servers[]> (también sirve de prefetch)

    function fetchServers(epUrl) {
        const hit = serversCache.get(epUrl);
        if (hit) return hit;
        const provider = /jkanime/i.test(epUrl) ? "jkanime" : "animeav1";
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 14000); // el resolver tiene un presupuesto de 9 s
        const p = fetch(`${apiBase}/api/extract`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: ctrl.signal,
            body: JSON.stringify({ url: epUrl, provider }),
        })
            .then(async (res) => {
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                let list = sortServers(sanitizeServers((await res.json()).servers));
                if (IS_ANDROID) list = list.filter((s) => ANDROID_ONLY.test(`${s.server || ""} ${s.url || ""}`));
                if (!list.length) throw new Error("sin servidores");
                return list;
            })
            .catch((err) => { serversCache.delete(epUrl); throw err; })
            .finally(() => clearTimeout(t));
        serversCache.set(epUrl, p);
        if (serversCache.size > 30) serversCache.delete(serversCache.keys().next().value);
        return p;
    }
    function prefetch(epUrl) {
        if (epUrl && !serversCache.has(epUrl)) fetchServers(epUrl).catch(() => {});
    }

    // Precarga en segundo plano los siguientes capítulos: lista de servidores (queda en caché del backend y del
    // navegador) y el manifiesto del primer stream, para que al elegirlos arranquen casi al instante.
    let preloadToken = 0;
    async function preloadAhead(urls, token) {
        const myPreload = ++preloadToken;
        for (const u of urls.filter(Boolean)) {
            if (myPreload !== preloadToken || token !== playbackToken) return;
            try {
                const list = await fetchServers(u);
                if (myPreload !== preloadToken || token !== playbackToken) return;
                const first = list.find((c) => c.mode === "stream" && c.proxy_url);
                if (first) await fetch(`${apiBase}${first.proxy_url}`, { priority: "low" }).then((r) => r.text()).catch(() => {});
            } catch (_) { /* un fallo al precargar no afecta al capítulo actual */ }
        }
    }

    const engine = new PlayerEngine({
        apiBase,
        videoEl: refs.watchVideo,
        placeholderEl: refs.playerPlaceholder,
        onStatus: (msg, isError) => setStatus(POPUP_SERVER.test(msg) && !isError ? `${msg} · ⚠ UPNshare puede abrir ventanas emergentes (bloqueadas)` : msg, isError),
        onPick: (cand) => {
            btnByCand.forEach((b) => b.classList.remove("active"));
            btnByCand.get(cand)?.classList.add("active");
        },
        onSyncMedia: (url, title) => {
            onSaveState({ episodeUrl: url });
            const ctx = getRoomContext();
            if (!ctx.roomSession.applyingRemote && ctx.roomSession.isConnected) {
                ctx.roomSession.sendMediaChange(url, title || ctx.getMedia()?.title || url, ctx.getMedia()?.url || url);
            }
        },
    });

    function clearPlaceholder() {
        if (!refs.playerPlaceholder) return;
        refs.playerPlaceholder.textContent = "";
        refs.playerPlaceholder.classList.add("hidden");
        refs.playerPlaceholder.style.pointerEvents = "none";
    }

    function hideListaLabel() {
        const roots = [refs.watchSide, refs.watchView].filter(Boolean);
        for (const root of roots) {
            root.querySelectorAll("span, a, button, small, div, label, strong").forEach((el) => {
                if (el.closest("#side-episodes") || el.closest("#av-server-bar")) return;
                if (el.children.length === 0 && el.textContent?.trim().toLowerCase() === "lista") {
                    el.remove();
                }
            });
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            const toClear = [];
            let node;
            while ((node = walker.nextNode())) {
                if (node.parentElement?.closest("#side-episodes, #av-server-bar")) continue;
                if (String(node.nodeValue || "").trim().toLowerCase() === "lista") {
                    toClear.push(node);
                }
            }
            toClear.forEach((n) => { n.nodeValue = ""; });
        }
    }

    const RANKS = [/desu|jkanime/i, /upn|uns\./i, /voe/i, /hls|m3u8/i];
    function rankOf(s) {
        const i = RANKS.findIndex((rx) => rx.test(`${s.server || ""} ${s.url || ""}`));
        return i < 0 ? 9 : i;
    }
    // Prioridad: Desu → UPNshare → VOE → HLS → resto; streams antes que embeds dentro de cada uno.
    function sortServers(list) {
        return list
            .map((s, i) => ({ s, i }))
            .sort((a, b) => rankOf(a.s) - rankOf(b.s) || (a.s.mode === "stream" ? 0 : 1) - (b.s.mode === "stream" ? 0 : 1) || a.i - b.i)
            .map((x) => x.s);
    }

    function setStatus(msg, isError = false) {
        if (!statusEl) return;
        statusEl.textContent = msg || "";
        statusEl.style.color = isError ? "#fca5a5" : "#94a3b8";
    }

    function ensureBars() {
        const box = refs.watchVideo?.parentElement;
        if (!statusEl && box) {
            statusEl = document.createElement("div");
            statusEl.id = "av-play-status";
            statusEl.style.cssText = "margin:8px 0 0;font-size:12px;line-height:1.4;color:#94a3b8;";
            box.insertAdjacentElement("afterend", statusEl);
        }
        if (!serverBarEl && statusEl) {
            serverBarEl = document.createElement("div");
            serverBarEl.id = "av-server-bar";
            serverBarEl.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;margin:10px 0;";
            statusEl.insertAdjacentElement("afterend", serverBarEl);
        }
    }

    async function playWithFailover(epUrl, title, nextUrls = []) {
        const token = ++playbackToken;
        engine.session++; engine.clear(); // corta de inmediato el episodio anterior (no sigue sonando mientras carga)
        ensureBars();
        if (serverBarEl) serverBarEl.innerHTML = "";
        btnByCand.clear();
        clearPlaceholder();
        setStatus("Buscando servidores…");

        let servers = [];
        try {
            servers = await fetchServers(epUrl);
        } catch (err) {
            setStatus(`No se pudo obtener servidores (${err?.name === "AbortError" ? "timeout 14 s" : err?.message || err})`, true);
        }
        if (token !== playbackToken) return;

        // Un botón por servidor (sin duplicados). Cada botón prueba solo los candidatos de ese servidor.
        // En Android no se muestra la barra: se reproduce automático con VOE / UPNshare.
        if (!IS_ANDROID) {
            groupServers(servers).forEach((g, idx) => {
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "btn-outline";
                btn.textContent = g.label || `Servidor ${idx + 1}`;
                if (POPUP_SERVER.test(g.label || "")) {
                    btn.textContent += " ⚠";
                    btn.title = "Este servidor puede abrir ventanas emergentes (se bloquean automáticamente)";
                }
                btn.addEventListener("click", async () => {
                    const ok = await engine.playCandidates(g.items, epUrl, title);
                    if (ok) clearPlaceholder();
                    onScrub(refs.watchView || document.body);
                });
                g.items.forEach((c) => btnByCand.set(c, btn));
                serverBarEl?.appendChild(btn);
            });
        }

        // Reproducción automática con failover.
        let ok = false;
        if (servers.length) ok = await engine.playCandidates(servers, epUrl, title, { silent: true });
        if (token !== playbackToken) return;
        if (!ok && !IS_ANDROID) ok = await engine.playEpisode(epUrl, title).catch(() => false);
        if (token !== playbackToken) return;

        if (ok) clearPlaceholder();
        hideListaLabel();
        onScrub(refs.watchView || document.body);
        if (ok) preloadAhead(nextUrls, token); // mientras se ve este capítulo, precarga los siguientes
    }

    async function openAnime(item, opts = {}) {
        const { broadcast = false, targetEpisodeUrl = "", position = 0, playing = false, episodesOverride = null } = opts;
        const { mainView, watchView, watchSide, watchAnimeTitle, watchEpTitle, sideEpisodes, watchVideo } = refs;
        const ctx = getRoomContext();
        ctx.setMedia(item, targetEpisodeUrl || item.url || "");
        ctx.detailView.hide();
        ctx.userMenu.hideListsView();
        ctx.closeRoomPanel();
        mainView?.classList.add("hidden");
        watchView?.classList.remove("hidden");
        watchSide?.classList.remove("hidden");
        document.body.classList.add("av-watch-mode");
        document.getElementById("av-play-bg")?.classList.add("is-watch-hidden");
        ctx.hideLoadMore();
        engine.invalidate();
        clearPlaceholder();
        hideListaLabel();

        if (watchAnimeTitle) watchAnimeTitle.textContent = item.title || "";
        if (watchEpTitle) watchEpTitle.textContent = "Episodio 1";
        if (sideEpisodes) sideEpisodes.innerHTML = "";

        let eps = Array.isArray(episodesOverride) ? episodesOverride : cache.read(`episodes_all:${item.url}`) || cache.read(`episodes:${item.url}`) || [];
        if (!eps.length && item.url) {
            try {
                const prov = /jkanime/i.test(item.url) ? "jkanime" : "animeav1";
                const res = await fetch(`${apiBase}/api/anime/episodes?provider=${prov}&url=${encodeURIComponent(item.url)}&all=1`);
                if (res.ok) {
                    const payload = await res.json();
                    eps = Array.isArray(payload) ? payload : (payload?.episodes || payload?.items || []);
                    if (eps.length) cache.write(`episodes_all:${item.url}`, eps);
                }
            } catch (_) {}
        }

        const nextOf = (url) => { const i = eps.findIndex((e) => e.url === url); return i >= 0 ? eps.slice(i + 1, i + 3).map((e) => e.url) : []; };
        const playTarget = async (epUrl, epTitle) => {
            ctx.setMedia(item, epUrl);
            onSaveState({ view: "watch", mediaItem: item, episodeUrl: epUrl, position });
            ctx.roomSession.applyingRemote = !broadcast;
            await playWithFailover(epUrl, item.title, nextOf(epUrl));
            hideListaLabel();
            ctx.roomSession.applyingRemote = false;
            await ctx.syncVideo(watchVideo, position, playing);
            if (broadcast) ctx.roomSession.sendMediaChange(epUrl, item.title || epTitle, item.url);
        };

        if (!eps.length) { await playTarget(targetEpisodeUrl || item.url, item.title); return; }

        const activeIdx = Math.max(0, eps.findIndex((e) => e.url === targetEpisodeUrl));
        const frag = document.createDocumentFragment();
        eps.forEach((ep, idx) => {
            const btn = document.createElement("button");
            btn.className = "side-ep" + (idx === activeIdx ? " active" : "");
            btn.textContent = ep.number ?? String(idx + 1);
            const warm = () => prefetch(ep.url);
            btn.addEventListener("pointerenter", warm);
            btn.addEventListener("touchstart", warm, { passive: true });
            btn.addEventListener("click", () => {
                sideEpisodes?.querySelectorAll(".side-ep").forEach((b) => b.classList.remove("active"));
                btn.classList.add("active");
                const epTitle = ep.title || `Episodio ${ep.number || idx + 1}`;
                if (watchEpTitle) watchEpTitle.textContent = epTitle;
                playTarget(ep.url, epTitle);
            });
            frag.appendChild(btn);
        });
        sideEpisodes?.appendChild(frag);
        const sel = eps[activeIdx];
        if (watchEpTitle) watchEpTitle.textContent = sel.title || `Episodio ${sel.number || activeIdx + 1}`;
        await playTarget(sel.url, sel.title);
    }

    return { engine, openAnime, invalidate: () => { playbackToken += 1; engine.invalidate(); } };
}