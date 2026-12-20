import { LIST_STATUSES, getAnimeListStatus, setAnimeListStatus } from "/user_menu.js";

function normalizeEpisodesPayload(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload.episodes)) return payload.episodes;
    if (payload && Array.isArray(payload.items)) return payload.items;
    return [];
}

export class AnimeDetailView {
    constructor({ apiBase, readCache, writeCache, onPlayEpisode, onBackToMenu, onToast }) {
        this.apiBase = apiBase;
        this.readCache = readCache;
        this.writeCache = writeCache;
        this.onPlayEpisode = onPlayEpisode;
        this.onBackToMenu = onBackToMenu;
        this.onToast = onToast;

        this.container = null;
        this.currentItem = null;
        this.episodes = [];
        this.sortDesc = false;
        this.filterText = "";
        this.searchOpen = false;
        this.renderChunk = 120;
        this.renderedCount = 0;

        this._injectStyles();
        this._ensureContainer();
    }

    _injectStyles() {
        if (document.getElementById("animeav-detail-styles")) return;
        const style = document.createElement("style");
        style.id = "animeav-detail-styles";
        style.textContent = `
            .av-detail-wrap { max-width: 1240px; margin: 18px auto 48px; padding: 0 18px; }
            .av-detail-topbar { display: flex; align-items: center; margin-bottom: 14px; }
            .av-detail-back { padding: 8px 14px; border-radius: 10px; border: 1px solid rgba(148,163,184,0.24); background: rgba(15,23,42,0.85); color: #e2e8f0; font-size: 13px; font-weight: 600; cursor: pointer; }
            .av-detail-hero { display: grid; grid-template-columns: 230px 1fr; gap: 24px; padding: 22px; border-radius: 18px; background: linear-gradient(135deg, rgba(19,25,38,0.96), rgba(12,16,26,0.96)); border: 1px solid rgba(148,163,184,0.16); }
            .av-detail-poster-box { border-radius: 12px; overflow: hidden; aspect-ratio: 2 / 3; background: #111622; }
            .av-detail-poster-box img { width: 100%; height: 100%; object-fit: cover; display: block; }
            .av-detail-title { margin: 0; font-size: clamp(24px, 3vw, 34px); font-weight: 800; color: #f8fafc; }
            .av-detail-synopsis { margin: 12px 0 18px; font-size: 14px; line-height: 1.62; color: #cbd5e1; }
            .av-detail-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
            .av-detail-btn, .av-status-select { padding: 9px 14px; border-radius: 10px; border: 1px solid rgba(148,163,184,0.25); background: rgba(30,41,59,0.9); color: #f8fafc; font-size: 13px; font-weight: 600; cursor: pointer; }
            .av-detail-btn.primary { background: #f8fafc; color: #090d16; border-color: #f8fafc; }
            .av-ep-section { margin-top: 28px; }
            .av-ep-header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }
            .av-ep-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 14px; }
            .av-ep-card { position: relative; border-radius: 12px; overflow: hidden; aspect-ratio: 16 / 9; background: #121826; border: 1px solid rgba(148,163,184,0.16); cursor: pointer; }
            .av-ep-card img { width: 100%; height: 100%; object-fit: cover; display: block; }
            .av-ep-badge { position: absolute; left: 10px; bottom: 10px; padding: 4px 10px; border-radius: 7px; background: rgba(9,13,22,0.88); color: #f8fafc; font-size: 12px; font-weight: 700; }
            .av-ep-more-wrap { display: flex; justify-content: center; margin-top: 18px; }
            @media (max-width: 780px) { .av-detail-hero { grid-template-columns: 1fr; } .av-detail-poster-box { max-width: 210px; } }
        `;
        document.head.appendChild(style);
    }

    _ensureContainer() {
        let el = document.getElementById("anime-detail-view");
        if (!el) {
            el = document.createElement("section");
            el.id = "anime-detail-view";
            el.className = "av-detail-wrap hidden";
            const watchView = document.getElementById("watch-view");
            if (watchView?.parentElement) watchView.parentElement.insertBefore(el, watchView);
            else document.body.appendChild(el);
        }
        this.container = el;
    }

    show() { this.container?.classList.remove("hidden"); }
    hide() { this.container?.classList.add("hidden"); }

    async _fetchAllEpisodes(itemUrl) {
        const all = [];
        const seen = new Set();
        let page = 1;
        const maxPages = 200;

        while (page <= maxPages) {
            const endpoint = page === 1
                ? `${this.apiBase}/api/anime/episodes?provider=animeav1&url=${encodeURIComponent(itemUrl)}&all=1`
                : `${this.apiBase}/api/anime/episodes?provider=animeav1&url=${encodeURIComponent(itemUrl)}&page=${page}`;
            const res = await fetch(endpoint);
            if (!res.ok) break;
            const raw = await res.json();
            const batch = normalizeEpisodesPayload(raw);
            if (!batch.length) break;

            let addedInPage = 0;
            for (const ep of batch) {
                const key = String(ep?.url || `${ep?.number ?? ""}-${ep?.title ?? ""}`);
                if (seen.has(key)) continue;
                seen.add(key);
                all.push(ep);
                addedInPage += 1;
            }

            const hasMore = Boolean(
                raw && !Array.isArray(raw) && (raw.has_more || raw.next_page || (raw.total_pages && page < raw.total_pages))
            );
            if (!hasMore || addedInPage === 0) break;
            page += 1;
        }
        return all;
    }

    async open(item) {
        this.currentItem = item;
        this.filterText = "";
        this.searchOpen = false;
        this.renderedCount = 0;
        this.show();
        this._renderShell(item, []);

        const cacheKey = `episodes_all:${item.url}`;
        let eps = this.readCache(cacheKey) || [];
        if (!eps.length) {
            try {
                eps = await this._fetchAllEpisodes(item.url);
                if (eps.length) {
                    this.writeCache(cacheKey, eps);
                }
            } catch (_) {}
        }
        this.episodes = Array.isArray(eps) ? eps : [];
        this._renderEpisodes(true);
    }

    _renderShell(item, eps) {
        const poster = item.poster?.startsWith("/") ? `${this.apiBase}${item.poster}` : item.poster || "";
        const currentStatus = getAnimeListStatus(item.url);

        this.container.innerHTML = `
            <div class="av-detail-topbar">
                <button type="button" class="av-detail-back" id="av-detail-back">← Volver al catálogo</button>
            </div>
            <div class="av-detail-hero">
                <div class="av-detail-poster-box">
                    <img src="${poster}" alt="${this._esc(item.title || "")}" loading="lazy" referrerpolicy="no-referrer" />
                </div>
                <div>
                    <h1 class="av-detail-title">${this._esc(item.title || "Sin título")}</h1>
                    <p class="av-detail-synopsis">Selecciona un episodio para reproducir o guarda este anime en una categoría de tu lista.</p>
                    <div class="av-detail-actions">
                        <button type="button" class="av-detail-btn primary" id="av-play-first">▶ Ver episodio 1</button>
                        <select class="av-status-select" id="av-list-status" aria-label="Categoría en Mis Listas">
                            <option value="">+ Agregar a lista</option>
                            ${LIST_STATUSES.map((st) => `<option value="${st.key}" ${currentStatus === st.key ? "selected" : ""}>${st.label}</option>`).join("")}
                        </select>
                    </div>
                </div>
            </div>
            <div class="av-ep-section">
                <div class="av-ep-header">
                    <h2 style="margin:0;color:#f8fafc;" id="av-ep-heading">Episodios</h2>
                    <div style="display:flex;gap:8px;">
                        <button type="button" class="av-detail-btn" id="av-ep-search-toggle">🔍</button>
                        <button type="button" class="av-detail-btn" id="av-ep-sort-toggle">⇅</button>
                    </div>
                </div>
                <div class="av-ep-grid" id="av-ep-grid"></div>
                <div class="av-ep-more-wrap hidden" id="av-ep-more-wrap">
                    <button type="button" class="av-detail-btn" id="av-ep-more-btn">Mostrar más episodios</button>
                </div>
            </div>
        `;

        this.container.querySelector("#av-detail-back")?.addEventListener("click", () => this.onBackToMenu?.());
        this.container.querySelector("#av-play-first")?.addEventListener("click", () => {
            const first = this.episodes[0];
            this.onPlayEpisode?.(item, first?.url || item.url, first?.title || "Episodio 1", this.episodes);
        });
        this.container.querySelector("#av-list-status")?.addEventListener("change", (e) => {
            const val = e.target.value;
            setAnimeListStatus(item, val);
            const found = LIST_STATUSES.find((s) => s.key === val);
            this.onToast?.(found ? `Guardado en ${found.label}` : "Quitado de Mis Listas");
        });
        this.container.querySelector("#av-ep-search-toggle")?.addEventListener("click", () => {
            this.searchOpen = !this.searchOpen;
            const header = this.container.querySelector(".av-ep-header");
            let input = header?.querySelector(".av-ep-search");
            if (this.searchOpen && !input && header) {
                input = document.createElement("input");
                input.type = "search";
                input.className = "av-ep-search av-detail-btn";
                input.placeholder = "Episodio...";
                input.addEventListener("input", () => {
                    this.filterText = input.value.trim().toLowerCase();
                    this._renderEpisodes(true);
                });
                header.appendChild(input);
                input.focus();
            } else if (!this.searchOpen && input) {
                input.remove();
                this.filterText = "";
                this._renderEpisodes(true);
            }
        });
        this.container.querySelector("#av-ep-sort-toggle")?.addEventListener("click", () => {
            this.sortDesc = !this.sortDesc;
            this._renderEpisodes(true);
        });
        this.container.querySelector("#av-ep-more-btn")?.addEventListener("click", () => {
            this._renderEpisodes(false);
        });

        this.episodes = eps;
        this._renderEpisodes(true);
    }

    _renderEpisodes(reset = true) {
        const grid = this.container?.querySelector("#av-ep-grid");
        const heading = this.container?.querySelector("#av-ep-heading");
        const moreWrap = this.container?.querySelector("#av-ep-more-wrap");
        if (!grid) return;

        let list = this.episodes.slice();
        if (this.sortDesc) list.reverse();
        if (this.filterText) {
            list = list.filter((ep) => `${ep.number || ""} ${ep.title || ""}`.toLowerCase().includes(this.filterText));
        }

        if (heading) {
            heading.textContent = list.length ? `Episodios (${list.length})` : "Episodios";
        }

        const poster = this.currentItem?.poster?.startsWith("/") ? `${this.apiBase}${this.currentItem.poster}` : this.currentItem?.poster || "";
        if (reset) {
            grid.innerHTML = "";
            this.renderedCount = 0;
        }

        if (!list.length) {
            const card = document.createElement("div");
            card.className = "av-ep-card";
            card.innerHTML = `${poster ? `<img src="${poster}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : ""}<span class="av-ep-badge">Episodio 1</span>`;
            card.addEventListener("click", () => this.onPlayEpisode?.(this.currentItem, this.currentItem.url, "Episodio 1", this.episodes));
            grid.appendChild(card);
            moreWrap?.classList.add("hidden");
            return;
        }

        const nextEnd = Math.min(list.length, this.renderedCount + this.renderChunk);
        for (let i = this.renderedCount; i < nextEnd; i += 1) {
            const ep = list[i];
            const label = ep.title || `Episodio ${ep.number ?? i + 1}`;
            const card = document.createElement("div");
            card.className = "av-ep-card";
            card.innerHTML = `${poster ? `<img src="${poster}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : ""}<span class="av-ep-badge">${this._esc(label)}</span>`;
            card.addEventListener("click", () => this.onPlayEpisode?.(this.currentItem, ep.url, label, this.episodes));
            grid.appendChild(card);
        }
        this.renderedCount = nextEnd;

        if (moreWrap) {
            moreWrap.classList.toggle("hidden", this.renderedCount >= list.length);
        }
    }

    _esc(str) {
        return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }
}