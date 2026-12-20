import { AnimeDetailView } from "/anime_detail.js";
import { UserMenuController } from "/user_menu.js";
import { initGitActu } from "/gitActu.js";
import { attachAnimeSynopsisToDetail } from "/anime_synopsis.js";
import { createCatalogController } from "/catalog_ui.js";
import { createPlayerController } from "/player_ui.js";
import { createRoomsController } from "/rooms_ui.js";

const $ = (id) => document.getElementById(id);

const refs = {
    logoHome: $("logo-home"),
    searchForm: $("search-form"),
    searchInput: $("search-input"),
    reloadBtn: $("reload-av1-btn"),
    pagePrev: $("page-prev"),
    pageNext: $("page-next"),
    sectionTitle: $("section-title"),
    bridgeStatus: $("bridge-status"),
    resultsGrid: $("results-grid"),
    emptyState: $("empty-state"),
    loadingState: $("loading-state"),
    mainView: document.querySelector(".main-content"),
    watchView: $("watch-view"),
    watchSide: $("watch-side"),
    watchBack: $("watch-back"),
    watchVideo: $("watch-video"),
    playerPlaceholder: $("player-placeholder"),
    watchAnimeTitle: $("watch-anime-title"),
    watchEpTitle: $("watch-ep-title"),
    sideEpisodes: $("side-episodes"),
    roomBtn: $("room-btn"),
    roomPanel: $("room-panel"),
    roomIdle: $("room-view-idle"),
    roomActive: $("room-view-active"),
    roomCreate: $("room-create"),
    roomJoin: $("room-join"),
    roomCodeInput: $("room-code-input"),
    roomCodeText: $("room-code-text"),
    roomCopy: $("room-copy-code"),
    roomLeave: $("room-leave"),
    roomError: $("room-error"),
    roomToast: $("room-toast"),
};

const apiBase = window.location.origin;
const roomApiBase = (window.__ANIMEAV_ROOM_API__ || "").trim().replace(/\/+$/, "") || apiBase;
const roomWsBase = (window.__ANIMEAV_ROOM_WS__ || "").trim().replace(/\/+$/, "") || `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}`;
const LOGO_DATA_URL = "data:image/svg+xml;utf8," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="118" fill="#0b0f19"/><path d="M196 154l168 102-168 102V154z" fill="#38bdf8"/></svg>`);

const CACHE_PREFIX = "animeav_cache_v3:";
const SESSION_KEY = "animeav_session_v9";
const memCache = new Map();
const cache = {
    read(key) {
        const m = memCache.get(key);
        if (m && Date.now() - m.ts < 21600000) return m.data;
        try {
            const p = JSON.parse(localStorage.getItem(CACHE_PREFIX + key) || "null");
            if (p && Date.now() - p.ts < 21600000) return p.data;
        } catch (_) {}
        return null;
    },
    write(key, data) {
        const entry = { ts: Date.now(), data };
        memCache.set(key, entry);
        try { localStorage.setItem(CACHE_PREFIX + key, JSON.stringify(entry)); } catch (_) {}
    },
};

function scrubTexts(root = document.body) {
    if (!root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
        const v = String(n.nodeValue || "").trim();
        if (/^selecciona un episodio/i.test(v) || /^no disponible en este momento$/i.test(v) || /^conectando servidor/i.test(v)) {
            n.nodeValue = "";
        }
    }
}

function toast(msg) {
    if (!refs.roomToast) return;
    refs.roomToast.textContent = msg;
    refs.roomToast.classList.add("show");
    setTimeout(() => refs.roomToast.classList.remove("show"), 2600);
}

let currentItem = null;
let currentEpUrl = "";

function saveState(extra = {}) {
    try {
        const prev = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "{}");
        const cat = catalog.getState();
        sessionStorage.setItem(SESSION_KEY, JSON.stringify({
            ...prev,
            view: refs.watchView && !refs.watchView.classList.contains("hidden") ? "watch" : "menu",
            ...cat,
            scrollY: window.scrollY || 0,
            mediaItem: currentItem,
            episodeUrl: currentEpUrl,
            position: refs.watchVideo?.currentTime || 0,
            ...extra,
        }));
    } catch (_) {}
}

function showFatal(msg) {
    refs.loadingState?.classList.add("hidden");
    if (!refs.emptyState) return;
    refs.emptyState.style.cssText = "display:flex;padding:32px 16px;color:#fca5a5;";
    refs.emptyState.textContent = msg;
    refs.emptyState.classList.remove("hidden");
}

window.addEventListener("error", (e) => showFatal(`Error JS: ${e.message || "consola"}`));
window.addEventListener("unhandledrejection", (e) => showFatal(`Error async: ${e.reason?.message || e.reason || "consola"}`));

if (refs.searchInput) refs.searchInput.placeholder = "";
refs.reloadBtn?.remove();
refs.searchForm?.querySelectorAll('button[type="submit"], input[type="submit"]').forEach((el) => el.remove());
refs.sectionTitle?.remove();
refs.bridgeStatus?.remove();
refs.roomPanel?.classList.add("hidden");

let userMenu = null;
let detailView = null;

const rooms = createRoomsController({
    apiBase, roomApiBase, roomWsBase, refs, onToast: toast,
    getMedia: () => ({ item: currentItem, episodeUrl: currentEpUrl }),
    onOpenAnime: (item, opts) => player.openAnime(item, opts),
    onSaveState: saveState,
    onCloseMenu: () => userMenu?.closeDropdown(),
});

const catalog = createCatalogController({
    apiBase, logoDataUrl: LOGO_DATA_URL, refs, cache,
    onToast: toast,
    onSaveState: saveState,
    onOpenDetail: (item) => {
        currentItem = item;
        refs.mainView?.classList.add("hidden");
        detailView.open(item);
        scrubTexts(document.getElementById("anime-detail-view") || document.body);
        setTimeout(() => {
            scrubTexts(document.getElementById("anime-detail-view") || document.body);
            attachAnimeSynopsisToDetail(item.title || "", apiBase);
        }, 40);
    },
});

const player = createPlayerController({
    apiBase, refs, cache, onSaveState: saveState, onScrub: scrubTexts,
    getRoomContext: () => ({
        roomSession: rooms.roomSession,
        detailView, userMenu,
        closeRoomPanel: rooms.closePanel,
        hideLoadMore: catalog.hideLoadMore,
        syncVideo: rooms.syncVideo,
        getMedia: () => ({ item: currentItem, episodeUrl: currentEpUrl }),
        setMedia: (item, epUrl) => { currentItem = item; currentEpUrl = epUrl; },
    }),
});

detailView = new AnimeDetailView({
    apiBase, readCache: cache.read, writeCache: cache.write, onToast: toast,
    onBackToMenu: () => {
        player.invalidate();
        detailView.hide();
        document.body.classList.remove("av-watch-mode");
        document.getElementById("av-play-bg")?.classList.remove("is-watch-hidden");
        catalog.load(catalog.getState().page, catalog.getState().search, false, 0, true);
    },
    onPlayEpisode: (item, epUrl, _t, epsList) => {
        detailView.hide();
        player.openAnime(item, { broadcast: true, targetEpisodeUrl: epUrl, episodesOverride: epsList });
    },
});

userMenu = new UserMenuController({
    apiBase, onToast: toast, onCloseRoom: rooms.closePanel,
    onBackToMenu: () => {
        document.body.classList.remove("av-watch-mode");
        document.getElementById("av-play-bg")?.classList.remove("is-watch-hidden");
        catalog.load(1, "", false, 0, true);
    },
    onOpenAnime: (item) => { currentItem = item; detailView.open(item); scrubTexts(document.body); },
    onCreateRoom: async () => { rooms.closePanel(); await rooms.createRoom(); },
});

rooms.bindEvents();
catalog.setupControls();

refs.logoHome?.addEventListener("click", (e) => {
    e.preventDefault();
    document.body.classList.remove("av-watch-mode");
    document.getElementById("av-play-bg")?.classList.remove("is-watch-hidden");
    catalog.resetCategories();
    catalog.load(1, "", false, 0, false, -1);
});
refs.searchForm?.addEventListener("submit", (e) => { e.preventDefault(); catalog.load(1, refs.searchInput?.value || "", false, 0, false, 1); });
refs.watchBack?.addEventListener("click", () => {
    player.invalidate();
    refs.watchView?.classList.add("hidden");
    refs.watchSide?.classList.add("hidden");
    document.body.classList.remove("av-watch-mode");
    document.getElementById("av-play-bg")?.classList.remove("is-watch-hidden");
    if (currentItem?.url) {
        detailView.open(currentItem);
        scrubTexts(document.getElementById("anime-detail-view") || document.body);
        attachAnimeSynopsisToDetail(currentItem.title || "", apiBase);
    } else {
        catalog.load(catalog.getState().page, catalog.getState().search, false, 0, true);
    }
});

(async function boot() {
    const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    const urlRoom = rooms.extractCode(new URLSearchParams(window.location.search).get("room") || "");
    if (urlRoom) rooms.connect(urlRoom, false, false);
    else if (saved?.roomCode) rooms.connect(saved.roomCode, Boolean(saved.isHost), false);
    catalog.applySession(saved);
    if (saved?.view === "watch" && saved.mediaItem?.url) {
        await player.openAnime(saved.mediaItem, { broadcast: false, targetEpisodeUrl: saved.episodeUrl || saved.mediaItem.url, position: saved.position || 0 });
    } else {
        await catalog.load(saved?.page || 1, saved?.search || "", false, saved?.scrollY || 0, true);
    }
    scrubTexts(document.body);
    initGitActu({ onToast: toast });
})();