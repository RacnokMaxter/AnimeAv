// Carga app.js y, si algún módulo falla (404, error de sintaxis, MIME incorrecto),
// muestra cuál es en pantalla en vez de dejar la página en blanco.
const MODULES = [
    "/anime_detail.js", "/user_menu.js", "/gitActu.js", "/anime_synopsis.js",
    "/catalog_ui.js", "/player_ui.js", "/player_engine.js", "/rooms_ui.js", "/room_session.js",
];

function report(lines) {
    console.error("[AnimeAv] módulos con error:\n" + lines.join("\n"));
    document.getElementById("loading-state")?.classList.add("hidden");
    const box = document.getElementById("empty-state");
    if (!box) return;
    box.style.cssText = "display:flex;flex-direction:column;gap:6px;padding:32px 16px;color:#fca5a5;font-size:13px;";
    box.textContent = "";
    const title = document.createElement("strong");
    title.textContent = "No se pudo iniciar la página. Módulos con error:";
    box.appendChild(title);
    lines.forEach((l) => { const p = document.createElement("code"); p.textContent = l; box.appendChild(p); });
    box.classList.remove("hidden");
}

(async () => {
    const failed = [];
    await Promise.all(MODULES.map(async (m) => {
        try { await import(m); } catch (e) { failed.push(`${m} → ${e?.message || e}`); }
    }));
    if (failed.length) return report(failed);
    try { await import("/app.js"); } catch (e) { report([`/app.js → ${e?.message || e}`]); }
})();
