/**
 * Monta un embed de terceros SIN popups. Orden recomendado por servidor (cadena de resolver.py):
 *   0) escritorio (window.__adblockNative === true): iframe con la URL original; lo protege desktop_adblock.py.
 *   1) cand.mode === 'stream'  -> tu <video>/hls.js con cand.proxy_url (0 anuncios, no uses iframe).
 *   2) cand.mode === 'embed'   -> mountEmbed(): iframe -> cand.guard_url (escudo + CSP sandbox).
 *   3) si el escudo no carga -> siguiente servidor. El modo { raw: true } (iframe crudo con sandbox) NO sirve
 *      con hosts que rechazan el sandbox (VOE, UPNshare): usalo solo con hosts que lo toleren.
 *
 * Uso:
 *   const stop = mountEmbed(box, cand, {
 *     onFail:    (why) => nextServer(),          // el escudo no respondio a tiempo
 *     onBlocked: (info) => badge(info.n),        // {kind:'open'|'link'|'form'|'navigate'|'overlay', url, n}
 *   });
 *   // al cambiar de servidor / cerrar: stop();
 */
export function mountEmbed(container, cand, { raw = false, onFail, onBlocked, readyTimeoutMs = 8000 } = {}) {
  // App de escritorio con desktop_adblock activo: el escudo ya corre en TODOS los frames (tambien en otros
  // dominios) y la red/popups se filtran desde fuera. Se usa la URL ORIGINAL: sin sandbox y sin proxy.
  // (Si el host prohibe ser embebido, frame_blocked, se cae al embed protegido.)
  const native = window.__adblockNative === true && !cand.frame_blocked;
  const guarded = !native && Boolean(cand.guard_url) && !raw;
  const f = document.createElement('iframe');
  f.src = guarded ? cand.guard_url : cand.url;
  // Defensa en profundidad: aunque el escudo fallara, el NAVEGADOR bloquea popups y navegacion del top.
  // guard_sandbox === '' => sin atributo sandbox (VOE/UPNshare lo detectan y se niegan a reproducir).
  const sb = native ? '' : guarded ? cand.guard_sandbox : cand.raw_sandbox;
  if (sb) f.setAttribute('sandbox', sb);
  f.allow = 'autoplay; fullscreen; encrypted-media; picture-in-picture';
  f.allowFullscreen = true;
  if (guarded) f.referrerPolicy = 'no-referrer';
  f.style.cssText = 'width:100%;height:100%;border:0';

  let ready = false;
  let timer = null;

  const onMsg = (e) => {
    if (e.source !== f.contentWindow || !e.data || !e.data.pg) return; // solo mensajes de ESTE iframe
    if (e.data.pg === 'ready') { ready = true; clearTimeout(timer); }
    else if (e.data.pg === 'blocked' && onBlocked) onBlocked(e.data.d);
  };
  window.addEventListener('message', onMsg);
  if (guarded && onFail) timer = setTimeout(() => { if (!ready) onFail('guard-timeout'); }, readyTimeoutMs);

  container.replaceChildren(f);
  return () => {
    clearTimeout(timer);
    window.removeEventListener('message', onMsg);
    f.remove();
  };
}
