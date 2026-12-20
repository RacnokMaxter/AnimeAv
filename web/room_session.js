export class RoomSessionController {
    constructor({
        apiBase,
        wsBase,
        getSessionUser,
        getCurrentMedia,
        onMembersChange,
        onToast,
        onRemoteMedia,
        onRemotePlay,
        onRemotePause,
        onRemoteSeek,
        onRemotePulse,
        onSessionStateChange,
    }) {
        this.apiBase = apiBase;
        this.wsBase = wsBase;
        this.getSessionUser = getSessionUser;
        this.getCurrentMedia = getCurrentMedia;
        this.onMembersChange = onMembersChange;
        this.onToast = onToast;
        this.onRemoteMedia = onRemoteMedia;
        this.onRemotePlay = onRemotePlay;
        this.onRemotePause = onRemotePause;
        this.onRemoteSeek = onRemoteSeek;
        this.onRemotePulse = onRemotePulse;
        this.onSessionStateChange = onSessionStateChange;

        this.roomCode = "";
        this.isHost = false;
        this.activeWsBase = wsBase;
        this.ws = null;
        this.members = new Map();
        this.applyingRemote = false;
        this._lastRemoteMediaKey = "";
        this._seenJoinAt = new Map();
    }

    get isConnected() {
        return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
    }

    getMembersList() {
        if (this.members.size) return Array.from(this.members.values());
        const me = this.getSessionUser?.() || { name: "AnimeAv" };
        return [{ name: me.name, isHost: this.isHost }];
    }

    _notifyJoin(name) {
        const clean = String(name || "").trim();
        if (!clean) return;
        const me = this.getSessionUser?.() || { name: "AnimeAv" };
        if (clean.toLowerCase() === String(me.name || "").toLowerCase()) return;

        const now = Date.now();
        const prev = this._seenJoinAt.get(clean.toLowerCase()) || 0;
        if (now - prev < 2500) return;
        this._seenJoinAt.set(clean.toLowerCase(), now);
        this.onToast?.(`${clean} entró a la sala`);
    }

    connect(code, hostFlag = false, wsBaseOverride = "") {
        const cleanCode = String(code || "").trim().toUpperCase();
        if (!cleanCode) return;

        this.roomCode = cleanCode;
        this.isHost = Boolean(hostFlag);
        this.activeWsBase = wsBaseOverride || this.wsBase;
        this.members.clear();
        this._lastRemoteMediaKey = "";

        const me = this.getSessionUser?.() || { name: "AnimeAv", email: "" };
        this.members.set((me.email || me.name).toLowerCase(), { name: me.name, isHost: this.isHost });
        this.onMembersChange?.(this.getMembersList(), this.roomCode);
        this.onSessionStateChange?.({ roomCode: this.roomCode, isHost: this.isHost });

        this.disconnect(false);

        const wsUrl = `${this.activeWsBase}/ws/${encodeURIComponent(this.roomCode)}?name=${encodeURIComponent(me.name)}`;
        let socket = null;
        try {
            socket = new WebSocket(wsUrl);
        } catch (_) {
            this.onToast?.("No se pudo abrir el WebSocket de la sala");
            return;
        }
        this.ws = socket;

        socket.onopen = () => {
            if (this.ws !== socket) return;
            socket.send(JSON.stringify({ type: "hello", user: { name: me.name, isHost: this.isHost } }));
            socket.send(JSON.stringify({ type: "request_sync" }));
            const current = this.getCurrentMedia?.();
            if (this.isHost && current?.episodeUrl) {
                this.sendMediaChange(current.episodeUrl, current.title || "", current.referer || current.url || "");
            }
        };

        socket.onmessage = (ev) => {
            if (this.ws !== socket) return;
            try {
                const msg = JSON.parse(ev.data);
                if (msg.type === "presence_state" && Array.isArray(msg.members)) {
                    const prevNames = new Set(Array.from(this.members.keys()));
                    this.members.clear();
                    msg.members.forEach((m) => {
                        const name = String(m?.name || "Invitado").trim() || "Invitado";
                        const key = name.toLowerCase();
                        this.members.set(key, { name, isHost: Boolean(m?.isHost) });
                        if (!prevNames.has(key)) this._notifyJoin(name);
                    });
                    this.onMembersChange?.(this.getMembersList(), this.roomCode);
                    return;
                }

                if (msg.type === "presence" && msg.name) {
                    const name = String(msg.name).trim() || "Invitado";
                    const key = name.toLowerCase();
                    if (!this.members.has(key)) {
                        this.members.set(key, { name, isHost: false });
                        this._notifyJoin(name);
                        this.onMembersChange?.(this.getMembersList(), this.roomCode);
                    }
                    return;
                }

                if ((msg.type === "hello" || msg.type === "peer_joined") && (msg.user?.name || msg.name)) {
                    const name = String(msg.user?.name || msg.name).trim();
                    const key = name.toLowerCase();
                    const existed = this.members.has(key);
                    this.members.set(key, { name, isHost: Boolean(msg.user?.isHost) });
                    if (!existed) this._notifyJoin(name);
                    this.onMembersChange?.(this.getMembersList(), this.roomCode);
                    return;
                }

                if (msg.type === "host_pulse") {
                    this.onRemotePulse?.(msg);
                    return;
                }

                if (msg.type === "sync_state" || msg.type === "change_media") {
                    const mediaUrl = String(msg.media_url || "").trim();
                    if (!mediaUrl) return;
                    const mediaKey = `${msg.type}:${mediaUrl}:${msg.media_title || ""}`;
                    if (msg.type === "sync_state" && this._lastRemoteMediaKey === mediaKey) return;
                    this._lastRemoteMediaKey = mediaKey;

                    this.applyingRemote = true;
                    Promise.resolve(
                        this.onRemoteMedia?.({
                            mediaUrl,
                            mediaTitle: msg.media_title || "Sala compartida",
                            referer: msg.referer || mediaUrl,
                            position: Number(msg.position || 0),
                            playing: Boolean(msg.playing),
                        })
                    ).finally(() => {
                        setTimeout(() => {
                            this.applyingRemote = false;
                        }, 300);
                    });
                } else if (msg.type === "play") {
                    this.onRemotePlay?.(Number(msg.position || 0));
                } else if (msg.type === "pause") {
                    this.onRemotePause?.(Number(msg.position || 0));
                } else if (msg.type === "seek") {
                    this.onRemoteSeek?.(Number(msg.position || 0));
                }
            } catch (_) {}
        };

        socket.onerror = () => {
            if (this.ws !== socket) return;
            this.onToast?.("Error de conexión en el WebSocket de la sala");
        };

        socket.onclose = () => {
            if (this.ws === socket) this.ws = null;
        };
    }

    sendHostPulse(payload) {
        if (!this.isConnected || !this.isHost || this.applyingRemote) return;
        this.ws.send(JSON.stringify({ type: "host_pulse", ...payload }));
    }

    sendMediaChange(mediaUrl, mediaTitle, referer) {
        const cleanUrl = String(mediaUrl || "").trim();
        if (!this.isConnected || !cleanUrl) return;
        this.ws.send(
            JSON.stringify({
                type: "change_media",
                media_url: cleanUrl,
                media_title: mediaTitle || cleanUrl,
                referer: referer || cleanUrl,
            })
        );
    }

    sendPlaybackEvent(type, position) {
        if (!this.isConnected || this.applyingRemote) return;
        this.ws.send(JSON.stringify({ type, position: Number(position || 0) }));
    }

    disconnect(resetState = true) {
        if (this.ws) {
            try {
                this.ws.onopen = null;
                this.ws.onmessage = null;
                this.ws.onerror = null;
                this.ws.onclose = null;
                this.ws.close();
            } catch (_) {}
            this.ws = null;
        }
        if (resetState) {
            this.roomCode = "";
            this.isHost = false;
            this._lastRemoteMediaKey = "";
            this.members.clear();
            this.onMembersChange?.([], "");
            this.onSessionStateChange?.({ roomCode: "", isHost: false });
        }
    }
}