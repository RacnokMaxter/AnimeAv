import { RoomSessionController } from "/room_session.js";

export function createRoomsController({ apiBase, roomApiBase, roomWsBase, refs, onToast, getMedia, onOpenAnime, onSaveState, onCloseMenu }) {
    let roomCode = "", isHost = false, isCreating = false;
    const members = new Map();

    const extractCode = (raw) => {
        const clean = String(raw || "").trim();
        if (!clean) return "";
        try {
            const u = new URL(clean);
            const q = u.searchParams.get("room");
            if (q) return q.trim().toUpperCase();
            const parts = u.pathname.split("/").filter(Boolean);
            if (parts.length) return parts[parts.length - 1].trim().toUpperCase();
        } catch (_) {}
        return clean.replace(/^#/, "").trim().toUpperCase();
    };

    const httpToWs = (base) => {
        const clean = String(base || "").trim().replace(/\/+$/, "");
        if (clean.startsWith("https://")) return "wss://" + clean.slice(8);
        if (clean.startsWith("http://")) return "ws://" + clean.slice(7);
        return roomWsBase;
    };

    const setError = (msg) => {
        if (refs.roomError) { refs.roomError.textContent = msg; refs.roomError.classList.remove("hidden"); }
        const mErr = document.getElementById("av-join-room-error");
        if (mErr) { mErr.textContent = msg; mErr.classList.remove("hidden"); }
    };

    const clearError = () => {
        if (refs.roomError) { refs.roomError.textContent = ""; refs.roomError.classList.add("hidden"); }
        const mErr = document.getElementById("av-join-room-error");
        if (mErr) { mErr.textContent = ""; mErr.classList.add("hidden"); }
    };

    const getUser = () => {
        try {
            const s = JSON.parse(localStorage.getItem("animeav_user_session_v2") || "null");
            if (s?.signedIn && s?.name) return { name: s.name, email: s.email || "" };
        } catch (_) {}
        return { name: "AnimeAv", email: "" };
    };

    const closePanel = () => { refs.roomPanel?.classList.add("hidden"); onCloseMenu?.(); };

    async function syncVideo(videoEl, pos, playing) {
        if (!videoEl) return;
        const target = Number(pos || 0);
        if (Number.isFinite(target) && Math.abs((videoEl.currentTime || 0) - target) > 1) {
            try { videoEl.currentTime = target; } catch (_) {}
        }
        if (playing) {
            try { videoEl.muted = false; await videoEl.play(); }
            catch (_) { videoEl.muted = true; await videoEl.play().catch(() => {}); }
        } else if (!videoEl.paused) videoEl.pause();
    }

    const roomSession = new RoomSessionController({
        apiBase, wsBase: roomWsBase, getSessionUser: getUser,
        getCurrentMedia: () => {
            const { item, episodeUrl } = getMedia();
            return { title: item?.title || "", url: item?.url || "", referer: item?.url || episodeUrl || "", episodeUrl: episodeUrl || "" };
        },
        onMembersChange: (list, code) => { roomCode = code; members.clear(); list.forEach((m) => members.set(m.name.toLowerCase(), m)); },
        onToast,
        onRemoteMedia: async ({ mediaUrl, mediaTitle, referer, position, playing }) => {
            await onOpenAnime({ title: mediaTitle || "Sala compartida", url: referer || mediaUrl, poster: getMedia().item?.poster || "" }, { broadcast: false, targetEpisodeUrl: mediaUrl, position, playing });
        },
        onRemotePlay: async (pos) => {
            roomSession.applyingRemote = true;
            try { await syncVideo(refs.watchVideo, pos, true); }
            finally { roomSession.applyingRemote = false; }
        },
        onRemotePause: async (pos) => {
            roomSession.applyingRemote = true;
            try { await syncVideo(refs.watchVideo, pos, false); }
            finally { roomSession.applyingRemote = false; }
        },
        onRemoteSeek: (pos) => { if (refs.watchVideo && Number.isFinite(pos)) refs.watchVideo.currentTime = pos; },
        onSessionStateChange: ({ roomCode: c, isHost: h }) => { roomCode = c; isHost = h; onSaveState({ roomCode, isHost }); },
    });

    function connect(code, hostFlag, showPanel = false, wsOverride = "") {
        const clean = extractCode(code);
        if (!clean) return;
        roomCode = clean; isHost = Boolean(hostFlag);
        roomSession.connect(clean, isHost, wsOverride || roomWsBase);
        refs.roomIdle?.classList.add("hidden"); refs.roomActive?.classList.remove("hidden");
        refs.roomPanel?.classList.toggle("hidden", !showPanel);
        if (refs.roomCodeText) refs.roomCodeText.textContent = roomCode;
        if (refs.roomCodeInput) refs.roomCodeInput.value = roomCode;
        clearError();
    }

    async function createRoom() {
        if (isCreating) return;
        isCreating = true;
        if (refs.roomCreate) { refs.roomCreate.disabled = true; refs.roomCreate.textContent = "Creando..."; }
        clearError();
        const isLocal = ["127.0.0.1", "localhost"].includes(window.location.hostname);
        const bases = Array.from(new Set((isLocal ? [apiBase, roomApiBase] : [roomApiBase, apiBase]).filter(Boolean)));
        const { item, episodeUrl } = getMedia();
        try {
            for (const base of bases) {
                const ctrl = new AbortController();
                const t = setTimeout(() => ctrl.abort(), 3000);
                try {
                    const res = await fetch(`${base}/api/rooms`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        signal: ctrl.signal,
                        body: JSON.stringify({ media_url: episodeUrl || item?.url || "", media_title: item?.title || "" }),
                    });
                    const data = await res.json().catch(() => ({}));
                    if (res.ok && data.room_id) {
                        const id = String(data.room_id).trim().toUpperCase();
                        navigator.clipboard?.writeText(id).catch(() => {});
                        connect(id, true, true, base === apiBase ? roomWsBase : httpToWs(base));
                        onToast(`Código ${id} copiado`);
                        return;
                    }
                } catch (_) {} finally { clearTimeout(t); }
            }
            setError("No se pudo crear la sala.");
        } finally {
            isCreating = false;
            if (refs.roomCreate) { refs.roomCreate.disabled = false; refs.roomCreate.textContent = "Crear sala"; }
        }
    }

    function bindEvents() {
        refs.roomBtn?.addEventListener("click", (e) => { e.stopPropagation(); refs.roomPanel?.classList.toggle("hidden"); });
        refs.roomCreate?.addEventListener("click", createRoom);
        refs.roomJoin?.addEventListener("click", () => {
            const c = extractCode(refs.roomCodeInput?.value || "");
            if (!c) return setError("Escribe un código de sala.");
            connect(c, false, false);
        });
        refs.roomCopy?.addEventListener("click", () => {
            const c = extractCode(roomCode || refs.roomCodeText?.textContent || "");
            if (c) { navigator.clipboard?.writeText(c).catch(() => {}); onToast(`Código ${c} copiado`); }
        });
        refs.roomLeave?.addEventListener("click", () => {
            roomSession.disconnect(true);
            roomCode = ""; isHost = false; members.clear();
            refs.roomActive?.classList.add("hidden"); refs.roomIdle?.classList.remove("hidden");
            closePanel();
        });
    }

    return { roomSession, connect, closePanel, createRoom, syncVideo, bindEvents, extractCode };
}