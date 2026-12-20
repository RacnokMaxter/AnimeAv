import { PlayerEngine } from "/player_engine.js";
import { AnimeDetailView } from "/anime_detail.js";
import { UserMenuController } from "/user_menu.js";
import { initGitActu } from "/gitActu.js";

const $ = (id) => document.getElementById(id);

const logoHome = $("logo-home");
const searchForm = $("search-form");
const searchInput = $("search-input");
const reloadBtn = $("reload-av1-btn");
const pagePrev = $("page-prev");
const pageNext = $("page-next");
const sectionTitle = $("section-title");
const bridgeStatus = $("bridge-status");
const resultsGrid = $("results-grid");
const emptyState = $("empty-state");
const loadingState = $("loading-state");

const mainView = document.querySelector(".main-content");
const watchView = $("watch-view");
const watchSide = $("watch-side");
const watchBack = $("watch-back");
const watchVideo = $("watch-video");
const playerPlaceholder = $("player-placeholder");
const watchAnimeTitle = $("watch-anime-title");
const watchEpTitle = $("watch-ep-title");
const sideEpisodes = $("side-episodes");

const roomBtn = $("room-btn");
const roomPanel = $("room-panel");
const roomIdle = $("room-view-idle");
const roomActive = $("room-view-active");
const roomCreate = $("room-create");
const roomJoin = $("room-join");
const roomCodeInput = $("room-code-input");
const roomCodeText = $("room-code-text");
const roomCopy = $("room-copy-code");
const roomLeave = $("room-leave");
const roomError = $("room-error");
const roomToast = $("room-toast");

if (searchInput) searchInput.placeholder = "";
if (reloadBtn) reloadBtn.remove();
searchForm?.querySelectorAll('button[type="submit"], input[type="submit"]').forEach((el) => el.remove());
sectionTitle?.remove();
bridgeStatus?.remove();
roomPanel?.classList.add("hidden");

const apiBase = window.location.origin;
const ROOM_API_BASE = (window.__ANIMEAV_ROOM_API__ || "").trim().replace(/\/+$/, "") || apiBase;
const ROOM_WS_BASE =
    (window.__ANIMEAV_ROOM_WS__ || "").trim().replace(/\/+$/, "") ||
    `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}`;

function formatNextUtcReset(resetAtIso) {
    let target = resetAtIso ? new Date(resetAtIso) : null;
    if (!target || Number.isNaN(target.getTime())) {
        const now = new Date();
        target = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
    }
    const diffMs = Math.max(0, target.getTime() - Date.now());
    const hrs = Math.floor(diffMs / 3600000);
    const mins = Math.floor((diffMs % 3600000) / 60000);
    return `${hrs}h ${mins}m`;
}

function extractRoomCode(rawValue) {
    const clean = String(rawValue || "").trim();
    if (!clean) return "";
    try {
        const parsed = new URL(clean);
        const queryCode = parsed.searchParams.get("room");
        if (queryCode) return queryCode.trim().toUpperCase();
        const parts = parsed.pathname.split("/").filter(Boolean);
        if (parts.length) return parts[parts.length - 1].trim().toUpperCase();
    } catch (_) {
        // No es URL, tratar como código directo
    }
    return clean.replace(/^#/, "").trim().toUpperCase();
}

function setRoomError(msg) {
    if (!roomError) return;
    roomError.textContent = msg;
    roomError.classList.remove("hidden");
}

function clearRoomError() {
    if (!roomError) return;
    roomError.textContent = "";
    roomError.classList.add("hidden");
}

const CACHE_PREFIX = "animeav_cache_v2:";
const SESSION_KEY = "animeav_session_v8";
const CACHE_TTL_MS = 1000 * 60 * 60 * 6;
const MEM_CACHE = new Map();
const BATCH_SIZE = 14;

const CATEGORIES = [
    { id: "all", label: "Destacados", keywords: [] },
    { id: "action", label: "Acción y Batallas", keywords: ["battle", "fight", "war", "sword", "blade", "hero", "dark", "slayer", "force", "strike"] },
    { id: "fantasy", label: "Fantasía e Isekai", keywords: ["reijou", "tensei", "maou", "magic", "gate", "dungeon", "dragon", "spirit", "world", "legend"] },
    { id: "comedy", label: "Comedia y Romance", keywords: ["satou", "amai", "suki", "love", "girl", "maid", "senpai", "life", "school", "days"] },
    { id: "idol", label: "Música e Ídolos", keywords: ["idol", "shiny", "cinderella", "song", "music", "star", "stage", "live"] },
    { id: "mystery", label: "Drama y Misterio", keywords: ["fable", "noir", "night", "shadow", "secret", "chronicle", "dead", "soul"] },
];

let currentPage = 1;
let currentSearch = "";
let currentItems = [];
let orderedItems = [];
let visibleCount = BATCH_SIZE;
let categoryIndex = 0;
let hasUsedRightArrow = false;
let currentMediaItem = null;
let currentEpisodeUrl = "";
let roomCode = "";
let isHost = false;
let ws = null;
let applyingRemoteSync = false;
let scrollSaveTimer = null;

function readCache(key) {
    const now = Date.now();
    const mem = MEM_CACHE.get(key);
    if (mem && now - mem.ts < CACHE_TTL_MS) return mem.data;
    try {
        const raw = localStorage.getItem(CACHE_PREFIX + key);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || now - parsed.ts >= CACHE_TTL_MS) {
            localStorage.removeItem(CACHE_PREFIX + key);
            return null;
        }
        MEM_CACHE.set(key, parsed);
        return parsed.data;
    } catch (_) {
        return null;
    }
}

function writeCache(key, data) {
    const entry = { ts: Date.now(), data };
    MEM_CACHE.set(key, entry);
    try {
        localStorage.setItem(CACHE_PREFIX + key, JSON.stringify(entry));
    } catch (_) {}
}

function saveSessionState(extra = {}) {
    try {
        const prev = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "{}");
        const detailEl = document.getElementById("anime-detail-view");
        const state = {
            ...prev,
            view: watchView && !watchView.classList.contains("hidden")
                ? "watch"
                : detailEl && !detailEl.classList.contains("hidden")
                ? "detail"
                : "menu",
            page: currentPage,
            search: currentSearch,
            categoryIndex,
            hasUsedRightArrow,
            visibleCount,
            scrollY: window.scrollY || 0,
            mediaItem: currentMediaItem,
            episodeUrl: currentEpisodeUrl,
            position: watchVideo?.currentTime || 0,
            roomCode,
            isHost,
            ...extra,
        };
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(state));
    } catch (_) {}
}

function loadSessionState() {
    try {
        return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    } catch (_) {
        return null;
    }
}

function toast(msg) {
    if (!roomToast) return;
    roomToast.textContent = msg;
    roomToast.classList.add("show");
    setTimeout(() => roomToast.classList.remove("show"), 2600);
}

function closeRoomPanel() {
    roomPanel?.classList.add("hidden");
    userMenu?.closeDropdown();
}

const engine = new PlayerEngine({
    apiBase,
    videoEl: watchVideo,
    placeholderEl: playerPlaceholder,
    onSyncMedia: (url, title) => {
        saveSessionState({ episodeUrl: url });
        if (applyingRemoteSync) return;
        if (ws && ws.readyState === WebSocket.OPEN && isHost) {
            ws.send(JSON.stringify({
                type: "change_media",
                media_url: url,
                media_title: title || currentMediaItem?.title || url,
                referer: currentMediaItem?.url || url,
            }));
        }
    },
});

const detailView = new AnimeDetailView({
    apiBase,
    readCache,
    writeCache,
    onToast: toast,
    onBackToMenu: () => {
        engine.invalidate();
        detailView.hide();
        loadCatalog(currentPage, currentSearch, false, 0, true);
    },
    onPlayEpisode: (item, epUrl, epTitle, epsList) => {
        detailView.hide();
        openAnimeTitle(item, { broadcast: true, targetEpisodeUrl: epUrl, episodesOverride: epsList });
    },
});

const userMenu = new UserMenuController({
    apiBase,
    onToast: toast,
    onCloseRoom: closeRoomPanel,
    onBackToMenu: () => loadCatalog(currentPage, currentSearch, false, 0, true),
    onOpenAnime: (item) => {
        currentMediaItem = item;
        saveSessionState({ view: "detail", mediaItem: item, episodeUrl: "" });
        detailView.open(item);
    },
    onCreateRoom: async () => {
        closeRoomPanel();
        if (roomCreate) {
            roomCreate.click();
        }
    },
});

function injectJoinOptionInUserMenu() {
    const ensureOption = () => {
        const dropdown = document.querySelector(".user-menu-dropdown, .user-dropdown, [data-user-menu-dropdown]");
        if (!dropdown || dropdown.querySelector("#menu-join-room-btn")) return;
        const createBtn = Array.from(dropdown.querySelectorAll("button, a")).find((el) =>
            (el.textContent || "").toLowerCase().includes("crear sala")
        );
        const btn = document.createElement("button");
        btn.type = "button";
        btn.id = "menu-join-room-btn";
        btn.className = createBtn?.className || "menu-item";
        btn.textContent = "Unirse a sala";
        btn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            userMenu?.closeDropdown();
            roomPanel?.classList.remove("hidden");
            roomActive?.classList.add("hidden");
            roomIdle?.classList.remove("hidden");
            clearRoomError();
            roomCodeInput?.focus();
        });
        if (createBtn?.parentElement) {
            createBtn.insertAdjacentElement("afterend", btn);
        } else {
            dropdown.appendChild(btn);
        }
    };

    const observer = new MutationObserver(ensureOption);
    observer.observe(document.body, { childList: true, subtree: true });
    ensureOption();
}

const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="avGrad" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#38bdf8"/><stop offset="55%" stop-color="#6366f1"/><stop offset="100%" stop-color="#ec4899"/></linearGradient></defs><rect width="512" height="512" rx="118" fill="#0b0f19"/><path d="M196 154l168 102-168 102V154z" fill="url(#avGrad)"/></svg>`;
const LOGO_DATA_URL = "data:image/svg+xml;utf8," + encodeURIComponent(LOGO_SVG);

function setupAppBranding() {
    if (logoHome) {
        logoHome.querySelectorAll("img, svg").forEach((el) => el.remove());
        const img = document.createElement("img");
        img.src = LOGO_DATA_URL;
        img.alt = "AnimeAv";
        img.width = 30;
        img.height = 30;
        img.style.cssText = "width:30px;height:30px;border-radius:9px;margin-right:8px;vertical-align:middle;";
        logoHome.prepend(img);
    }
}

function injectCarouselStyles() {
    if ($("animeav-carousel-style")) return;
    const style = document.createElement("style");
    style.id = "animeav-carousel-style";
    style.textContent = `
        .av-nav-arrows { display: inline-flex; align-items: center; gap: 10px; }
        .av-arrow-btn { width: 44px; height: 44px; padding: 0; border-radius: 999px; border: 1px solid rgba(148,163,184,0.3); background: rgba(15,23,42,0.95); color: #f8fafc; font-size: 26px; cursor: pointer; display: grid; place-items: center; transition: transform 0.2s ease, background 0.2s ease; }
        .av-arrow-btn:active { transform: scale(0.9); }
        .av-arrow-btn.is-hidden { display: none; }
        .av-category-banner { display: flex; justify-content: center; margin: 14px 0 18px; }
        .av-cat-pill { padding: 7px 20px; border-radius: 999px; font-size: 13px; font-weight: 700; color: #e0f2fe; background: rgba(56,189,248,0.16); border: 1px solid rgba(125,211,252,0.35); transition: transform 0.25s ease, opacity 0.25s ease; }
        .av-load-more-wrap { display: flex; justify-content: center; margin: 28px 0 18px; }
        .av-load-more-wrap.is-hidden { display: none; }
        .av-load-more-btn { padding: 12px 30px; border-radius: 999px; border: none; background: linear-gradient(135deg, #0284c7, #4f46e5); color: #fff; font-size: 14px; font-weight: 700; cursor: pointer; }
        @keyframes avSlideInRight { from { opacity: 0; transform: translateX(34px) scale(0.98); } to { opacity: 1; transform: translateX(0) scale(1); } }
        @keyframes avSlideInLeft { from { opacity: 0; transform: translateX(-34px) scale(0.98); } to { opacity: 1; transform: translateX(0) scale(1); } }
        .results-grid.slide-next { animation: avSlideInRight 0.34s cubic-bezier(0.22, 1, 0.36, 1); }
        .results-grid.slide-prev { animation: avSlideInLeft 0.34s cubic-bezier(0.22, 1, 0.36, 1); }
        .card { position: relative; overflow: hidden; border-radius: 14px; }
        .card-poster { width: 100%; height: 100%; object-fit: cover; display: block; transition: transform 0.36s cubic-bezier(0.22, 1, 0.36, 1), filter 0.36s ease; }
        .card-title { transition: opacity 0.28s ease, transform 0.32s cubic-bezier(0.22, 1, 0.36, 1); }
        @media (hover: hover) and (pointer: fine) {
            .card { aspect-ratio: 2 / 3; }
            .card-title { position: absolute; inset: auto 0 0 0; padding: 36px 12px 12px; background: linear-gradient(to top, rgba(7,10,18,0.96) 0%, rgba(7,10,18,0.72) 55%, rgba(7,10,18,0) 100%); color: #f8fafc; font-weight: 700; font-size: 13px; line-height: 1.25; opacity: 0; transform: translateY(10px); pointer-events: none; z-index: 2; }
            .card:hover .card-poster, .card:focus-visible .card-poster { transform: scale(1.06); filter: brightness(0.72); }
            .card:hover .card-title, .card:focus-visible .card-title { opacity: 1; transform: translateY(0); }
        }
        @media (hover: none) and (pointer: coarse), (max-width: 768px) { .av-nav-arrows { display: none !important; } }
    `;
    document.head.appendChild(style);
}

let arrowLeftBtn = null;
let arrowRightBtn = null;
let categoryBanner = null;
let categoryPill = null;
let loadMoreWrap = null;
let loadMoreBtn = null;

function setupCarouselControls() {
    if (pagePrev) pagePrev.style.display = "none";
    if (pageNext) pageNext.style.display = "none";
    const parent = pageNext?.parentElement || pagePrev?.parentElement;
    if (parent && !parent.querySelector(".av-nav-arrows")) {
        const wrap = document.createElement("div");
        wrap.className = "av-nav-arrows";
        arrowLeftBtn = document.createElement("button");
        arrowLeftBtn.type = "button";
        arrowLeftBtn.className = "av-arrow-btn is-hidden";
        arrowLeftBtn.innerHTML = "<span>&#8249;</span>";
        arrowRightBtn = document.createElement("button");
        arrowRightBtn.type = "button";
        arrowRightBtn.className = "av-arrow-btn";
        arrowRightBtn.innerHTML = "<span>&#8250;</span>";
        wrap.append(arrowLeftBtn, arrowRightBtn);
        parent.appendChild(wrap);
        arrowRightBtn.addEventListener("click", () => stepCategory(1));
        arrowLeftBtn.addEventListener("click", () => stepCategory(-1));
    }
    if (resultsGrid && !categoryBanner) {
        categoryBanner = document.createElement("div");
        categoryBanner.className = "av-category-banner";
        categoryPill = document.createElement("span");
        categoryPill.className = "av-cat-pill";
        categoryBanner.appendChild(categoryPill);
        resultsGrid.parentElement?.insertBefore(categoryBanner, resultsGrid);
    }
    if (resultsGrid && !loadMoreWrap) {
        loadMoreWrap = document.createElement("div");
        loadMoreWrap.className = "av-load-more-wrap is-hidden";
        loadMoreBtn = document.createElement("button");
        loadMoreBtn.type = "button";
        loadMoreBtn.className = "av-load-more-btn";
        loadMoreBtn.textContent = "Ver más";
        loadMoreWrap.appendChild(loadMoreBtn);
        resultsGrid.insertAdjacentElement("afterend", loadMoreWrap);
        loadMoreBtn.addEventListener("click", handleLoadMore);
    }
    setupTouchSwipe();
    syncArrowVisibility();
}

function setupTouchSwipe() {
    if (!resultsGrid || resultsGrid.dataset.swipeBound === "1") return;
    resultsGrid.dataset.swipeBound = "1";
    let startX = 0, startY = 0, tracking = false;
    resultsGrid.addEventListener("touchstart", (ev) => {
        if (ev.touches.length !== 1) return;
        startX = ev.touches[0].clientX;
        startY = ev.touches[0].clientY;
        tracking = true;
    }, { passive: true });
    resultsGrid.addEventListener("touchend", (ev) => {
        if (!tracking || !ev.changedTouches.length) return;
        tracking = false;
        const dx = ev.changedTouches[0].clientX - startX;
        const dy = ev.changedTouches[0].clientY - startY;
        if (Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 1.35) return;
        if (dx < 0) stepCategory(1);
        else if (hasUsedRightArrow && categoryIndex > 0) stepCategory(-1);
    }, { passive: true });
}

function syncArrowVisibility() {
    if (!arrowLeftBtn) return;
    arrowLeftBtn.classList.toggle("is-hidden", !hasUsedRightArrow || categoryIndex <= 0);
}

function syncLoadMoreVisibility() {
    if (!loadMoreWrap || !resultsGrid) return;
    const isMenuVisible = mainView && !mainView.classList.contains("hidden");
    const scrolledEnough = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 280 || document.documentElement.scrollHeight <= window.innerHeight + 120;
    loadMoreWrap.classList.toggle("is-hidden", !(isMenuVisible && orderedItems.length > 0 && scrolledEnough));
}

function orderItemsByCategory(items, catIdx) {
    const cat = CATEGORIES[catIdx % CATEGORIES.length] || CATEGORIES[0];
    if (cat.id === "all" || !items.length) return items.slice();
    const matched = [], rest = [];
    for (const item of items) {
        const hay = `${item.title || ""} ${item.url || ""}`.toLowerCase();
        (cat.keywords.some((kw) => hay.includes(kw)) ? matched : rest).push(item);
    }
    return [...matched, ...rest];
}

function createCardElement(item) {
    const card = document.createElement("div");
    card.className = "card";
    card.tabIndex = 0;
    const img = document.createElement("img");
    img.className = "card-poster";
    img.src = item.poster?.startsWith("/") ? `${apiBase}${item.poster}` : item.poster || "";
    img.alt = item.title || "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    const title = document.createElement("div");
    title.className = "card-title";
    title.textContent = item.title || "";
    card.append(img, title);
    card.addEventListener("click", () => {
        mainView?.classList.add("hidden");
        watchView?.classList.add("hidden");
        watchSide?.classList.add("hidden");
        userMenu.hideListsView();
        closeRoomPanel();
        currentMediaItem = item;
        saveSessionState({ view: "detail", mediaItem: item, episodeUrl: "" });
        detailView.open(item);
    });
    return card;
}

function triggerGridSlide(direction = 1) {
    if (!resultsGrid) return;
    resultsGrid.classList.remove("slide-next", "slide-prev");
    void resultsGrid.offsetWidth;
    resultsGrid.classList.add(direction >= 0 ? "slide-next" : "slide-prev");
}

function renderCatalogItems(items, keepVisibleCount = false, slideDir = 0) {
    const cat = CATEGORIES[categoryIndex % CATEGORIES.length] || CATEGORIES[0];
    orderedItems = orderItemsByCategory(items, categoryIndex);
    visibleCount = keepVisibleCount ? Math.min(Math.max(BATCH_SIZE, visibleCount), orderedItems.length) : Math.min(BATCH_SIZE, orderedItems.length);
    resultsGrid.innerHTML = "";
    if (categoryPill) categoryPill.textContent = cat.label;
    orderedItems.slice(0, visibleCount).forEach((item) => resultsGrid.appendChild(createCardElement(item)));
    if (slideDir !== 0) triggerGridSlide(slideDir);
    syncLoadMoreVisibility();
}

async function handleLoadMore() {
    if (visibleCount < orderedItems.length) {
        const nextEnd = Math.min(orderedItems.length, visibleCount + BATCH_SIZE);
        orderedItems.slice(visibleCount, nextEnd).forEach((item) => resultsGrid.appendChild(createCardElement(item)));
        visibleCount = nextEnd;
        saveSessionState({ visibleCount });
        syncLoadMoreVisibility();
        return;
    }
    await loadCatalog(currentPage + 1, currentSearch, false, 0, false, 1);
}

async function stepCategory(delta) {
    if (delta > 0) {
        hasUsedRightArrow = true;
        if (categoryIndex + 1 >= CATEGORIES.length) {
            categoryIndex = 0;
            await loadCatalog(currentPage + 1, currentSearch, false, 0, false, 1);
            syncArrowVisibility();
            return;
        }
        categoryIndex += 1;
    } else if (categoryIndex > 0) {
        categoryIndex -= 1;
    }
    syncArrowVisibility();
    renderCatalogItems(currentItems, false, delta);
    saveSessionState({ categoryIndex, hasUsedRightArrow, visibleCount });
}

async function loadCatalog(page = 1, search = "", forceRefresh = false, restoreScrollY = 0, keepVisibleCount = false, slideDir = 0) {
    currentPage = Math.max(1, page);
    currentSearch = search.trim();
    if (searchInput && searchInput.value !== currentSearch) searchInput.value = currentSearch;
    detailView.hide();
    userMenu.hideListsView();
    closeRoomPanel();
    watchView?.classList.add("hidden");
    watchSide?.classList.add("hidden");
    mainView?.classList.remove("hidden");

    const qs = new URLSearchParams({ page: String(currentPage), search: currentSearch, refresh: forceRefresh ? "1" : "0" });
    const cacheKey = `catalog:${currentPage}:${currentSearch.toLowerCase()}`;
    const cached = !forceRefresh ? readCache(cacheKey) : null;
    if (cached?.items?.length) {
        currentItems = cached.items;
        emptyState.classList.add("hidden");
        loadingState?.classList.add("hidden");
        renderCatalogItems(currentItems, keepVisibleCount, slideDir);
        if (restoreScrollY > 0) requestAnimationFrame(() => window.scrollTo(0, restoreScrollY));
        saveSessionState({ view: "menu", scrollY: restoreScrollY });
        return;
    }

    resultsGrid.innerHTML = "";
    loadMoreWrap?.classList.add("is-hidden");
    emptyState.classList.add("hidden");
    loadingState?.classList.remove("hidden");
    try {
        const res = await fetch(`${apiBase}/api/bridge/animeav1?${qs.toString()}`);
        const data = await res.json();
        const items = Array.isArray(data.items) ? data.items : [];
        if (!res.ok || !items.length) {
            emptyState.textContent = "Problema con los datos";
            emptyState.classList.remove("hidden");
            return;
        }
        currentItems = items;
        writeCache(cacheKey, data);
        renderCatalogItems(currentItems, keepVisibleCount, slideDir);
        if (restoreScrollY > 0) requestAnimationFrame(() => window.scrollTo(0, restoreScrollY));
        saveSessionState({ view: "menu", scrollY: restoreScrollY });
    } catch (_) {
        emptyState.textContent = "Problema con los datos";
        emptyState.classList.remove("hidden");
    } finally {
        loadingState?.classList.add("hidden");
    }
}

async function openAnimeTitle(item, { broadcast = false, targetEpisodeUrl = "", position = 0, playing = false, episodesOverride = null } = {}) {
    currentMediaItem = item;
    detailView.hide();
    userMenu.hideListsView();
    closeRoomPanel();
    mainView?.classList.add("hidden");
    watchView?.classList.remove("hidden");
    watchSide?.classList.remove("hidden");
    loadMoreWrap?.classList.add("is-hidden");
    engine.invalidate();

    watchAnimeTitle.textContent = item.title || "";
    watchEpTitle.textContent = "Episodio 1";
    sideEpisodes.innerHTML = "";

    let eps = Array.isArray(episodesOverride) ? episodesOverride : readCache(`episodes:${item.url}`) || [];
    if (!eps.length) {
        try {
            const res = await fetch(`${apiBase}/api/anime/episodes?provider=animeav1&url=${encodeURIComponent(item.url)}`);
            if (res.ok) {
                eps = await res.json();
                writeCache(`episodes:${item.url}`, eps);
            }
        } catch (_) {}
    }

    const playTarget = async (epUrl, epTitle) => {
        currentEpisodeUrl = epUrl;
        saveSessionState({ view: "watch", mediaItem: item, episodeUrl: epUrl, position });
        applyingRemoteSync = !broadcast;
        await engine.playEpisode(epUrl, item.title);
        applyingRemoteSync = false;
        if (position > 0 && watchVideo) watchVideo.currentTime = position;
        if (playing && watchVideo) watchVideo.play().catch(() => {});
        if (broadcast && ws && ws.readyState === WebSocket.OPEN && isHost) {
            ws.send(JSON.stringify({ type: "change_media", media_url: epUrl, media_title: item.title || epTitle, referer: item.url }));
        }
    };

    if (!eps.length) {
        await playTarget(targetEpisodeUrl || item.url, item.title);
        return;
    }

    const activeIdx = Math.max(0, eps.findIndex((e) => e.url === targetEpisodeUrl));
    eps.forEach((ep, idx) => {
        const btn = document.createElement("button");
        btn.className = "side-ep" + (idx === activeIdx ? " active" : "");
        btn.textContent = ep.number ?? String(idx + 1);
        btn.addEventListener("click", () => {
            sideEpisodes.querySelectorAll(".side-ep").forEach((b) => b.classList.remove("active"));
            btn.classList.add("active");
            const epTitle = ep.title || `Episodio ${ep.number || idx + 1}`;
            watchEpTitle.textContent = epTitle;
            playTarget(ep.url, epTitle);
        });
        sideEpisodes.appendChild(btn);
    });

    const selected = eps[activeIdx];
    const selectedTitle = selected.title || `Episodio ${selected.number || activeIdx + 1}`;
    watchEpTitle.textContent = selectedTitle;
    await playTarget(selected.url, selectedTitle);
}

function connectRoom(code, hostFlag, showPanel = false) {
    const cleanCode = extractRoomCode(code);
    if (!cleanCode) return;
    roomCode = cleanCode;
    isHost = hostFlag;
    saveSessionState({ roomCode, isHost });
    if (ws) try { ws.close(); } catch (_) {}
    ws = new WebSocket(`${ROOM_WS_BASE}/ws/${encodeURIComponent(roomCode)}?name=AnimeAv`);
    ws.onmessage = (ev) => {
        try {
            const msg = JSON.parse(ev.data);
            if (msg.type === "sync_state" || msg.type === "change_media") {
                if (msg.media_url) {
                    openAnimeTitle(
                        { title: msg.media_title || "Sala compartida", url: msg.referer || msg.media_url, poster: currentMediaItem?.poster || "" },
                        { broadcast: false, targetEpisodeUrl: msg.media_url, position: msg.position || 0, playing: Boolean(msg.playing) }
                    );
                }
            } else if (msg.type === "play") {
                if (typeof msg.position === "number") watchVideo.currentTime = msg.position;
                watchVideo.play().catch(() => {});
            } else if (msg.type === "pause") {
                if (typeof msg.position === "number") watchVideo.currentTime = msg.position;
                watchVideo.pause();
            } else if (msg.type === "seek" && typeof msg.position === "number") {
                watchVideo.currentTime = msg.position;
            }
        } catch (_) {}
    };
    roomIdle?.classList.add("hidden");
    roomActive?.classList.remove("hidden");
    roomPanel?.classList.toggle("hidden", !showPanel);
    if (roomCodeText) roomCodeText.textContent = roomCode;
    if (roomCodeInput) roomCodeInput.value = roomCode;
    clearRoomError();
}

async function joinRoomFromInput() {
    const code = extractRoomCode(roomCodeInput?.value || "");
    if (!code) {
        setRoomError("Escribe un código o pega un enlace de sala.");
        return;
    }
    clearRoomError();
    if (ROOM_API_BASE && ROOM_API_BASE !== apiBase) {
        try {
            const res = await fetch(`${ROOM_API_BASE}/api/rooms/${encodeURIComponent(code)}`);
            if (res.status === 404) {
                setRoomError("La sala no existe o expiró.");
                toast("Sala no encontrada");
                return;
            }
        } catch (_) {
            // Si el endpoint GET no está habilitado o falla de red, intentar conexión WS directa
        }
    }
    connectRoom(code, false, false);
    toast(`Unido a la sala ${code}`);
}

roomBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    roomPanel?.classList.toggle("hidden");
    if (!roomPanel?.classList.contains("hidden") && !roomCode) {
        roomCodeInput?.focus();
    }
});

roomCreate?.addEventListener("click", async () => {
    try {
        const res = await fetch(`${ROOM_API_BASE}/api/rooms`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                media_url: currentEpisodeUrl || currentMediaItem?.url || "",
                media_title: currentMediaItem?.title || "",
            }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 429 || res.status === 503 || data.code === "RATE_LIMIT") {
            const wait = formatNextUtcReset(data.reset_at);
            const msg = `No disponible por el momento. Disponible en aprox. ${wait}`;
            setRoomError(msg);
            toast(msg);
            return;
        }
        if (data.room_id) {
            const shareText = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(data.room_id)}`;
            navigator.clipboard?.writeText(shareText).catch(() => {});
            connectRoom(data.room_id, true, false);
            toast(`Sala ${data.room_id} creada y enlace copiado`);
        }
    } catch (_) {
        const msg = `No disponible por el momento. Disponible en aprox. ${formatNextUtcReset()}`;
        setRoomError(msg);
        toast(msg);
    }
});

roomJoin?.addEventListener("click", joinRoomFromInput);
roomCodeInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
        e.preventDefault();
        joinRoomFromInput();
    }
});

roomCopy?.addEventListener("click", () => {
    const shareText = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(roomCode)}`;
    navigator.clipboard?.writeText(shareText).catch(() => {});
    toast("Enlace de sala copiado");
});

roomLeave?.addEventListener("click", () => {
    if (ws) try { ws.close(); } catch (_) {}
    ws = null; roomCode = ""; isHost = false;
    saveSessionState({ roomCode: "", isHost: false });
    roomActive?.classList.add("hidden");
    roomIdle?.classList.remove("hidden");
    clearRoomError();
    closeRoomPanel();
});

logoHome?.addEventListener("click", (e) => {
    e.preventDefault();
    if (searchInput) searchInput.value = "";
    categoryIndex = 0; hasUsedRightArrow = false; visibleCount = BATCH_SIZE;
    syncArrowVisibility();
    loadCatalog(1, "", false, 0, false, -1);
});
searchForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    categoryIndex = 0; visibleCount = BATCH_SIZE;
    loadCatalog(1, searchInput?.value || "", false, 0, false, 1);
});
watchBack?.addEventListener("click", () => {
    engine.invalidate();
    watchView?.classList.add("hidden");
    watchSide?.classList.add("hidden");
    if (currentMediaItem?.url) {
        saveSessionState({ view: "detail", mediaItem: currentMediaItem });
        detailView.open(currentMediaItem);
    } else {
        loadCatalog(currentPage, currentSearch, false, 0, true);
    }
});

window.addEventListener("scroll", () => {
    syncLoadMoreVisibility();
    clearTimeout(scrollSaveTimer);
    scrollSaveTimer = setTimeout(() => saveSessionState({ scrollY: window.scrollY || 0 }), 120);
}, { passive: true });

["play", "pause", "seeked", "timeupdate"].forEach((ev) => {
    watchVideo?.addEventListener(ev, () => {
        saveSessionState({ position: watchVideo.currentTime || 0 });
        if (ev === "timeupdate" || !ws || ws.readyState !== WebSocket.OPEN || !isHost) return;
        ws.send(JSON.stringify({ type: ev === "seeked" ? "seek" : ev, position: watchVideo.currentTime || 0 }));
    });
});

setupAppBranding();
injectCarouselStyles();
setupCarouselControls();
injectJoinOptionInUserMenu();

(async function boot() {
    const saved = loadSessionState();
    const urlRoomCode = extractRoomCode(new URLSearchParams(window.location.search).get("room") || "");
    if (!saved) {
        await loadCatalog(1, "", false, 0, false);
        if (urlRoomCode) connectRoom(urlRoomCode, false, false);
        initGitActu({ onToast: toast });
        return;
    }
    categoryIndex = Number.isInteger(saved.categoryIndex) ? saved.categoryIndex : 0;
    hasUsedRightArrow = Boolean(saved.hasUsedRightArrow);
    visibleCount = Number.isInteger(saved.visibleCount) ? saved.visibleCount : BATCH_SIZE;
    syncArrowVisibility();
    if (urlRoomCode) {
        connectRoom(urlRoomCode, false, false);
    } else if (saved.roomCode) {
        connectRoom(saved.roomCode, Boolean(saved.isHost), false);
    }
    if (saved.view === "detail" && saved.mediaItem?.url) {
        mainView?.classList.add("hidden");
        currentMediaItem = saved.mediaItem;
        await detailView.open(saved.mediaItem);
    } else if (saved.view === "watch" && saved.mediaItem?.url) {
        await openAnimeTitle(saved.mediaItem, {
            broadcast: false,
            targetEpisodeUrl: saved.episodeUrl || saved.mediaItem.url,
            position: saved.position || 0,
            playing: false,
        });
    } else {
        await loadCatalog(saved.page || 1, saved.search || "", false, saved.scrollY || 0, true);
    }
    initGitActu({ onToast: toast });
})();