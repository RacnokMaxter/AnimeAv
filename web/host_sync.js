export class HostSyncTracker {
    constructor({
        intervalMs = 500,
        roomSession,
        getHostSnapshot,
        onRemoteSnapshot,
    }) {
        this.intervalMs = intervalMs;
        this.roomSession = roomSession;
        this.getHostSnapshot = getHostSnapshot;
        this.onRemoteSnapshot = onRemoteSnapshot;

        this._timer = null;
        this._lastSentSignature = "";
        this._lastSentAt = 0;
        this._lastAppliedSignature = "";
        this._lastAppliedAt = 0;
    }

    start() {
        this.stop();
        this._timer = setInterval(() => {
            this.tick();
        }, this.intervalMs);
    }

    stop() {
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
    }

    tick() {
        if (!this.roomSession?.isConnected || !this.roomSession?.isHost) return;
        if (this.roomSession?.applyingRemote) return;

        const snap = this.getHostSnapshot?.();
        if (!snap) return;

        const position = Number.isFinite(Number(snap.position)) ? Number(snap.position) : 0;
        const playing = Boolean(snap.playing);
        const mediaUrl = String(snap.mediaUrl || "").trim();
        const mediaTitle = String(snap.mediaTitle || "").trim();
        const referer = String(snap.referer || mediaUrl).trim();
        const view = String(snap.view || "menu");

        const signature = `${view}|${mediaUrl}|${playing ? 1 : 0}|${Math.floor(position * 2)}`;
        const now = Date.now();

        // Evita saturar si nada cambió; reenvía un latido cada 2.5s para nuevos entrantes
        if (signature === this._lastSentSignature && now - this._lastSentAt < 2500) {
            return;
        }

        this._lastSentSignature = signature;
        this._lastSentAt = now;

        this.roomSession.sendHostPulse({
            view,
            media_url: mediaUrl,
            media_title: mediaTitle,
            referer,
            position,
            playing,
        });
    }

    applyRemotePulse(msg) {
        if (!msg || this.roomSession?.isHost) return;

        const view = String(msg.view || "watch");
        const mediaUrl = String(msg.media_url || "").trim();
        const mediaTitle = String(msg.media_title || "Sala compartida").trim();
        const referer = String(msg.referer || mediaUrl).trim();
        const position = Number.isFinite(Number(msg.position)) ? Number(msg.position) : 0;
        const playing = Boolean(msg.playing);

        const sig = `${view}|${mediaUrl}|${playing ? 1 : 0}|${Math.floor(position * 2)}`;
        const now = Date.now();
        if (sig === this._lastAppliedSignature && now - this._lastAppliedAt < 350) {
            return;
        }
        this._lastAppliedSignature = sig;
        this._lastAppliedAt = now;

        this.onRemoteSnapshot?.({
            view,
            mediaUrl,
            mediaTitle,
            referer,
            position,
            playing,
        });
    }
}

export class HostSyncTracker {
    constructor({
        intervalMs = 500,
        roomSession,
        getHostSnapshot,
        onRemoteSnapshot,
    }) {
        this.intervalMs = intervalMs;
        this.roomSession = roomSession;
        this.getHostSnapshot = getHostSnapshot;
        this.onRemoteSnapshot = onRemoteSnapshot;

        this._timer = null;
        this._lastSentSignature = "";
        this._lastSentAt = 0;
        this._lastAppliedMediaUrl = "";
        this._lastAppliedAt = 0;
    }

    start() {
        this.stop();
        this._timer = setInterval(() => {
            this.tick();
        }, this.intervalMs);
    }

    stop() {
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
    }

    tick() {
        if (!this.roomSession?.isConnected || !this.roomSession?.isHost) return;
        if (this.roomSession?.applyingRemote) return;

        const snap = this.getHostSnapshot?.();
        if (!snap) return;

        const position = Number.isFinite(Number(snap.position)) ? Number(snap.position) : 0;
        const playing = Boolean(snap.playing);
        const mediaUrl = String(snap.mediaUrl || "").trim();
        const mediaTitle = String(snap.mediaTitle || "").trim();
        const referer = String(snap.referer || mediaUrl).trim();
        const view = String(snap.view || "menu");

        const signature = `${view}|${mediaUrl}|${playing ? 1 : 0}|${Math.floor(position * 2)}`;
        const now = Date.now();

        if (signature === this._lastSentSignature && now - this._lastSentAt < 2500) {
            return;
        }

        this._lastSentSignature = signature;
        this._lastSentAt = now;

        this.roomSession.sendHostPulse({
            view,
            media_url: mediaUrl,
            media_title: mediaTitle,
            referer,
            position,
            playing,
        });
    }

    applyRemotePulse(msg) {
        if (!msg || this.roomSession?.isHost) return;

        const view = String(msg.view || "watch");
        const mediaUrl = String(msg.media_url || "").trim();
        const mediaTitle = String(msg.media_title || "Sala compartida").trim();
        const referer = String(msg.referer || mediaUrl).trim();
        const position = Number.isFinite(Number(msg.position)) ? Number(msg.position) : 0;
        const playing = Boolean(msg.playing);

        const mediaChanged = Boolean(mediaUrl && mediaUrl !== this._lastAppliedMediaUrl);
        const now = Date.now();
        if (!mediaChanged && now - this._lastAppliedAt < 350) {
            return;
        }

        if (mediaUrl) {
            this._lastAppliedMediaUrl = mediaUrl;
        }
        this._lastAppliedAt = now;

        this.onRemoteSnapshot?.({
            view,
            mediaUrl,
            mediaTitle,
            referer,
            position,
            playing,
            mediaChanged,
        });
    }
}

export class HostSyncTracker {
    constructor({
        intervalMs = 350,
        roomSession,
        getHostSnapshot,
        onRemoteSnapshot,
    }) {
        this.intervalMs = intervalMs;
        this.roomSession = roomSession;
        this.getHostSnapshot = getHostSnapshot;
        this.onRemoteSnapshot = onRemoteSnapshot;

        this._timer = null;
        this._lastSentSig = "";
        this._lastAppliedSeq = 0;
        this._lastMediaUrl = "";
        this._pendingPlay = null;
        this._unlockBound = false;
    }

    start() {
        this.stop();
        this._bindUserUnlock();
        this._timer = setInterval(() => this._tick(), this.intervalMs);
    }

    stop() {
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
    }

    _bindUserUnlock() {
        if (this._unlockBound) return;
        this._unlockBound = true;
        const retry = () => {
            if (!this._pendingPlay) return;
            const { videoEl, position } = this._pendingPlay;
            if (!videoEl) return;
            if (Number.isFinite(position) && Math.abs((videoEl.currentTime || 0) - position) > 1.2) {
                try { videoEl.currentTime = position; } catch (_) {}
            }
            videoEl.muted = false;
            videoEl.play().then(() => {
                this._pendingPlay = null;
            }).catch(() => {});
        };
        window.addEventListener("pointerdown", retry, { passive: true });
        window.addEventListener("keydown", retry, { passive: true });
    }

    notifyHostAction(action = "play", override = {}) {
        const snap = { ...this.getHostSnapshot(), ...override };
        if (!this.roomSession?.isConnected || !this.roomSession?.isHost) return;
        const seq = Date.now();
        const payload = {
            type: "host_pulse",
            action,
            seq,
            view: snap.view || "watch",
            media_url: snap.mediaUrl || "",
            media_title: snap.mediaTitle || "",
            referer: snap.referer || snap.mediaUrl || "",
            position: Number(snap.position || 0),
            playing: Boolean(snap.playing),
        };
        this._sendRaw(payload);
    }

    _sendRaw(payload) {
        const ws = this.roomSession?.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        try {
            ws.send(JSON.stringify(payload));
        } catch (_) {}
    }

    _tick() {
        if (!this.roomSession?.isConnected || !this.roomSession?.isHost) return;
        const snap = this.getHostSnapshot?.();
        if (!snap) return;

        const posBucket = Math.floor(Number(snap.position || 0) * 2) / 2;
        const sig = `${snap.view}|${snap.mediaUrl}|${snap.playing ? 1 : 0}|${posBucket}`;
        if (sig === this._lastSentSig) return;
        this._lastSentSig = sig;

        this._sendRaw({
            type: "host_pulse",
            seq: Date.now(),
            view: snap.view || "menu",
            media_url: snap.mediaUrl || "",
            media_title: snap.mediaTitle || "",
            referer: snap.referer || snap.mediaUrl || "",
            position: Number(snap.position || 0),
            playing: Boolean(snap.playing),
        });
    }

    async applyRemotePulse(msg) {
        if (!msg || this.roomSession?.isHost) return;
        const seq = Number(msg.seq || 0);
        if (seq && seq < this._lastAppliedSeq) return;
        if (seq) this._lastAppliedSeq = seq;

        const mediaUrl = String(msg.media_url || msg.mediaUrl || "");
        const mediaTitle = String(msg.media_title || msg.mediaTitle || "");
        const referer = String(msg.referer || mediaUrl);
        const position = Number(msg.position || 0);
        const playing = Boolean(msg.playing);
        const mediaChanged = Boolean(mediaUrl && mediaUrl !== this._lastMediaUrl);
        if (mediaUrl) this._lastMediaUrl = mediaUrl;

        await this.onRemoteSnapshot?.({
            view: String(msg.view || "watch"),
            mediaUrl,
            mediaTitle,
            referer,
            position,
            playing,
            mediaChanged,
            action: String(msg.action || ""),
        });
    }

    armPendingPlay(videoEl, position = 0) {
        this._pendingPlay = { videoEl, position: Number(position || 0) };
    }

    clearPendingPlay() {
        this._pendingPlay = null;
    }
}