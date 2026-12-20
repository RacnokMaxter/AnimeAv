export const LIST_STATUSES = [
    { key: "watching", label: "Viendo" },
    { key: "completed", label: "Visto" },
    { key: "planning", label: "Por ver" },
    { key: "dropped", label: "Descartado" },
];

const STORAGE_KEY = "animeav_lists_v2";
const SESSION_USER_KEY = "animeav_user_session_v2";
const ACCOUNTS_KEY = "animeav_local_accounts_v1";

export function readAnimeLists() {
    try {
        const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
        return {
            watching: Array.isArray(raw.watching) ? raw.watching : [],
            completed: Array.isArray(raw.completed) ? raw.completed : [],
            planning: Array.isArray(raw.planning) ? raw.planning : [],
            dropped: Array.isArray(raw.dropped) ? raw.dropped : [],
        };
    } catch (_) {
        return { watching: [], completed: [], planning: [], dropped: [] };
    }
}

export function getAnimeListStatus(url) {
    if (!url) return "";
    const lists = readAnimeLists();
    for (const st of LIST_STATUSES) {
        if (lists[st.key].some((it) => it.url === url)) return st.key;
    }
    return "";
}

export function setAnimeListStatus(item, statusKey) {
    if (!item?.url) return;
    const lists = readAnimeLists();
    for (const st of LIST_STATUSES) {
        lists[st.key] = lists[st.key].filter((it) => it.url !== item.url);
    }
    if (statusKey && lists[statusKey]) {
        lists[statusKey].unshift({
            title: item.title || "Sin título",
            url: item.url,
            poster: item.poster || "",
            status: statusKey,
        });
    }
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(lists));
    } catch (_) {}
}

export function mergeImportedAnimeList(items = []) {
    if (!Array.isArray(items) || !items.length) return 0;
    const lists = readAnimeLists();
    const existingUrls = new Set(
        LIST_STATUSES.flatMap((st) => lists[st.key].map((it) => it.url))
    );
    let added = 0;
    for (const entry of items) {
        if (!entry?.url || existingUrls.has(entry.url)) continue;
        const bucket = LIST_STATUSES.some((s) => s.key === entry.status) ? entry.status : "planning";
        lists[bucket].unshift({
            title: entry.title || "Sin título",
            url: entry.url,
            poster: entry.poster || "",
            status: bucket,
        });
        existingUrls.add(entry.url);
        added += 1;
    }
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(lists));
    } catch (_) {}
    return added;
}

export class UserMenuController {
    constructor({ apiBase, onOpenAnime, onCreateRoom, onCloseRoom, onBackToMenu, onToast, onProfileChange }) {
        this.apiBase = apiBase;
        this.onOpenAnime = onOpenAnime;
        this.onCreateRoom = onCreateRoom;
        this.onCloseRoom = onCloseRoom;
        this.onBackToMenu = onBackToMenu;
        this.onToast = onToast;
        this.onProfileChange = onProfileChange;

        this.activeTab = "watching";
        this.modalMode = "login";
        this.extractPlatform = null;
        this.profile = this._readSession();
        this.dropdown = null;
        this.listsView = null;
        this.accountModal = null;

        this._injectStyles();
        this._mountHeaderTrigger();
        this._mountListsView();
        this._mountAccountModal();
        this._bindOutsideClick();
    }

    _readAccounts() {
        try {
            const arr = JSON.parse(localStorage.getItem(ACCOUNTS_KEY) || "[]");
            return Array.isArray(arr) ? arr : [];
        } catch (_) {
            return [];
        }
    }

    _saveAccounts(arr) {
        try {
            localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(arr));
        } catch (_) {}
    }

    _readSession() {
        try {
            return JSON.parse(localStorage.getItem(SESSION_USER_KEY) || "null") || {
                signedIn: false,
                name: "Invitado",
                email: "",
                avatarUrl: "",
                handle: "Iniciar sesión / Registrarse",
            };
        } catch (_) {
            return { signedIn: false, name: "Invitado", email: "", avatarUrl: "", handle: "Iniciar sesión / Registrarse" };
        }
    }

    _writeSession(data) {
        this.profile = data;
        try {
            localStorage.setItem(SESSION_USER_KEY, JSON.stringify(data));
        } catch (_) {}
        this._syncTriggerUI();
        this.onProfileChange?.(data);
    }

    closeDropdown() {
        this.dropdown?.classList.remove("open");
    }

    _injectStyles() {
        if (document.getElementById("animeav-user-menu-styles")) return;
        const style = document.createElement("style");
        style.id = "animeav-user-menu-styles";
        style.textContent = `
            .av-profile-wrap { position: relative; display: inline-flex; align-items: center; gap: 6px; }
            .av-profile-trigger { display: inline-flex; align-items: center; gap: 8px; padding: 4px 10px 4px 4px; border-radius: 999px; border: 1px solid rgba(148, 163, 184, 0.25); background: rgba(15, 23, 42, 0.9); color: #f8fafc; cursor: pointer; font-size: 13px; font-weight: 600; }
            .av-profile-avatar { width: 34px; height: 34px; border-radius: 999px; object-fit: cover; background: linear-gradient(135deg, #38bdf8, #6366f1); display: grid; place-items: center; color: #fff; font-weight: 800; font-size: 13px; overflow: hidden; flex-shrink: 0; }
            .av-profile-avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
            .av-profile-dropdown { position: absolute; top: calc(100% + 10px); right: 0; width: 268px; padding: 8px; border-radius: 16px; background: #141925; border: 1px solid rgba(148, 163, 184, 0.22); box-shadow: 0 20px 42px rgba(2, 6, 23, 0.72); z-index: 1200; display: none; flex-direction: column; gap: 4px; }
            .av-profile-dropdown.open { display: flex; }
            .av-profile-head { display: flex; align-items: center; gap: 12px; padding: 10px; border-radius: 12px; cursor: pointer; }
            .av-profile-head:hover, .av-profile-item:hover { background: rgba(148, 163, 184, 0.12); }
            .av-profile-head strong { display: block; font-size: 14px; color: #f8fafc; }
            .av-profile-head small { display: block; font-size: 12px; color: #94a3b8; }
            .av-profile-sep { height: 1px; background: rgba(148, 163, 184, 0.14); margin: 4px 6px; }
            .av-profile-item { display: flex; align-items: center; gap: 10px; width: 100%; padding: 11px 12px; border: none; border-radius: 10px; background: transparent; color: #e2e8f0; font-size: 14px; font-weight: 500; text-align: left; cursor: pointer; }
            .av-profile-item.room-create { color: #7dd3fc; background: rgba(56, 189, 248, 0.12); border: 1px solid rgba(56, 189, 248, 0.26); font-weight: 700; margin-top: 2px; }
            .av-lists-view { max-width: 1240px; margin: 22px auto 48px; padding: 0 18px; }
            .av-lists-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
            .av-lists-tabs { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; }
            .av-lists-tab { padding: 9px 16px; border-radius: 999px; border: 1px solid rgba(148, 163, 184, 0.22); background: rgba(15, 23, 42, 0.85); color: #cbd5e1; font-size: 13px; font-weight: 700; cursor: pointer; }
            .av-lists-tab.active { background: linear-gradient(135deg, #0284c7, #4f46e5); color: #fff; border-color: transparent; }
            .av-lists-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 16px; }
            .av-account-backdrop { position: fixed; inset: 0; background: rgba(2, 6, 23, 0.72); display: none; align-items: center; justify-content: center; z-index: 1500; padding: 16px; }
            .av-account-backdrop.open { display: flex; }
            .av-account-card { position: relative; width: 100%; max-width: 460px; padding: 22px; border-radius: 18px; background: #141925; border: 1px solid rgba(148, 163, 184, 0.24); color: #f8fafc; }
            .av-corner-extract { position: absolute; top: 14px; right: 14px; display: none; gap: 6px; }
            .av-corner-extract.visible { display: flex; }
            .av-extract-btn { padding: 6px 10px; border-radius: 9px; border: 1px solid rgba(56, 189, 248, 0.35); background: rgba(14, 165, 233, 0.16); color: #bae6fd; font-size: 11px; font-weight: 700; cursor: pointer; }
            .av-extract-btn.jk { border-color: rgba(168, 85, 247, 0.4); background: rgba(168, 85, 247, 0.18); color: #e9d5ff; }
            .av-account-card input { width: 100%; padding: 10px 12px; border-radius: 10px; border: 1px solid rgba(148, 163, 184, 0.3); background: #0c101a; color: #fff; margin: 6px 0 10px; box-sizing: border-box; }
            .av-extract-box { margin-top: 14px; padding: 12px; border-radius: 12px; background: rgba(15, 23, 42, 0.9); border: 1px solid rgba(148, 163, 184, 0.22); display: none; }
            .av-extract-box.open { display: block; }
            .av-auth-error { color: #fca5a5; font-size: 12px; margin: 4px 0 10px; min-height: 16px; }
        `;
        document.head.appendChild(style);
    }

    _mountHeaderTrigger() {
        const roomBtn = document.getElementById("room-btn");
        const headerTarget = roomBtn?.parentElement || document.querySelector("header");
        if (!headerTarget) return;
        if (roomBtn) roomBtn.style.display = "none";

        const wrap = document.createElement("div");
        wrap.className = "av-profile-wrap";

        const trigger = document.createElement("button");
        trigger.type = "button";
        trigger.className = "av-profile-trigger";
        trigger.id = "av-profile-trigger";
        trigger.innerHTML = `<span class="av-profile-avatar" id="av-trigger-avatar">I</span><span id="av-trigger-name">Invitado</span><span>▾</span>`;

        const menu = document.createElement("div");
        menu.className = "av-profile-dropdown";
        menu.id = "av-profile-dropdown";
        menu.innerHTML = `
            <div class="av-profile-head" id="av-open-account">
                <div class="av-profile-avatar" id="av-menu-avatar">I</div>
                <div>
                    <strong id="av-menu-name">Invitado</strong>
                    <small id="av-menu-sub">Iniciar sesión / Registrarse</small>
                </div>
            </div>
            <div class="av-profile-sep"></div>
            <button type="button" class="av-profile-item" id="av-open-lists">☰ Mis Listas</button>
            <button type="button" class="av-profile-item" id="av-auth-primary-btn">↪ Iniciar sesión</button>
            <button type="button" class="av-profile-item" id="av-auth-register-btn">✦ Registrar</button>
            <button type="button" class="av-profile-item room-create" id="av-create-room-btn">＋ Crear sala para ver juntos</button>
        `;

        wrap.append(trigger, menu);
        headerTarget.appendChild(wrap);
        this.dropdown = menu;

        trigger.addEventListener("click", (e) => {
            e.stopPropagation();
            menu.classList.toggle("open");
        });
        menu.querySelector("#av-open-account")?.addEventListener("click", () => {
            this.closeDropdown();
            this.openAccountModal(this.profile.signedIn ? "login" : "register");
        });
        menu.querySelector("#av-open-lists")?.addEventListener("click", () => {
            this.closeDropdown();
            this.openListsView("watching");
        });
        menu.querySelector("#av-auth-primary-btn")?.addEventListener("click", () => {
            this.closeDropdown();
            if (this.profile.signedIn) {
                this._writeSession({ signedIn: false, name: "Invitado", email: "", avatarUrl: "", handle: "Iniciar sesión / Registrarse" });
                this.onToast?.("Sesión cerrada");
            } else {
                this.openAccountModal("login");
            }
        });
        menu.querySelector("#av-auth-register-btn")?.addEventListener("click", () => {
            this.closeDropdown();
            this.openAccountModal("register");
        });
        menu.querySelector("#av-create-room-btn")?.addEventListener("click", () => {
            this.closeDropdown();
            this.onCreateRoom?.();
        });

        this._syncTriggerUI();
    }

    _syncTriggerUI() {
        const signedIn = Boolean(this.profile?.signedIn);
        const label = signedIn ? (this.profile.name || "Usuario") : "Invitado";
        const initial = label.charAt(0).toUpperCase() || "I";
        const avatarUrl = (this.profile?.avatarUrl || "").trim();

        const setAvatar = (id) => {
            const el = document.getElementById(id);
            if (!el) return;
            if (avatarUrl) {
                el.innerHTML = `<img src="${avatarUrl}" alt="${label}" referrerpolicy="no-referrer" />`;
            } else {
                el.textContent = initial;
            }
        };
        const setText = (id, txt) => {
            const el = document.getElementById(id);
            if (el) el.textContent = txt;
        };

        setAvatar("av-trigger-avatar");
        setAvatar("av-menu-avatar");
        setText("av-trigger-name", label);
        setText("av-menu-name", label);
        setText("av-menu-sub", signedIn ? (this.profile.email || "Mi cuenta") : "Iniciar sesión / Registrarse");

        const primaryBtn = document.getElementById("av-auth-primary-btn");
        const regBtn = document.getElementById("av-auth-register-btn");
        if (primaryBtn) primaryBtn.textContent = signedIn ? "⇥ Cerrar sesión" : "↪ Iniciar sesión";
        if (regBtn) regBtn.style.display = signedIn ? "none" : "flex";

        const corner = this.accountModal?.querySelector("#av-corner-extract");
        if (corner) corner.classList.toggle("visible", signedIn);
    }

    _mountListsView() {
        let el = document.getElementById("av-lists-view");
        if (!el) {
            el = document.createElement("section");
            el.id = "av-lists-view";
            el.className = "av-lists-view hidden";
            const detailEl = document.getElementById("anime-detail-view");
            if (detailEl?.parentElement) detailEl.parentElement.insertBefore(el, detailEl);
            else document.body.appendChild(el);
        }
        this.listsView = el;
    }

    _mountAccountModal() {
        const backdrop = document.createElement("div");
        backdrop.className = "av-account-backdrop";
        backdrop.innerHTML = `
            <div class="av-account-card">
                <div class="av-corner-extract" id="av-corner-extract">
                    <button type="button" class="av-extract-btn" id="av-extract-av1">Extraer AnimeAV1</button>
                    <button type="button" class="av-extract-btn jk" id="av-extract-jk">Extraer JKAnime</button>
                </div>
                <h3 id="av-modal-title" style="margin:0 0 6px;">Registrar</h3>
                <p id="av-modal-sub" style="margin:0 0 10px;color:#94a3b8;font-size:13px;">Crea tu cuenta con nombre, correo y contraseña</p>
                <div id="av-auth-fields">
                    <input type="text" id="av-auth-name" maxlength="40" placeholder="Nombre" />
                    <input type="email" id="av-auth-email" maxlength="80" placeholder="Correo electrónico" />
                    <input type="password" id="av-auth-pass-1" placeholder="Contraseña" />
                    <input type="password" id="av-auth-pass-2" placeholder="Repetir contraseña" />
                </div>
                <div class="av-auth-error" id="av-auth-error"></div>
                <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
                    <button type="button" class="av-lists-tab" id="av-modal-close">Cerrar</button>
                    <button type="button" class="av-lists-tab" id="av-modal-switch">Cambiar a Iniciar sesión</button>
                    <button type="button" class="av-lists-tab active" id="av-modal-submit">Registrar</button>
                </div>
                <div class="av-extract-box" id="av-extract-box">
                    <strong id="av-extract-title" style="display:block;font-size:13px;margin-bottom:6px;">Extraer listas</strong>
                    <input type="text" id="av-platform-user" placeholder="Usuario, correo o URL de perfil en la plataforma" />
                    <input type="password" id="av-platform-pass" placeholder="Contraseña o cookie de sesión (si tu lista es privada)" />
                    <div style="display:flex;gap:8px;justify-content:flex-end;">
                        <button type="button" class="av-lists-tab" id="av-extract-cancel">Cancelar</button>
                        <button type="button" class="av-lists-tab active" id="av-extract-run">Extraer y guardar</button>
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(backdrop);
        this.accountModal = backdrop;

        const closeModal = () => {
            backdrop.classList.remove("open");
            this.extractPlatform = null;
            backdrop.querySelector("#av-extract-box")?.classList.remove("open");
            this.closeDropdown();
            this.onCloseRoom?.();
        };

        backdrop.addEventListener("click", (e) => {
            if (e.target === backdrop) closeModal();
        });
        backdrop.querySelector("#av-modal-close")?.addEventListener("click", closeModal);
        backdrop.querySelector("#av-modal-switch")?.addEventListener("click", () => {
            this._applyModalMode(this.modalMode === "register" ? "login" : "register");
        });
        backdrop.querySelector("#av-modal-submit")?.addEventListener("click", () => this._handleAuthSubmit());

        backdrop.querySelector("#av-extract-av1")?.addEventListener("click", () => this._openExtractForm("animeav1"));
        backdrop.querySelector("#av-extract-jk")?.addEventListener("click", () => this._openExtractForm("jkanime"));
        backdrop.querySelector("#av-extract-cancel")?.addEventListener("click", () => {
            this.extractPlatform = null;
            backdrop.querySelector("#av-extract-box")?.classList.remove("open");
        });
        backdrop.querySelector("#av-extract-run")?.addEventListener("click", () => this._runExtract());
    }

    _applyModalMode(mode) {
        this.modalMode = mode;
        const title = this.accountModal?.querySelector("#av-modal-title");
        const sub = this.accountModal?.querySelector("#av-modal-sub");
        const nameInput = this.accountModal?.querySelector("#av-auth-name");
        const emailInput = this.accountModal?.querySelector("#av-auth-email");
        const pass1 = this.accountModal?.querySelector("#av-auth-pass-1");
        const pass2 = this.accountModal?.querySelector("#av-auth-pass-2");
        const err = this.accountModal?.querySelector("#av-auth-error");
        const switchBtn = this.accountModal?.querySelector("#av-modal-switch");
        const submitBtn = this.accountModal?.querySelector("#av-modal-submit");

        if (err) err.textContent = "";
        if (mode === "register") {
            if (title) title.textContent = "Registrar";
            if (sub) sub.textContent = "Nombre, correo y contraseña dos veces";
            if (nameInput) nameInput.style.display = "block";
            if (emailInput) emailInput.style.display = "block";
            if (pass1) pass1.style.display = "block";
            if (pass2) pass2.style.display = "block";
            if (switchBtn) switchBtn.textContent = "Ya tengo cuenta";
            if (submitBtn) submitBtn.textContent = "Registrar";
        } else {
            if (title) title.textContent = this.profile.signedIn ? "Perfil" : "Iniciar sesión";
            if (sub) sub.textContent = this.profile.signedIn
                ? `${this.profile.name} (${this.profile.email || "sin correo"})`
                : "Ingresa tu correo y contraseña";
            if (nameInput) nameInput.style.display = this.profile.signedIn ? "block" : "none";
            if (emailInput) emailInput.style.display = "block";
            if (pass1) pass1.style.display = this.profile.signedIn ? "none" : "block";
            if (pass2) pass2.style.display = "none";
            if (switchBtn) switchBtn.textContent = "Registrar";
            if (submitBtn) submitBtn.textContent = this.profile.signedIn ? "Guardar nombre" : "Iniciar sesión";
        }
    }

    _handleAuthSubmit() {
        const name = (this.accountModal?.querySelector("#av-auth-name")?.value || "").trim();
        const email = (this.accountModal?.querySelector("#av-auth-email")?.value || "").trim().toLowerCase();
        const pass1 = this.accountModal?.querySelector("#av-auth-pass-1")?.value || "";
        const pass2 = this.accountModal?.querySelector("#av-auth-pass-2")?.value || "";
        const err = this.accountModal?.querySelector("#av-auth-error");

        if (this.modalMode === "register") {
            if (!name || !email || !pass1 || !pass2) {
                if (err) err.textContent = "Completa nombre, correo y ambas contraseñas.";
                return;
            }
            if (pass1 !== pass2) {
                if (err) err.textContent = "Las contraseñas no coinciden.";
                return;
            }
            const accounts = this._readAccounts().filter((a) => a.email !== email);
            accounts.push({ name, email, pass: pass1 });
            this._saveAccounts(accounts);
            this._writeSession({ signedIn: true, name, email, avatarUrl: "", handle: "Mi cuenta" });
            this._applyModalMode("login");
            this.onToast?.("Registro completado");
            return;
        }

        if (this.profile.signedIn) {
            const updatedName = name || this.profile.name || "Usuario";
            const updatedEmail = email || this.profile.email || "";
            this._writeSession({
                signedIn: true,
                name: updatedName,
                email: updatedEmail,
                avatarUrl: this.profile.avatarUrl || "",
                handle: "Mi cuenta",
            });
            this._applyModalMode("login");
            this.onToast?.("Perfil actualizado");
            return;
        }

        const acc = this._readAccounts().find((a) => a.email === email && a.pass === pass1);
        if (!acc) {
            if (err) err.textContent = "Correo o contraseña incorrectos.";
            return;
        }
        this._writeSession({ signedIn: true, name: acc.name, email: acc.email, avatarUrl: acc.avatarUrl || "", handle: "Mi cuenta" });
        this._applyModalMode("login");
        this.onToast?.(`Bienvenido, ${acc.name}`);
    }

    _openExtractForm(platform) {
        if (!this.profile.signedIn) {
            this.onToast?.("Primero inicia sesión o regístrate");
            return;
        }
        this.extractPlatform = platform;
        const box = this.accountModal?.querySelector("#av-extract-box");
        const title = this.accountModal?.querySelector("#av-extract-title");
        if (title) {
            title.textContent = platform === "animeav1"
                ? "Datos de tu cuenta en AnimeAV1"
                : "Datos de tu cuenta en JKAnime";
        }
        box?.classList.add("open");
    }

    async _runExtract() {
        if (!this.extractPlatform) return;
        const identifier = (this.accountModal?.querySelector("#av-platform-user")?.value || "").trim();
        const credential = (this.accountModal?.querySelector("#av-platform-pass")?.value || "").trim();
        if (!identifier) {
            this.onToast?.("Escribe tu usuario, correo o URL de perfil");
            return;
        }
        this.onToast?.(`Extrayendo categorías de ${this.extractPlatform}...`);
        try {
            const res = await fetch(`${this.apiBase}/api/import-lists`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    platform: this.extractPlatform,
                    identifier,
                    session_cookie: credential.includes("=") ? credential : null,
                    password: credential.includes("=") ? null : credential,
                }),
            });
            const data = await res.json();
            if (!res.ok || !Array.isArray(data.items) || !data.items.length) {
                this.onToast?.(data.detail || "No se pudieron extraer animes");
                return;
            }
            const added = mergeImportedAnimeList(data.items);
            this.onToast?.(`${added} animes importados en sus categorías`);
            if (this.listsView && !this.listsView.classList.contains("hidden")) {
                this._renderListsView();
            }
        } catch (_) {
            this.onToast?.("Error al conectar para extraer listas");
        }
    }

    openAccountModal(mode = null) {
        const defaultMode = mode || (this.profile.signedIn ? "login" : "register");
        const nameInput = this.accountModal?.querySelector("#av-auth-name");
        const emailInput = this.accountModal?.querySelector("#av-auth-email");
        const pass1 = this.accountModal?.querySelector("#av-auth-pass-1");
        const pass2 = this.accountModal?.querySelector("#av-auth-pass-2");
        if (nameInput) nameInput.value = this.profile.signedIn ? (this.profile.name || "") : "";
        if (emailInput) emailInput.value = this.profile.signedIn ? (this.profile.email || "") : "";
        if (pass1) pass1.value = "";
        if (pass2) pass2.value = "";
        this._syncTriggerUI();
        this._applyModalMode(defaultMode);
        this.accountModal?.classList.add("open");
    }

    hideListsView() {
        this.listsView?.classList.add("hidden");
    }

    openListsView(tab = this.activeTab) {
        this.activeTab = tab;
        document.querySelector(".main-content")?.classList.add("hidden");
        document.getElementById("watch-view")?.classList.add("hidden");
        document.getElementById("watch-side")?.classList.add("hidden");
        document.getElementById("anime-detail-view")?.classList.add("hidden");
        this.listsView?.classList.remove("hidden");
        this._renderListsView();
    }

    _renderListsView() {
        if (!this.listsView) return;
        const lists = readAnimeLists();
        this.listsView.innerHTML = `
            <div class="av-lists-top">
                <h2 style="margin:0;color:#f8fafc;">Mis Listas</h2>
                <button type="button" class="av-lists-tab" id="av-lists-back">← Volver al menú</button>
            </div>
            <div class="av-lists-tabs">
                ${LIST_STATUSES.map(
                    (st) => `<button type="button" class="av-lists-tab ${this.activeTab === st.key ? "active" : ""}" data-tab="${st.key}">${st.label} (${lists[st.key].length})</button>`
                ).join("")}
            </div>
            <div class="av-lists-grid" id="av-lists-grid"></div>
        `;
        this.listsView.querySelector("#av-lists-back")?.addEventListener("click", () => {
            this.hideListsView();
            this.onBackToMenu?.();
        });
        this.listsView.querySelectorAll(".av-lists-tab[data-tab]").forEach((btn) => {
            btn.addEventListener("click", () => {
                this.activeTab = btn.dataset.tab || "watching";
                this._renderListsView();
            });
        });

        const grid = this.listsView.querySelector("#av-lists-grid");
        const items = lists[this.activeTab] || [];
        if (!items.length) {
            grid.innerHTML = `<p style="color:#94a3b8;">No hay animes en esta categoría todavía.</p>`;
            return;
        }
        items.forEach((it) => {
            const card = document.createElement("div");
            card.className = "card";
            const src = it.poster?.startsWith("/") ? `${this.apiBase}${it.poster}` : it.poster || "";
            card.innerHTML = `
                <img class="card-poster" src="${src}" alt="${it.title || ""}" loading="lazy" referrerpolicy="no-referrer" />
                <div class="card-title">${it.title || ""}</div>
            `;
            card.addEventListener("click", () => {
                this.hideListsView();
                this.onOpenAnime?.(it);
            });
            grid.appendChild(card);
        });
    }

    _bindOutsideClick() {
        document.addEventListener("click", (e) => {
            if (!this.dropdown?.classList.contains("open")) return;
            const wrap = this.dropdown.closest(".av-profile-wrap");
            if (wrap && !wrap.contains(e.target)) this.closeDropdown();
        });
    }
}