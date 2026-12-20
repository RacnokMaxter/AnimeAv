/*
 * player_failover.js — reproduce la cadena de servidores y salta al siguiente
 * cuando el actual no entrega contenido real (error, timeout o clip señuelo).
 *
 * Uso:
 *   const r = await (await fetch("/api/resolve?url=" + encodeURIComponent(epUrl))).json();
 *   const player = createFailoverPlayer({
 *     container: document.getElementById("player"),
 *     chain: r.chain,                       // Desu -> VOE -> resto (viene del resolver)
 *     onChange: (c, i, n) => console.log(`probando ${c.server} (${i + 1}/${n})`),
 *     onGiveUp: () => alert("Ningún servidor respondió"),
 *   });
 *   // player.next()  -> saltar manualmente | player.destroy()
 *
 * Para streams (<video>) la detección es exacta: sin metadatos / frame a tiempo => siguiente;
 * duración < minSeconds (clip de prueba tipo Big Buck Bunny) => siguiente.
 * Para embeds (<iframe>) el navegador NO deja ver el contenido (cross-origin): solo se detecta que
 * la página no cargó a tiempo; por eso los streams van antes que los embeds dentro de cada servidor.
 */
function createFailoverPlayer(opts) {
  const o = Object.assign(
    { loadTimeout: 6000, embedTimeout: 6000, stallTimeout: 10000, minSeconds: 120, onChange() {}, onGiveUp() {} },
    opts
  );
  const chain = (o.chain || []).slice();
  let idx = -1, cleanup = () => {}, dead = false, resumeAt = 0;

  function clear() { cleanup(); cleanup = () => {}; o.container.innerHTML = ""; }

  function next(reason) {
    if (dead) return;
    const keepTime = resumeAt;
    clear();
    idx += 1;
    if (idx >= chain.length) { dead = true; o.onGiveUp(reason); return; }
    const c = chain[idx];
    o.onChange(c, idx, chain.length, reason);
    (c.mode === "stream" ? playStream : playEmbed)(c, keepTime);
  }

  function playStream(c, startAt) {
    const v = document.createElement("video");
    v.controls = true; v.playsInline = true; v.style.cssText = "width:100%;height:100%;background:#000";
    o.container.appendChild(v);

    let ok = false, hls = null, stallTimer = null;
    const fail = (why) => { if (!dead) { resumeAt = ok ? v.currentTime : 0; next(why); } };
    const bootTimer = setTimeout(() => { if (!ok) fail("timeout sin metadatos"); }, o.loadTimeout);

    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => fail("se quedó sin datos"), o.stallTimeout);
    };

    v.addEventListener("loadedmetadata", () => {
      const d = v.duration;
      if (Number.isFinite(d) && d < o.minSeconds) return fail(`dura solo ${Math.round(d)}s (señuelo)`);
    });
    v.addEventListener("loadeddata", () => {
      if (ok) return;
      ok = true; clearTimeout(bootTimer);
      if (startAt > 1) v.currentTime = startAt;
    });
    v.addEventListener("waiting", armStall);
    v.addEventListener("playing", () => clearTimeout(stallTimer));
    v.addEventListener("error", () => fail("error de reproducción"));

    const src = c.proxy_url || c.url;
    if (c.kind === "hls" && window.Hls && window.Hls.isSupported()) {
      hls = new window.Hls();
      hls.on(window.Hls.Events.ERROR, (_, d) => { if (d.fatal) fail("error HLS: " + d.details); });
      hls.loadSource(src); hls.attachMedia(v);
    } else {
      v.src = src; // mp4 o HLS nativo (Safari)
    }
    cleanup = () => {
      clearTimeout(bootTimer); clearTimeout(stallTimer);
      if (hls) hls.destroy();
      v.removeAttribute("src"); v.load();
    };
  }

  function playEmbed(c) {
    const f = document.createElement("iframe");
    f.allowFullscreen = true;
    f.allow = "autoplay; fullscreen; encrypted-media";
    f.referrerPolicy = "no-referrer-when-downgrade";
    f.style.cssText = "width:100%;height:100%;border:0;background:#000";
    let loaded = false;
    const t = setTimeout(() => { if (!loaded) next("el embed no cargó"); }, o.embedTimeout);
    f.addEventListener("load", () => { loaded = true; clearTimeout(t); });
    f.src = c.url;
    o.container.appendChild(f);
    cleanup = () => clearTimeout(t);
  }

  next("inicio");
  return { next: () => next("manual"), destroy() { dead = true; clear(); }, get current() { return chain[idx]; } };
}

if (typeof module !== "undefined") module.exports = { createFailoverPlayer };