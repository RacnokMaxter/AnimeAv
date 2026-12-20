export function initAnimatedSearch(inputEl, onSearchClear) {
    const input = inputEl || document.querySelector("#search-input, #searchInput");
    if (!input || input.dataset.avSearchReady === "1") return null;
    input.dataset.avSearchReady = "1";

    const wrapper = input.closest(".search-wrapper");
    const box = input.closest(".search-box") || input.parentElement;
    if (!box) return null;

    box.querySelectorAll(".search-icon").forEach((el) => {
        el.style.display = "none";
    });

    const pill = document.createElement("div");
    pill.className = "av-search-pill";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "av-search-toggle";
    toggleBtn.setAttribute("aria-label", "Abrir buscador");
    toggleBtn.innerHTML = `
        <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="7"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
        </svg>
    `;

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "av-search-clear";
    clearBtn.setAttribute("aria-label", "Cerrar búsqueda");
    clearBtn.textContent = "✕";

    box.innerHTML = "";
    box.appendChild(pill);
    pill.append(toggleBtn, input, clearBtn);

    const setExpanded = (openState) => {
        pill.classList.toggle("is-open", openState);
        wrapper?.classList.toggle("av-search-open", openState);
    };

    const open = () => {
        setExpanded(true);
        requestAnimationFrame(() => {
            setTimeout(() => input.focus({ preventScroll: true }), 140);
        });
    };

    const close = () => {
        setExpanded(false);
    };

    toggleBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (pill.classList.contains("is-open") && !input.value.trim()) {
            close();
        } else {
            open();
        }
    });

    clearBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const hadText = Boolean(input.value.trim());
        input.value = "";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        close();
        if (hadText && typeof onSearchClear === "function") onSearchClear();
    });

    input.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
            input.value = "";
            input.dispatchEvent(new Event("input", { bubbles: true }));
            close();
        }
    });

    document.addEventListener("pointerdown", (e) => {
        if (!pill.contains(e.target) && !input.value.trim()) {
            close();
        }
    }, { passive: true });

    if (input.value.trim()) {
        setExpanded(true);
    }

    return { open, close, pill };
}