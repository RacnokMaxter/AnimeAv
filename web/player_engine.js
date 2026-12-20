export class PlayerEngine {
    constructor({ apiBase, videoEl, placeholderEl, onSyncMedia }) {
        this.apiBase = apiBase;
        this.video = videoEl;
        this.placeholder = placeholderEl;
        this.onSyncMedia = onSyncMedia;
        this.hls = null;
        this.session = 0;
    }

    invalidate() {
        this.session++;
        this.clear();
    }

    clear() {
        if (this.hls) {
            try { this.hls.destroy(); } catch (_) {}
            this.hls = null;
        }
        const box = this.video?.parentElement;
        box?.querySelectorAll("iframe.player-iframe").forEach((el) => el.remove());
        if (this.video) {
            this.video.pause();
            this.video.removeAttribute("src");
            this.video.load();
            this.video.style.display = "block";
        }
        if (this.placeholder) {
            this.placeholder.classList.add("hidden");
            this.placeholder.innerHTML = "";
        }
    }

    async playCandidates(candidates, url, title) {
        const sid = ++this.session;
        this.clear();

        let fallbackIframe = null;
        const list = Array.isArray(candidates) ? candidates : [];

        for (const cand of list) {
            if (sid !== this.session) return;
            if (cand.mode === "stream" && cand.proxy_url) {
                const ok = await this._tryStream(cand.proxy_url, cand.kind, sid);
                if (ok) {
                    this.onSyncMedia?.(url, title);
                    return;
                }
            } else if (cand.mode === "embed" && cand.url) {
                const result = await this._tryEmbed(cand.url, sid);
                if (result.ok) {
                    this.onSyncMedia?.(url, title);
                    return;
                }
                if (result.iframe && !fallbackIframe) {
                    fallbackIframe = result.iframe;
                }
            }
        }

        if (fallbackIframe && sid === this.session) {
            this._mountExistingIframe(fallbackIframe);
            this.onSyncMedia?.(url, title);
            return;
        }

        if (this.placeholder) {
            this.placeholder.classList.remove("hidden");
            this.placeholder.innerHTML = "<span>▶</span><small>No disponible en este momento</small>";
        }
    }

    async playEpisode(url, title) {
        const sid = ++this.session;
        this.clear();

        try {
            const res = await fetch(`${this.apiBase}/api/resolve-best`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ url, provider: "animeav1" }),
            });
            const data = await res.json();
            if (sid !== this.session) return;
            this.session--;
            await this.playCandidates(data.candidates, url, title);
        } catch (_) {
            if (sid === this.session && this.placeholder) {
                this.placeholder.classList.remove("hidden");
                this.placeholder.innerHTML = "<span>▶</span><small>No disponible en este momento</small>";
            }
        }
    }

    _mountExistingIframe(iframe) {
        const box = this.video?.parentElement;
        if (!box || !iframe) return;
        if (this.hls) {
            try { this.hls.destroy(); } catch (_) {}
            this.hls = null;
        }
        if (this.video) {
            this.video.pause();
            this.video.removeAttribute("src");
            this.video.load();
            this.video.style.display = "none";
        }
        box.querySelectorAll("iframe.player-iframe").forEach((el) => {
            if (el !== iframe) el.remove();
        });
        if (!iframe.parentElement) {
            box.appendChild(iframe);
        }
        if (this.placeholder) {
            this.placeholder.classList.add("hidden");
            this.placeholder.innerHTML = "";
        }
    }

    _tryStream(proxyUrl, kind, sid) {
        return new Promise((resolve) => {
            if (sid !== this.session || !this.video) return resolve(false);
            this.clear();
            this.placeholder?.classList.add("hidden");
            this.video.style.display = "block";

            let done = false;
            const finish = (ok) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(ok);
            };

            const timer = setTimeout(() => finish(false), 5500);
            this.video.onplaying = () => finish(true);
            this.video.oncanplay = () => finish(true);
            this.video.onerror = () => finish(false);

            const src = `${this.apiBase}${proxyUrl}`;
            if (kind === "hls" && window.Hls?.isSupported()) {
                this.hls = new window.Hls({ maxBufferLength: 12 });
                this.hls.on(window.Hls.Events.ERROR, (_, err) => {
                    if (err?.fatal) finish(false);
                });
                this.hls.loadSource(src);
                this.hls.attachMedia(this.video);
                this.video.play().catch(() => {});
            } else {
                this.video.src = src;
                this.video.play().catch(() => {});
            }
        });
    }

    _tryEmbed(url, sid) {
        return new Promise((resolve) => {
            if (sid !== this.session || !this.video) return resolve({ ok: false, iframe: null });

            const box = this.video.parentElement;
            if (!box) return resolve({ ok: false, iframe: null });

            if (this.hls) {
                try { this.hls.destroy(); } catch (_) {}
                this.hls = null;
            }
            box.querySelectorAll("iframe.player-iframe").forEach((el) => el.remove());
            this.video.pause();
            this.video.style.display = "none";

            let done = false;
            const iframe = document.createElement("iframe");
            iframe.className = "player-iframe";
            iframe.src = url;
            iframe.allowFullscreen = true;
            iframe.setAttribute("referrerpolicy", "no-referrer-when-downgrade");
            iframe.setAttribute("allow", "autoplay; fullscreen; encrypted-media; picture-in-picture");

            const finish = (ok, keepIframe = false) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                if (ok) {
                    this.placeholder?.classList.add("hidden");
                    resolve({ ok: true, iframe });
                } else {
                    resolve({ ok: false, iframe: keepIframe ? iframe : null });
                }
            };

            iframe.onerror = () => finish(false, false);
            iframe.onload = () => {
                iframe.dataset.loaded = "1";
                this.placeholder?.classList.add("hidden");
                try {
                    const bodyText = iframe.contentDocument?.body?.innerText?.trim() || "";
                    if (!bodyText) {
                        finish(false, true);
                        return;
                    }
                } catch (_) {}
                finish(true, true);
            };

            const timer = setTimeout(() => {
                finish(false, Boolean(iframe.dataset.loaded));
            }, 6500);

            box.appendChild(iframe);
        });
    }
}