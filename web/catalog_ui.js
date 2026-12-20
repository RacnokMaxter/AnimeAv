import { fetchAnimeMetadata, mapMediaFormatLabel } from "/anime_synopsis.js";
import {
    CATEGORIES,
    extractTodayRelease,
    filterItemsByCategory,
    fetchCategoryFromBridge,
} from "/catalog_filters.js";

export { CATEGORIES };

// Módulos opcionales: si /search_pill.js o /account_room_ui.js no existen en web/, la app NO se rompe
// (un import estático fallido tumbaba catalog_ui.js y, con él, toda la app).
function loadOptional(path) {
    return import(path).catch(() => null);
}

const BATCH_SIZE = 15;
const ANIM_PREF_KEY = "animeav_anim_enabled_v1";

function isAndroidDevice() {
    if (typeof navigator === "undefined") return false;
    return /Android/i.test(navigator.userAgent || "");
}

function createGlobalAudio() {
    let ctx = null;
    const ensure = () => {
        if (typeof window === "undefined") return null;
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        if (!ctx) ctx = new AC();
        if (ctx.state === "suspended") ctx.resume().catch(() => {});
        return ctx;
    };

    const tone = (freq, duration = 0.04, type = "sine", gainPeak = 0.04, slideTo = null) => {
        const audio = ensure();
        if (!audio) return;
        const now = audio.currentTime;
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, now);
        if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, now + duration);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.007);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
        osc.connect(gain);
        gain.connect(audio.destination);
        osc.start(now);
        osc.stop(now + duration + 0.01);
    };

    const warmPulse = (freq, duration, gainPeak, delay = 0, cutoff = 1150) => {
        const audio = ensure();
        if (!audio) return;
        const now = audio.currentTime + delay;
        const osc = audio.createOscillator();
        const filter = audio.createBiquadFilter();
        const gain = audio.createGain();

        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now);

        filter.type = "lowpass";
        filter.frequency.setValueAtTime(cutoff, now);
        filter.frequency.exponentialRampToValueAtTime(Math.max(260, cutoff * 0.45), now + duration);
        filter.Q.setValueAtTime(0.5, now);

        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(gainPeak, now + 0.025);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

        osc.connect(filter);
        filter.connect(gain);
        gain.connect(audio.destination);
        osc.start(now);
        osc.stop(now + duration + 0.02);
    };

    return {
        click: () => tone(620, 0.036, "triangle", 0.042, 300),
        hover: () => tone(860, 0.022, "sine", 0.013, 1020),
        swipe: (dir = 1) => tone(dir > 0 ? 410 : 540, 0.075, "sine", 0.035, dir > 0 ? 670 : 320),
        search: () => tone(520, 0.055, "triangle", 0.03, 760),
        type: () => tone(740, 0.018, "sine", 0.012, 820),
        enter: () => {
            warmPulse(293.66, 0.24, 0.022, 0, 1050);
            warmPulse(440.0, 0.34, 0.018, 0.075, 1300);
        },
        exit: () => {
            warmPulse(440.0, 0.22, 0.02, 0, 1100);
            warmPulse(293.66, 0.32, 0.016, 0.075, 850);
        },
    };
}

export function createCatalogController(deps) {
    const { apiBase, logoDataUrl, refs, cache, onToast, onOpenDetail, onSaveState } = deps;
    const sfx = createGlobalAudio();
    const androidDevice = isAndroidDevice();
    const hydrateCache = new Map();
    const hydrateQueue = [];
    let activeHydrates = 0;
    let requestToken = 0;
    let loadingMore = false;
    let hasMorePages = true;
    let pulseTimer = null;
    let animEnabled = (() => {
        try {
            const v = localStorage.getItem(ANIM_PREF_KEY);
            return v === null ? true : v === "1";
        } catch (_) {
            return true;
        }
    })();

    let state = {
        page: 1,
        search: "",
        items: [],
        ordered: [],
        visibleCount: BATCH_SIZE,
        categoryIndex: 0,
        hasUsedRightArrow: false,
        hasExpandedCatalog: false,
    };

    let ambientBg = null;
    let ambientCanvas = null;
    let ambientRaf = 0;
    let pointerTarget = { x: 0.5, y: 0.5 };
    let pointerSmooth = { x: 0.5, y: 0.5 };
    let waveBoost = 0;
    let waveShift = 0;
    let typingEnergy = 0;
    let lastTypeSoundAt = 0;
    const ripples = [];

    let navArrowsWrap = null;
    let arrowLeftBtn = null;
    let filterBar = null;
    let filterBtn = null;
    let animToggleBtn = null;
    let filterModal = null;
    let loadMoreWrap = null;
    let loadMoreBtn = null;
    let scrollBound = false;
    let globalBound = false;

    function syncPlatformClass() {
        document.body.classList.toggle("av-android", androidDevice);
    }

    function isWatchActive() {
        const wv = refs.watchView || document.getElementById("watch-view");
        return Boolean(wv && !wv.classList.contains("hidden"));
    }

    function isDetailOrWatchActive() {
        const dv = refs.detailView || document.getElementById("anime-detail-view");
        const detailVisible = Boolean(dv && !dv.classList.contains("hidden") && dv.style.display !== "none");
        return isWatchActive() || detailVisible;
    }

    function isMainTodayStage() {
        const cat = CATEGORIES[state.categoryIndex % CATEGORIES.length] || CATEGORIES[0];
        return !isSearching() && state.page === 1 && cat.id === "all" && !state.hasUsedRightArrow && !state.hasExpandedCatalog;
    }

    function syncAmbientVisibility() {
        if (!ambientBg) return;
        const hideForWatch = isWatchActive();
        ambientBg.classList.toggle("is-watch-hidden", hideForWatch);
        ambientBg.classList.toggle("is-paused", !animEnabled || hideForWatch);
    }

    function syncAnimMode() {
        document.body.classList.toggle("av-anim-off", !animEnabled);
        if (animToggleBtn) animToggleBtn.textContent = animEnabled ? "Animación: ON" : "Animación: OFF";
        syncAmbientVisibility();
    }

    function addRipple(clientX, clientY, strength = 1) {
        if (!ambientCanvas || !animEnabled || isWatchActive()) return;
        const w = window.innerWidth || 1280;
        const h = window.innerHeight || 720;
        ripples.push({
            x: Number.isFinite(clientX) ? clientX : w * 0.5,
            y: Number.isFinite(clientY) ? clientY : h * 0.5,
            r: 12,
            maxR: Math.max(w, h) * 0.32,
            alpha: 0.35 * strength,
        });
        if (ripples.length > 8) ripples.shift();
    }

    function triggerAmbient(mode = "idle", dir = 1, clientX = null, clientY = null) {
        if (!ambientBg || !animEnabled || isWatchActive()) return;
        ambientBg.dataset.mode = mode;
        const deltaBoost = mode === "swipe" ? 1.5 : mode === "type" ? 0.65 : mode === "search" ? 1.2 : 0.9;
        waveBoost = Math.min(2.4, waveBoost + deltaBoost);
        if (mode === "type") typingEnergy = Math.min(1.8, typingEnergy + 0.45);
        waveShift += dir * (mode === "swipe" ? 0.9 : mode === "type" ? 0.14 : 0.25);
        addRipple(clientX, clientY, mode === "swipe" ? 1.2 : mode === "type" ? 0.55 : 0.85);
        clearTimeout(pulseTimer);
        pulseTimer = setTimeout(() => {
            if (ambientBg) ambientBg.dataset.mode = "idle";
        }, 450);
    }

    function startPlayCanvas() {
        if (!ambientCanvas || ambientRaf) return;
        const ctx = ambientCanvas.getContext("2d");
        if (!ctx) return;

        const resize = () => {
            const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
            const w = window.innerWidth || 1280;
            const h = window.innerHeight || 720;
            ambientCanvas.width = Math.floor(w * dpr);
            ambientCanvas.height = Math.floor(h * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        };
        resize();
        window.addEventListener("resize", resize, { passive: true });

        let t = 0;
        const frame = () => {
            ambientRaf = requestAnimationFrame(frame);
            if (!animEnabled || isWatchActive()) return;

            const w = window.innerWidth || 1280;
            const h = window.innerHeight || 720;
            pointerSmooth.x += (pointerTarget.x - pointerSmooth.x) * 0.06;
            pointerSmooth.y += (pointerTarget.y - pointerSmooth.y) * 0.06;
            waveBoost = Math.max(0, waveBoost * 0.955 - 0.005);
            typingEnergy = Math.max(0, typingEnergy * 0.93 - 0.004);
            t += 0.016 + waveBoost * 0.032 + typingEnergy * 0.025;

            ctx.fillStyle = "#05070c";
            ctx.fillRect(0, 0, w, h);

            const px = pointerSmooth.x * w;
            const py = pointerSmooth.y * h;
            const centerY = h * 0.52 + (pointerSmooth.y - 0.5) * 44;
            const amp = 14 + waveBoost * 24 + typingEnergy * 18;
            const phaseShift = waveShift * 0.7 + (pointerSmooth.x - 0.5) * 2.4;

            ctx.save();
            ctx.beginPath();
            for (let x = -24; x <= w + 24; x += 10) {
                const dist = Math.abs(x - px);
                const pointerLift = Math.exp(-(dist * dist) / 36000) * (py - centerY) * 0.24;
                const jitter = typingEnergy > 0.02 ? Math.sin(x * 0.06 + t * 5.2) * typingEnergy * 7 : 0;
                const y =
                    centerY +
                    pointerLift +
                    jitter +
                    Math.sin(x * 0.0052 + t + phaseShift) * amp +
                    Math.sin(x * 0.011 - t * 0.7) * (amp * 0.22);
                if (x === -24) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            }
            ctx.strokeStyle = `rgba(125, 211, 252, ${Math.min(0.95, 0.52 + waveBoost * 0.16 + typingEnergy * 0.14)})`;
            ctx.lineWidth = 2.2 + Math.min(2.6, waveBoost * 0.7 + typingEnergy * 0.6);
            ctx.shadowColor = "rgba(56, 189, 248, 0.75)";
            ctx.shadowBlur = 14 + waveBoost * 10 + typingEnergy * 8;
            ctx.stroke();
            ctx.restore();

            for (let i = ripples.length - 1; i >= 0; i--) {
                const rp = ripples[i];
                rp.r += 8 + waveBoost * 4;
                rp.alpha *= 0.94;
                if (rp.alpha < 0.015 || rp.r > rp.maxR) {
                    ripples.splice(i, 1);
                    continue;
                }
                ctx.beginPath();
                ctx.moveTo(Math.max(0, rp.x - rp.r), centerY);
                ctx.lineTo(Math.min(w, rp.x + rp.r), centerY);
                ctx.strokeStyle = `rgba(125, 211, 252, ${rp.alpha.toFixed(3)})`;
                ctx.lineWidth = 1.5;
                ctx.stroke();
            }
        };
        frame();
    }

    function ensureAmbientBg() {
        syncPlatformClass();
        if (!ambientBg) {
            ambientBg = document.getElementById("av-play-bg") || document.createElement("div");
            ambientBg.id = "av-play-bg";
            ambientBg.className = "av-play-bg";
            ambientBg.dataset.mode = "idle";
            ambientCanvas = ambientBg.querySelector("canvas") || document.createElement("canvas");
            ambientCanvas.className = "av-play-canvas";
            if (!ambientCanvas.isConnected) ambientBg.appendChild(ambientCanvas);
            if (!ambientBg.isConnected) document.body.prepend(ambientBg);
        }
        startPlayCanvas();
        syncAnimMode();
    }

    function bindGlobalInteractions() {
        if (globalBound) return;
        globalBound = true;

        document.addEventListener("pointermove", (e) => {
            if (!animEnabled || isWatchActive()) return;
            const w = window.innerWidth || 1;
            const h = window.innerHeight || 1;
            pointerTarget.x = Math.max(0, Math.min(1, e.clientX / w));
            pointerTarget.y = Math.max(0, Math.min(1, e.clientY / h));
        }, { passive: true });

        document.addEventListener("pointerdown", (e) => {
            if (!animEnabled || e.target?.closest("#watch-view")) return;
            if (!e.target?.closest(".card")) {
                sfx.click();
                triggerAmbient("click", 1, e.clientX, e.clientY);
            } else {
                addRipple(e.clientX, e.clientY, 0.7);
            }
        }, { passive: true });

        document.addEventListener("input", (e) => {
            if (!animEnabled || e.target?.closest("#watch-view")) return;
            const el = e.target;
            if (!el || !/INPUT|TEXTAREA/.test(el.tagName)) return;
            const rect = el.getBoundingClientRect?.();
            const cx = rect ? rect.left + rect.width * 0.5 : window.innerWidth * 0.5;
            const cy = rect ? rect.top + rect.height * 0.5 : window.innerHeight * 0.5;
            triggerAmbient("type", 1, cx, cy);
            const now = performance.now();
            if (now - lastTypeSoundAt > 65) {
                lastTypeSoundAt = now;
                sfx.type();
            }
        }, true);

        document.addEventListener("keydown", (e) => {
            if (!animEnabled || e.target?.closest("#watch-view")) return;
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const el = e.target;
            if (el && /INPUT|TEXTAREA/.test(el.tagName)) {
                typingEnergy = Math.min(1.8, typingEnergy + 0.35);
                waveBoost = Math.min(2.4, waveBoost + 0.35);
            }
        }, true);

        document.addEventListener("submit", (e) => {
            if (!animEnabled || e.target?.closest("#watch-view")) return;
            sfx.search();
            triggerAmbient("search", 1);
        }, true);

        const watchEl = refs.watchView || document.getElementById("watch-view");
        if (watchEl && typeof MutationObserver !== "undefined") {
            const obs = new MutationObserver(() => {
                const hidden = watchEl.classList.contains("hidden");
                document.body.classList.toggle("av-watch-mode", !hidden);
                syncAmbientVisibility();
            });
            obs.observe(watchEl, { attributes: true, attributeFilter: ["class"] });
        }
    }

    function isSearching() {
        return Boolean(state.search && state.search.trim().length > 0);
    }

    function syncChrome() {
        const hide = isSearching();
        filterBar?.classList.toggle("is-hidden", hide);
        navArrowsWrap?.classList.toggle("is-hidden", hide);
        filterModal?.querySelectorAll(".av-genre-opt").forEach((opt, idx) => {
            opt.classList.toggle("is-active", idx === state.categoryIndex);
        });
        syncAmbientVisibility();
    }

    function syncArrows() {
        syncChrome();
        arrowLeftBtn?.classList.toggle("is-hidden", !state.hasUsedRightArrow || state.categoryIndex <= 0);
    }

    function syncLoadMore() {
        const { mainView, resultsGrid } = refs;
        if (!loadMoreWrap || !resultsGrid) return;
        const visible = mainView && !mainView.classList.contains("hidden");
        const hasRemaining = state.visibleCount < state.ordered.length;
        const canLoad = visible && state.ordered.length > 0 && (hasRemaining || (!isSearching() && hasMorePages));
        const nearBottom =
            window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 280 ||
            document.documentElement.scrollHeight <= window.innerHeight + 120;
        loadMoreWrap.classList.toggle("is-hidden", !(canLoad && nearBottom));
    }

    function orderItems(items, idx) {
        if (isSearching()) return items.slice();
        return filterItemsByCategory(items, idx, {
            strict: true,
            prioritizeToday: isMainTodayStage(),
        });
    }

    function posterSrc(raw) {
        if (!raw) return "";
        if (raw.startsWith("data:") || raw.startsWith("blob:")) return raw;
        if (raw.startsWith("/")) return `${apiBase}${raw}`;
        return `${apiBase}/api/proxy?url=${encodeURIComponent(raw)}`;
    }

    function lookupAnime(title) {
        const clean = String(title || "").trim().toLowerCase();
        if (!clean) return Promise.resolve(null);
        if (hydrateCache.has(clean)) return hydrateCache.get(clean);
        const job = (async () => {
            for (const prov of ["animeav1", "jkanime"]) {
                try {
                    const r = await fetch(`${apiBase}/api/anime/search?provider=${prov}&q=${encodeURIComponent(clean)}`);
                    if (!r.ok) continue;
                    const list = await r.json();
                    if (!Array.isArray(list) || !list.length) continue;
                    return list.find((x) => String(x.title || "").trim().toLowerCase() === clean) || list[0];
                } catch (_) {}
            }
            const meta = await fetchAnimeMetadata(clean);
            return meta?.cover ? { title, poster: meta.cover, format: meta.format } : null;
        })();
        hydrateCache.set(clean, job);
        return job;
    }

    function pumpHydrate() {
        while (activeHydrates < 3 && hydrateQueue.length) {
            const entry = hydrateQueue.shift();
            if (!entry) break;
            activeHydrates += 1;
            lookupAnime(entry.item.title)
                .then((found) => {
                    if (!found) return;
                    if (found.url && (!entry.item.url || /\/catalogo/i.test(entry.item.url))) entry.item.url = found.url;
                    if (found.format && entry.badge?.isConnected) { entry.item.format = found.format; entry.badge.textContent = found.format; }
                    if (found.poster && !entry.item.poster && entry.img?.isConnected) { entry.item.poster = found.poster; entry.img.src = posterSrc(found.poster); }
                })
                .catch(() => {})
                .finally(() => { activeHydrates -= 1; pumpHydrate(); });
        }
    }

    function createCard(item, animMode = "", delayMs = 0, showTodayTime = false) {
        const card = document.createElement("div");
        card.className = "card" + (animMode ? ` ${animMode}` : "");
        if (delayMs > 0) card.style.setProperty("--card-delay", `${delayMs}ms`);

        const wrap = document.createElement("div");
        wrap.className = "card-poster-wrap";
        const hasPoster = Boolean(item.poster && !String(item.poster).startsWith("data:"));
        const img = document.createElement("img");
        img.className = "card-poster";
        img.src = hasPoster ? posterSrc(item.poster) : logoDataUrl;
        img.loading = "lazy";
        img.referrerPolicy = "no-referrer";

        const badge = document.createElement("span");
        badge.className = "card-format-badge";
        item.format = item.format || mapMediaFormatLabel(item.type || "", item.title || "");
        badge.textContent = item.format;

        const shade = document.createElement("div");
        shade.className = "card-overlay-shade";
        wrap.append(img, badge, shade);

        const rel = extractTodayRelease(item);
        if (showTodayTime && rel.isToday && rel.time) {
            const timeBadge = document.createElement("span");
            timeBadge.className = "card-time-badge";
            timeBadge.textContent = rel.time;
            wrap.appendChild(timeBadge);
        }

        const title = document.createElement("div");
        title.className = "card-title";
        title.textContent = item.title || "";

        if (androidDevice) {
            card.append(wrap, title);
        } else {
            wrap.appendChild(title);
            card.appendChild(wrap);
        }

        if (!hasPoster || !item.url || /\/catalogo/i.test(item.url)) { hydrateQueue.push({ item, img, badge }); pumpHydrate(); }
        img.addEventListener("error", () => { img.src = logoDataUrl; });

        card.addEventListener("pointerenter", (e) => {
            if (!animEnabled || isWatchActive()) return;
            sfx.hover();
            triggerAmbient("hover", 1, e.clientX, e.clientY);
        });
        card.addEventListener("pointerdown", (e) => {
            card.classList.add("is-active");
            if (!isWatchActive()) triggerAmbient("hover", 1, e.clientX, e.clientY);
        });
        card.addEventListener("pointerleave", () => card.classList.remove("is-active"));
        card.addEventListener("pointercancel", () => card.classList.remove("is-active"));

        card.addEventListener("click", async () => {
            let target = item;
            if (!target.url || /\/catalogo/i.test(target.url)) {
                const found = await lookupAnime(target.title || "");
                if (found?.url) target = { ...item, url: found.url, poster: item.poster || found.poster || "" };
            }
            if (!target.url) { onToast("Buscando ficha del anime..."); return; }
            if (animEnabled) sfx.enter();
            onOpenDetail(target);
        });
        return card;
    }

    function render(items, keepVisible = false, slideDir = 0) {
        state.ordered = orderItems(items, state.categoryIndex);
        state.visibleCount = keepVisible ? Math.min(Math.max(BATCH_SIZE, state.visibleCount), state.ordered.length) : Math.min(BATCH_SIZE, state.ordered.length);
        const { resultsGrid, emptyState } = refs;
        if (!resultsGrid) return;
        resultsGrid.innerHTML = "";
        syncChrome();
        const animMode = slideDir > 0 ? "anim-next" : slideDir < 0 ? "anim-prev" : "";
        const showTodayTime = isMainTodayStage();
        const frag = document.createDocumentFragment();
        state.ordered.slice(0, state.visibleCount).forEach((it, idx) => {
            frag.appendChild(createCard(it, animMode, animMode ? Math.min(idx * 45, 540) : 0, showTodayTime));
        });
        resultsGrid.appendChild(frag);
        if (emptyState) {
            const cat = CATEGORIES[state.categoryIndex % CATEGORIES.length] || CATEGORIES[0];
            if (!state.ordered.length && cat.id !== "all") {
                emptyState.textContent = `No hay animes de "${cat.label}" en este lote.`;
                emptyState.classList.remove("hidden");
            } else if (state.ordered.length) {
                emptyState.classList.add("hidden");
            }
        }
        syncLoadMore();
    }

    async function fetchJson(url, timeoutMs = 7000) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetch(url, { signal: ctrl.signal });
            if (!res.ok) return [];
            const data = await res.json().catch(() => ({}));
            return Array.isArray(data) ? data : (Array.isArray(data.items) ? data.items : []);
        } catch (_) { return []; } finally { clearTimeout(t); }
    }

    async function appendNextPage() {
        if (loadingMore || !loadMoreBtn || isSearching()) return;
        const { resultsGrid } = refs;
        if (!resultsGrid) return;

        state.hasExpandedCatalog = true;

        if (state.visibleCount < state.ordered.length) {
            const next = Math.min(state.ordered.length, state.visibleCount + BATCH_SIZE);
            const frag = document.createDocumentFragment();
            state.ordered.slice(state.visibleCount, next).forEach((it, idx) => frag.appendChild(createCard(it, "anim-pop", Math.min(idx * 35, 420), false)));
            resultsGrid.appendChild(frag);
            state.visibleCount = next;
            syncChrome(); syncLoadMore();
            onSaveState({ visibleCount: state.visibleCount, hasExpandedCatalog: state.hasExpandedCatalog });
            return;
        }
        if (!hasMorePages) { loadMoreWrap?.classList.add("is-hidden"); return; }

        loadingMore = true; loadMoreBtn.disabled = true;
        const prevText = loadMoreBtn.textContent;
        loadMoreBtn.textContent = "Cargando...";
        try {
            const nextPage = state.page + 1;
            const qs = new URLSearchParams({ page: String(nextPage), search: state.search, refresh: "0" });
            const extra = await fetchJson(`${apiBase}/api/bridge/animeav1?${qs.toString()}`, 7000);
            const seen = new Set(state.items.map((x) => x.url || x.title));
            const fresh = extra.filter((x) => !seen.has(x.url || x.title));
            if (!extra.length || !fresh.length) { hasMorePages = false; loadMoreWrap?.classList.add("is-hidden"); return; }
            state.page = nextPage;
            state.items = [...state.items, ...fresh];
            const orderedExtra = orderItems(fresh, state.categoryIndex);
            state.ordered = [...state.ordered, ...orderedExtra];
            const frag = document.createDocumentFragment();
            orderedExtra.forEach((it, idx) => frag.appendChild(createCard(it, "anim-pop", Math.min(idx * 35, 420), false)));
            resultsGrid.appendChild(frag);
            state.visibleCount = state.ordered.length;
            syncChrome(); syncLoadMore();
            onSaveState({ page: state.page, visibleCount: state.visibleCount, hasExpandedCatalog: state.hasExpandedCatalog });
        } finally { loadingMore = false; loadMoreBtn.disabled = false; loadMoreBtn.textContent = prevText; }
    }

    async function applyCategorySelection(idx, dir) {
        state.categoryIndex = idx;
        if (idx > 0) state.hasUsedRightArrow = true;
        filterModal?.classList.add("hidden");
        if (animEnabled) sfx.swipe(dir);
        triggerAmbient("swipe", dir);
        syncArrows();

        const cat = CATEGORIES[idx % CATEGORIES.length] || CATEGORIES[0];
        let filtered = filterItemsByCategory(state.items, idx, { strict: true, prioritizeToday: isMainTodayStage() });

        if (cat.id !== "all" && !filtered.length) {
            const remote = await fetchCategoryFromBridge(apiBase, cat, state.page);
            if (remote.length) {
                filtered = remote.map((it) => ({
                    ...it,
                    genres: Array.isArray(it.genres) && it.genres.length ? it.genres : [cat.label],
                }));
            }
        }

        state.ordered = filtered;
        state.visibleCount = Math.min(BATCH_SIZE, state.ordered.length);
        const { resultsGrid, emptyState } = refs;
        if (resultsGrid) {
            resultsGrid.innerHTML = "";
            const animMode = dir > 0 ? "anim-next" : dir < 0 ? "anim-prev" : "";
            const frag = document.createDocumentFragment();
            state.ordered.slice(0, state.visibleCount).forEach((it, i) => {
                frag.appendChild(createCard(it, animMode, Math.min(i * 45, 540), isMainTodayStage()));
            });
            resultsGrid.appendChild(frag);
        }
        if (emptyState) {
            if (!state.ordered.length) {
                emptyState.textContent = `No hay animes de "${cat.label}" en este lote.`;
                emptyState.classList.remove("hidden");
            } else {
                emptyState.classList.add("hidden");
            }
        }
        syncLoadMore();
        onSaveState({
            categoryIndex: state.categoryIndex,
            hasUsedRightArrow: state.hasUsedRightArrow,
            hasExpandedCatalog: state.hasExpandedCatalog,
            visibleCount: state.visibleCount,
        });
    }

    async function stepCategory(delta) {
        if (isSearching()) return;
        if (delta > 0) {
            state.hasUsedRightArrow = true;
            if (state.categoryIndex + 1 >= CATEGORIES.length) {
                state.categoryIndex = 0;
                await appendNextPage();
                syncArrows();
                return;
            }
            await applyCategorySelection(state.categoryIndex + 1, 1);
        } else if (state.categoryIndex > 0) {
            await applyCategorySelection(state.categoryIndex - 1, -1);
        }
    }

    async function load(page = 1, search = "", forceRefresh = false, restoreScrollY = 0, keepVisible = false, slideDir = 0) {
        const wasLeavingView = isDetailOrWatchActive();
        const token = ++requestToken;
        state.page = Math.max(1, page);
        state.search = search.trim();
        if (state.page === 1 && !state.search && !keepVisible) {
            state.hasExpandedCatalog = false;
        }
        hasMorePages = !isSearching();

        const { searchInput, resultsGrid, emptyState, loadingState, mainView, watchView, watchSide } = refs;
        const detailView = refs.detailView || document.getElementById("anime-detail-view");
        if (searchInput && searchInput.value !== state.search) searchInput.value = state.search;
        watchView?.classList.add("hidden");
        watchSide?.classList.add("hidden");
        detailView?.classList.add("hidden");
        if (detailView) detailView.style.display = "";
        mainView?.classList.remove("hidden");
        document.body.classList.remove("av-watch-mode");
        syncChrome();

        if (wasLeavingView && animEnabled) {
            sfx.exit();
            triggerAmbient("swipe", -1);
        } else if (isSearching()) {
            if (animEnabled) sfx.search();
            triggerAmbient("search", 1);
        }

        const cacheKey = `catalog:${state.page}:${state.search.toLowerCase()}`;
        const cached = !forceRefresh ? cache.read(cacheKey) : null;
        if (cached?.items?.length) {
            state.items = cached.items;
            hasMorePages = !isSearching() && cached.items.length >= 10;
            emptyState?.classList.add("hidden"); loadingState?.classList.add("hidden");
            render(state.items, keepVisible, slideDir);
            if (restoreScrollY > 0) requestAnimationFrame(() => window.scrollTo(0, restoreScrollY));
            return;
        }

        if (resultsGrid) resultsGrid.innerHTML = "";
        loadMoreWrap?.classList.add("is-hidden"); emptyState?.classList.add("hidden"); loadingState?.classList.remove("hidden");

        const qs = new URLSearchParams({ page: String(state.page), search: state.search, refresh: forceRefresh ? "1" : "0" });
        for (let attempt = 1; attempt <= 2; attempt++) {
            if (token !== requestToken) return;
            let items = await fetchJson(`${apiBase}/api/bridge/animeav1?${qs.toString()}`, 7000);
            if (state.page === 1 && !state.search) {
                const todayItems = await fetchJson(`${apiBase}/api/animeav1/today${forceRefresh ? "?refresh=1" : ""}`, 6000);
                if (todayItems.length) {
                    const taggedToday = todayItems.map((x) => ({ ...x, is_today: true, from_today_api: true }));
                    const seen = new Set(taggedToday.map((x) => x.url || x.title));
                    items = [...taggedToday, ...items.filter((x) => !seen.has(x.url || x.title))];
                }
            }
            if (!items.length && state.search) items = await fetchJson(`${apiBase}/api/anime/search?provider=animeav1&q=${encodeURIComponent(state.search)}`, 6000);
            if (token !== requestToken) return;
            if (items.length) {
                state.items = items;
                hasMorePages = !isSearching() && items.length >= 10;
                cache.write(cacheKey, { items });
                emptyState?.classList.add("hidden"); loadingState?.classList.add("hidden");
                render(state.items, keepVisible, slideDir);
                if (restoreScrollY > 0) requestAnimationFrame(() => window.scrollTo(0, restoreScrollY));
                return;
            }
            if (attempt < 2) await new Promise((r) => setTimeout(r, 800));
        }

        hasMorePages = false; loadingState?.classList.add("hidden");
        if (!emptyState) return;
        emptyState.style.cssText = "display:flex;flex-direction:column;align-items:center;gap:12px;color:#cbd5e1;padding:32px 16px;";
        emptyState.innerHTML = `<span>No se pudo cargar el catálogo.</span><button type="button" id="av-retry-catalog-btn" class="btn-primary">Reintentar</button>`;
        emptyState.classList.remove("hidden");
        document.getElementById("av-retry-catalog-btn")?.addEventListener("click", () => load(state.page, state.search, true));
    }

    function ensureFilterModal() {
        if (filterModal) return;
        filterModal = document.createElement("div");
        filterModal.className = "av-filter-backdrop hidden";
        filterModal.innerHTML = `
            <div class="av-filter-card" role="dialog" aria-label="Filtrar géneros">
                <div class="av-filter-head">
                    <h3>Filtrar por género</h3>
                    <button type="button" id="av-filter-close" class="btn-outline">Cerrar</button>
                </div>
                <div class="av-filter-grid"></div>
            </div>
        `;
        const grid = filterModal.querySelector(".av-filter-grid");
        CATEGORIES.forEach((cat, idx) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "av-genre-opt";
            btn.textContent = cat.label;
            btn.addEventListener("click", () => {
                const dir = idx >= state.categoryIndex ? 1 : -1;
                applyCategorySelection(idx, dir);
            });
            grid?.appendChild(btn);
        });
        filterModal.addEventListener("click", (e) => { if (e.target === filterModal) filterModal.classList.add("hidden"); });
        filterModal.querySelector("#av-filter-close")?.addEventListener("click", () => filterModal.classList.add("hidden"));
        document.body.appendChild(filterModal);
    }

    function setupControls() {
        ensureAmbientBg();
        ensureFilterModal();
        bindGlobalInteractions();
        loadOptional("/search_pill.js").then((mod) => {
            const initSearch = typeof mod?.initAnimatedSearch === "function" ? mod.initAnimatedSearch : initAnimatedSearch;
            initSearch(refs.searchInput, () => load(1, "", false));
        });
        loadOptional("/account_room_ui.js").then((mod) => {
            if (typeof mod?.initAccountAndRoomUI === "function") mod.initAccountAndRoomUI({ onToast });
        });

        const { pagePrev, pageNext, resultsGrid } = refs;
        if (pagePrev) pagePrev.style.display = "none";
        if (pageNext) pageNext.style.display = "none";

        const parent = pageNext?.parentElement || pagePrev?.parentElement;
        if (parent && !parent.querySelector(".av-nav-arrows")) {
            navArrowsWrap = document.createElement("div");
            navArrowsWrap.className = "av-nav-arrows";
            arrowLeftBtn = document.createElement("button");
            arrowLeftBtn.type = "button";
            arrowLeftBtn.className = "av-arrow-btn is-hidden";
            arrowLeftBtn.innerHTML = "<span>&#8249;</span>";
            const rightBtn = document.createElement("button");
            rightBtn.type = "button";
            rightBtn.className = "av-arrow-btn";
            rightBtn.innerHTML = "<span>&#8250;</span>";
            navArrowsWrap.append(arrowLeftBtn, rightBtn);
            parent.appendChild(navArrowsWrap);
            rightBtn.addEventListener("click", () => stepCategory(1));
            arrowLeftBtn.addEventListener("click", () => stepCategory(-1));
        }

        if (resultsGrid && !filterBar) {
            filterBar = document.createElement("div");
            filterBar.className = "av-filter-bar";
            filterBtn = document.createElement("button");
            filterBtn.type = "button";
            filterBtn.className = "av-filter-btn";
            filterBtn.textContent = "Filtrar";
            animToggleBtn = document.createElement("button");
            animToggleBtn.type = "button";
            animToggleBtn.className = "av-anim-btn";
            syncAnimMode();
            filterBar.append(filterBtn, animToggleBtn);
            filterBtn.addEventListener("click", () => filterModal?.classList.remove("hidden"));
            animToggleBtn.addEventListener("click", () => {
                animEnabled = !animEnabled;
                try { localStorage.setItem(ANIM_PREF_KEY, animEnabled ? "1" : "0"); } catch (_) {}
                syncAnimMode();
            });
            resultsGrid.parentElement?.insertBefore(filterBar, resultsGrid);
        }

        if (resultsGrid && !loadMoreWrap) {
            loadMoreWrap = document.createElement("div");
            loadMoreWrap.className = "av-load-more-wrap is-hidden";
            loadMoreBtn = document.createElement("button");
            loadMoreBtn.type = "button";
            loadMoreBtn.className = "av-load-more-btn";
            loadMoreBtn.textContent = "Ver más";
            loadMoreBtn.addEventListener("click", appendNextPage);
            loadMoreWrap.appendChild(loadMoreBtn);
            resultsGrid.insertAdjacentElement("afterend", loadMoreWrap);
        }

        if (!scrollBound) { scrollBound = true; window.addEventListener("scroll", syncLoadMore, { passive: true }); }
        syncArrows();
        syncChrome();
    }

    function applySession(saved) {
        if (!saved) return;
        state.categoryIndex = Number.isInteger(saved.categoryIndex) ? saved.categoryIndex : 0;
        state.hasUsedRightArrow = Boolean(saved.hasUsedRightArrow);
        state.hasExpandedCatalog = Boolean(saved.hasExpandedCatalog);
        state.visibleCount = Number.isInteger(saved.visibleCount) ? saved.visibleCount : BATCH_SIZE;
        syncArrows();
    }

    return {
        setupControls,
        applySession,
        load,
        resetCategories: () => { state.categoryIndex = 0; state.hasUsedRightArrow = false; state.hasExpandedCatalog = false; state.visibleCount = BATCH_SIZE; hasMorePages = true; syncArrows(); },
        getState: () => ({ page: state.page, search: state.search, categoryIndex: state.categoryIndex, hasUsedRightArrow: state.hasUsedRightArrow, hasExpandedCatalog: state.hasExpandedCatalog, visibleCount: state.visibleCount }),
        hideLoadMore: () => loadMoreWrap?.classList.add("is-hidden"),
    };
}
export function initAnimatedSearch(inputEl, onSearchClear) {
    if (!inputEl || inputEl.dataset.avSearchReady === "1") return null;
    inputEl.dataset.avSearchReady = "1";

    const parent = inputEl.parentElement;
    if (!parent) return null;

    const pill = document.createElement("div");
    pill.className = "av-search-pill";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "av-search-toggle";
    toggleBtn.setAttribute("aria-label", "Abrir buscador");
    toggleBtn.innerHTML = `
        <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="7"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
        </svg>
    `;

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "av-search-clear";
    clearBtn.setAttribute("aria-label", "Limpiar búsqueda");
    clearBtn.textContent = "✕";

    parent.insertBefore(pill, inputEl);
    pill.append(toggleBtn, inputEl, clearBtn);

    const open = () => {
        pill.classList.add("is-open");
        requestAnimationFrame(() => {
            inputEl.focus({ preventScroll: true });
        });
    };

    const closeIfEmpty = () => {
        if (!inputEl.value.trim()) {
            pill.classList.remove("is-open");
        }
    };

    toggleBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (pill.classList.contains("is-open") && !inputEl.value.trim()) {
            pill.classList.remove("is-open");
        } else {
            open();
        }
    });

    clearBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const hadText = Boolean(inputEl.value.trim());
        inputEl.value = "";
        inputEl.dispatchEvent(new Event("input", { bubbles: true }));
        pill.classList.remove("is-open");
        if (hadText && typeof onSearchClear === "function") onSearchClear();
    });

    inputEl.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
            inputEl.value = "";
            inputEl.dispatchEvent(new Event("input", { bubbles: true }));
            pill.classList.remove("is-open");
        }
    });

    document.addEventListener("pointerdown", (e) => {
        if (!pill.contains(e.target)) {
            closeIfEmpty();
        }
    }, { passive: true });

    if (inputEl.value.trim()) {
        pill.classList.add("is-open");
    }

    return { open, close: () => pill.classList.remove("is-open"), pill };
}