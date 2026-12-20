const CHANNEL_NAME = "animeav_room_sync_v1";
const MEMBERS_STORAGE_KEY = "av_room_members_v1";

function textOf(el) {
    return (el?.textContent || "").trim().toLowerCase();
}

function getRoomPanels() {
    const set = new Set();
    document.querySelectorAll("#room-panel, .room-panel, [data-room-panel]").forEach((el) => set.add(el));
    document.querySelectorAll('[class*="menu"], [class*="dropdown"], [class*="popover"], [class*="account"]').forEach((el) => {
        const t = textOf(el);
        if (t.includes("crear sala") || t.includes("unirse a sala") || t.includes("en la sala") || el.querySelector(".room-code, .room-leave, .room-join-row")) {
            set.add(el);
        }
    });
    return Array.from(set);
}

function getCurrentUsername() {
    const stored =
        window.__AV_USER__?.username ||
        window.currentUser?.username ||
        localStorage.getItem("animeav_user") ||
        "";
    if (stored) return String(stored).trim();

    const heading = document.querySelector(".account-name, .profile-name, [data-username]");
    const txt = (heading?.textContent || "").trim();
    return txt && txt.toLowerCase() !== "invitado" ? txt : "Invitado";
}

function readMembers(roomCode) {
    try {
        const raw = JSON.parse(sessionStorage.getItem(MEMBERS_STORAGE_KEY) || "{}");
        if (roomCode && Array.isArray(raw[roomCode])) return raw[roomCode];
        if (Array.isArray(raw._default)) return raw._default;
    } catch (_) {}
    return [];
}

function writeMembers(roomCode, members) {
    try {
        const raw = JSON.parse(sessionStorage.getItem(MEMBERS_STORAGE_KEY) || "{}");
        const key = roomCode || "_default";
        raw[key] = members;
        sessionStorage.setItem(MEMBERS_STORAGE_KEY, JSON.stringify(raw));
    } catch (_) {}
}

function suppressEmergentPopups() {
    document.querySelectorAll(".room-toast, .av-leave-modal, .av-room-popup, [data-room-popup]").forEach((el) => {
        el.remove();
    });
}

function cleanupAccountSubtitle(root) {
    root.querySelectorAll("div, span, p, small").forEach((el) => {
        if (el.children.length > 0) return;
        const t = textOf(el);
        if (t === "iniciar sesión / registrarse" || t === "iniciar sesion / registrarse") {
            el.remove();
        }
    });
}

function triggerLeaveRoom(panel) {
    const nativeLeave = Array.from(panel.querySelectorAll("button, a")).find((b) => {
        if (b.dataset.avManaged === "1") return false;
        const t = textOf(b);
        return t === "salir" || t.includes("abandonar sala");
    });

    if (nativeLeave) {
        nativeLeave.click();
    } else if (typeof window.leaveRoom === "function") {
        window.leaveRoom();
    } else if (typeof window.roomController?.leave === "function") {
        window.roomController.leave();
    }

    window.dispatchEvent(new CustomEvent("av:leave-room"));
    panel.dataset.inRoom = "0";
    delete panel.dataset.roomCode;
    const codeEl = panel.querySelector(".room-code, [data-room-code], #roomCode");
    if (codeEl) codeEl.textContent = "";
}

function triggerJoinRoom(code, panel, onToast) {
    const cleanCode = String(code || "").trim().toUpperCase();
    if (!cleanCode) {
        onToast?.("Escribe el código de la sala");
        return;
    }

    const username = getCurrentUsername();
    panel.dataset.inRoom = "1";
    panel.dataset.roomCode = cleanCode;

    const codeEl = panel.querySelector(".room-code, [data-room-code], #roomCode");
    if (codeEl) codeEl.textContent = cleanCode;

    const current = readMembers(cleanCode);
    if (!current.includes(`${username} (Anfitrión)`) && !current.includes(username)) {
        current.push(username);
        writeMembers(cleanCode, current);
    }

    if (typeof window.joinRoomByCode === "function") {
        window.joinRoomByCode(cleanCode);
    } else if (typeof window.roomController?.join === "function") {
        window.roomController.join(cleanCode);
    }

    const payload = { code: cleanCode, username };
    window.dispatchEvent(new CustomEvent("av:join-room", { detail: payload }));
    window.dispatchEvent(new CustomEvent("av:room-joined", { detail: payload }));

    try {
        const bc = new BroadcastChannel(CHANNEL_NAME);
        bc.postMessage({ type: "join", ...payload });
        bc.close();
    } catch (_) {}
}

function ensureMembersBox(panel) {
    let box = panel.querySelector(".av-room-members");
    if (!box) {
        box = document.createElement("div");
        box.className = "av-room-members";
        box.dataset.avManaged = "1";
        box.innerHTML = `<div class="av-room-members-title">En la sala</div><ul class="av-room-members-list"></ul>`;
        const codeBox = panel.querySelector(".room-code-box") || panel.firstElementChild;
        if (codeBox) codeBox.insertAdjacentElement("afterend", box);
        else panel.appendChild(box);
    }
    return box;
}

function renderMembers(panel, members) {
    const box = ensureMembersBox(panel);
    const list = box.querySelector(".av-room-members-list");
    if (!list) return;

    const hostLabel = `${getCurrentUsername()} (Anfitrión)`;
    const normalized = Array.from(
        new Set(
            [
                hostLabel,
                ...(Array.isArray(members) ? members : []).map((m) =>
                    typeof m === "string" ? m.trim() : String(m?.username || m?.name || "").trim()
                ),
            ].filter(Boolean)
        )
    );

    list.innerHTML = "";
    normalized.forEach((name) => {
        const li = document.createElement("li");
        li.textContent = name;
        list.appendChild(li);
    });
}

function syncPanel(panel, onToast) {
    if (!panel) return;

    const codeEl = panel.querySelector(".room-code, [data-room-code], #roomCode");
    const activeCode = (codeEl?.textContent || panel.dataset.roomCode || "").trim().toUpperCase();
    const hasNativeLeave = Array.from(panel.querySelectorAll("button, a")).some((b) => {
        if (b.dataset.avManaged === "1") return false;
        const t = textOf(b);
        return t === "salir" || t.includes("abandonar sala");
    });
    const isHostInRoom = Boolean(activeCode.length >= 4 && (hasNativeLeave || panel.dataset.inRoom === "1"));

    // Ocultar botones Salir nativos duplicados para dejar solo el de ancho completo abajo
    panel.querySelectorAll("button, a").forEach((btn) => {
        if (btn.dataset.avManaged === "1") return;
        const t = textOf(btn);
        if (t === "salir" || t.includes("abandonar sala")) {
            btn.style.display = "none";
        }
    });

    panel.querySelectorAll(".av-room-join-slot, .av-room-leave-slot").forEach((el) => el.remove());

    const createBtn = Array.from(panel.querySelectorAll("button, a")).find((b) => textOf(b).includes("crear sala"));
    const codeBox = panel.querySelector(".room-code-box");
    const membersBox = ensureMembersBox(panel);
    const anchor = membersBox || codeBox || createBtn || panel.lastElementChild;

    if (isHostInRoom) {
        // Reemplaza la zona inferior por un único botón Salir a ancho completo
        panel.querySelectorAll(".room-join-row").forEach((r) => { r.style.display = "none"; });

        const leaveFullBtn = document.createElement("button");
        leaveFullBtn.type = "button";
        leaveFullBtn.className = "room-leave av-room-leave-slot av-room-leave-full";
        leaveFullBtn.dataset.avManaged = "1";
        leaveFullBtn.textContent = "Salir";
        leaveFullBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            triggerLeaveRoom(panel);
        });

        if (anchor) anchor.insertAdjacentElement("afterend", leaveFullBtn);
        else panel.appendChild(leaveFullBtn);
    } else {
        const joinSlot = document.createElement("div");
        joinSlot.className = "room-join-row av-room-join-slot";
        joinSlot.dataset.avManaged = "1";

        const input = document.createElement("input");
        input.type = "text";
        input.maxLength = 8;
        input.placeholder = "Código de sala";
        input.className = "room-input";

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn-outline av-join-room-btn";
        btn.dataset.avManaged = "1";
        btn.textContent = "Unirse a sala";
        btn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            triggerJoinRoom(input.value, panel, onToast);
        });

        joinSlot.append(input, btn);
        if (createBtn) createBtn.insertAdjacentElement("afterend", joinSlot);
        else panel.appendChild(joinSlot);
    }

    renderMembers(panel, readMembers(activeCode));
}

export function initAccountAndRoomUI({ onToast } = {}) {
    if (document.body.dataset.avAccountRoomReady === "1") return;
    document.body.dataset.avAccountRoomReady = "1";

    let rafId = 0;
    const run = () => {
        rafId = 0;
        suppressEmergentPopups();
        cleanupAccountSubtitle(document.body);
        getRoomPanels().forEach((panel) => syncPanel(panel, onToast));
    };

    const schedule = () => {
        if (!rafId) rafId = requestAnimationFrame(run);
    };

    const handleJoinedUser = (code, username) => {
        const cleanUser = String(username || "").trim();
        if (!cleanUser) return;
        const cleanCode = String(code || "").trim().toUpperCase();
        const current = readMembers(cleanCode);
        if (!current.includes(cleanUser)) {
            current.push(cleanUser);
            writeMembers(cleanCode, current);
        }
        getRoomPanels().forEach((panel) => {
            const panelCode = (panel.querySelector(".room-code, [data-room-code], #roomCode")?.textContent || panel.dataset.roomCode || "")
                .trim()
                .toUpperCase();
            if (!cleanCode || !panelCode || cleanCode === panelCode) {
                renderMembers(panel, current);
            }
        });
    };

    window.addEventListener("av:room-joined", (ev) => {
        handleJoinedUser(ev?.detail?.code, ev?.detail?.username || ev?.detail?.user);
    });

    window.addEventListener("av:room-members", (ev) => {
        const cleanCode = String(ev?.detail?.code || "").trim().toUpperCase();
        const list = Array.isArray(ev?.detail?.members) ? ev.detail.members : [];
        writeMembers(cleanCode, list);
        getRoomPanels().forEach((panel) => renderMembers(panel, list));
    });

    try {
        const bc = new BroadcastChannel(CHANNEL_NAME);
        bc.onmessage = (ev) => {
            if (ev?.data?.type === "join") {
                handleJoinedUser(ev.data.code, ev.data.username);
            }
        };
    } catch (_) {}

    run();
    const observer = new MutationObserver((mutations) => {
        const onlyOurs = mutations.every((m) =>
            Array.from(m.addedNodes).every((n) => n.nodeType === 1 && n.dataset?.avManaged === "1")
        );
        if (!onlyOurs) schedule();
    });
    observer.observe(document.body, { childList: true, subtree: true });
}