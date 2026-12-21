export class PlayerEngine {
    constructor({ apiBase, videoEl, placeholderEl, onSyncMedia, onStatus, onPick }) {
        this.apiBase = apiBase;
        this.video = videoEl;
        this.placeholder = placeholderEl;
        this.onSyncMedia = onSyncMedia;
        this.onStatus = onStatus;
        this.onPick = onPick;
        this.hls = null;
        this.session = 0;
        this._pseudoFs = false;
        this._injectFullscreenStyles();
        this._bindFullscreenFallback();
    }

    _injectFullscreenStyles() {
        if (document.getElementById("av-pseudo-fs-style")) return;
        const style = document.createElement("style");
        style.id = "av-pseudo-fs-style";
        style.textContent = `
            .av-pseudo-fullscreen {
                position: fixed !important;
                inset: 0 !important;
                width: 100vw !important;
                height: 100vh !important;
                max-width: none !important;
                max-height: none !important;
                z-index: 99999 !important;
                background: #000 !important;
                border-radius: 0 !important;
            }
            .av-pseudo-fullscreen iframe.player-iframe,
            .av-pseudo-fullscreen video {
                width: 100% !important;
                height: 100% !important;
            }
        `;
        document.head.appendChild(style);
    }

    _bindFullscreenFallback() {
        const box = this.video?.parentElement;
        if (!box || box.dataset.avFsBound === "1") return;
        box.dataset.avFsBound = "1";

        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && this._pseudoFs) {
                this.exitPseudoFullscreen();
            }
        });
    }

    enterPseudoFullscreen() {
        const box = this.video?.parentElement;
        if (!box) return false;
        box.classList.add("av-pseudo-fullscreen");
        this._pseudoFs = true;
        return true;
    }

    exitPseudoFullscreen() {
        const box = this.video?.parentElement;
        if (!box) return false;
        box.classList.remove("av-pseudo-fullscreen");
        this._pseudoFs = false;
        return true;
    }

    invalidate() {
        this.session++;
        this.exitPseudoFullscreen();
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

    async requestFullscreen() {
        const box = this.video?.parentElement;
        const iframe = box?.querySelector("iframe.player-iframe");
        if (!box) return false;

        if (document.fullscreenElement || this._pseudoFs) {
            try {
                if (document.fullscreenElement) await document.exitFullscreen();
            } catch (_) {}
            this.exitPseudoFullscreen();
            return true;
        }

        const targets = [box, iframe].filter(Boolean);
        for (const target of targets) {
            const fn =
                target.requestFullscreen ||
                target.webkitRequestFullscreen ||
                target.mozRequestFullScreen ||
                target.msRequestFullscreen;
            if (!fn) continue;
            try {
                await fn.call(target);
                return true;
            } catch (_) {}
        }

        return this.enterPseudoFullscreen();
    }

    async playCandidates(candidates, url, title) {
        const sid = ++this.session;
        this.clear();

        let fallbackIframe = null;
        const list = Array.isArray(candidates) ? candidates : [];

        for (let i = 0; i < list.length; i++) {
            const cand = list[i];
            if (sid !== this.session) return false;
            this.onStatus?.(`Probando ${cand.server || "servidor"} (${i + 1}/${list.length})…`, false);
            if (cand.mode === "stream" && cand.proxy_url) {
                const ok = await this._tryStream(cand.proxy_url, cand.kind, sid);
                if (ok) {
                    this.onPick?.(cand);
                    this.onStatus?.(`Reproduciendo con ${cand.server || "servidor"}`, false);
                    this.onSyncMedia?.(url, title);
                    return true;
                }
            } else if (cand.mode === "embed" && cand.url) {
                // UPNshare abre ventanas emergentes: se prueba primero en sandbox (sin allow-popups ni navegación
                // del top). Si el servidor se niega a cargar así, se reintenta sin sandbox para no perder la conexión.
                const popupy = window.__adblockNative !== true && /upn|uns\./i.test(`${cand.server || ""} ${cand.url || ""}`);
                let result = await this._tryEmbed(cand.url, sid, popupy);
                if (!result.ok && popupy && sid === this.session) {
                    this.onStatus?.(`${cand.server || "UPNshare"}: reintentando sin bloqueo de ventanas…`, false);
                    result = await this._tryEmbed(cand.url, sid, false);
                }
                if (result.ok) {
                    this.onPick?.(cand);
                    this.onStatus?.(`Reproduciendo con ${cand.server || "servidor"}`, false);
                    this.onSyncMedia?.(url, title);
                    return true;
                }
                if (result.iframe && !fallbackIframe) {
                    fallbackIframe = { iframe: result.iframe, cand };
                }
            }
        }

        if (fallbackIframe && sid === this.session) {
            this._mountExistingIframe(fallbackIframe.iframe);
            this.onPick?.(fallbackIframe.cand);
            this.onSyncMedia?.(url, title);
            return true;
        }

        if (sid === this.session) {
            this.onStatus?.("Ningún servidor respondió", true);
            if (this.placeholder) {
                this.placeholder.classList.remove("hidden");
                this.placeholder.innerHTML = "<span>▶</span><small>No disponible en este momento</small>";
            }
        }
        return false;
    }

    async playEpisode(url, title) {
        const sid = ++this.session;
        this.clear();

        try {
            const res = await fetch(`${this.apiBase}/api/resolve-best`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ url, provider: /jkanime/i.test(url) ? "jkanime" : "animeav1" }),
            });
            const data = await res.json();
            if (sid !== this.session) return false;
            this.session--;
            return await this.playCandidates(data.candidates, url, title);
        } catch (_) {
            if (sid === this.session && this.placeholder) {
                this.placeholder.classList.remove("hidden");
                this.placeholder.innerHTML = "<span>▶</span><small>No disponible en este momento</small>";
            }
            return false;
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

    _tryEmbed(url, sid, sandbox = false) {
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
            iframe.setAttribute("allowfullscreen", "");
            iframe.setAttribute("webkitallowfullscreen", "");
            iframe.setAttribute("mozallowfullscreen", "");
            iframe.setAttribute("referrerpolicy", "no-referrer-when-downgrade");
            if (sandbox) {
                // Sin allow-popups / allow-top-navigation: bloquea ventanas emergentes y redirecciones de la página.
                iframe.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-presentation");
            }
            iframe.setAttribute("allow", "autoplay *; fullscreen *; encrypted-media *; picture-in-picture *; web-share *");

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