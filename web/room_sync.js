/*
 * room_sync.js — "lo que hace el anfitrión lo hace quien está en su sala".
 *
 * ANFITRIÓN: escucha play / pause / seek del <video> y los manda al servidor; además emite un "pulso"
 *            cada 2 s con { playing, posición, episodio } para que nadie se desvíe.
 * INVITADO:  aplica lo que llega: pone play/pausa igual que el anfitrión y corrige la posición si se
 *            separa más de DRIFT segundos.
 *
 * Límite técnico: solo se sincroniza el reproductor propio (<video>: servidores tipo stream/HLS). Si el
 * servidor activo es un embed (iframe de otro dominio) el navegador no deja leer ni controlar su
 * reproductor; en ese caso sí se sincroniza el episodio, pero no el play/pausa.
 */

const PULSE_MS = 2000;
const DRIFT = 1.2; // segundos de diferencia tolerados antes de reajustar

export function createRoomSync({ roomSession, getVideo, getMedia, followMedia }) {
    let bound = null;
    let timer = 0;
    let lastFollowed = "";

    const hostActive = () => roomSession.isConnected && roomSession.isHost;
    const ready = (v) => Boolean(v) && v.readyState > 0 && Boolean(v.currentSrc || v.src);

    function sendEvent(type) {
        const v = bound;
        if (!hostActive() || !ready(v)) return; // al cambiar de episodio el pause "técnico" no se emite
        roomSession.sendPlaybackEvent(type, v.currentTime);
    }

    function pulse() {
        const v = getVideo();
        if (!hostActive() || !ready(v)) return;
        const { item, episodeUrl } = getMedia();
        roomSession.sendHostPulse({
            view: "watch",
            playing: !v.paused && !v.ended,
            position: v.currentTime,
            media_url: episodeUrl || "",
            media_title: item?.title || "",
            referer: item?.url || "",
        });
    }

    function bind() {
        const v = getVideo();
        if (!v || v === bound) return;
        bound = v;
        v.addEventListener("play", () => sendEvent("play"));
        v.addEventListener("pause", () => sendEvent("pause"));
        v.addEventListener("seeked", () => sendEvent("seek"));
    }

    async function play(v) {
        try {
            v.muted = false;
            await v.play();
        } catch (_) {
            v.muted = true; // el navegador bloquea el autoplay con sonido: arranca en silencio
            await v.play().catch(() => {});
        }
    }

    function align(v, position, playing) {
        if (!Number.isFinite(position)) return;
        const target = playing ? position + 0.15 : position;
        if (Math.abs((v.currentTime || 0) - target) > (playing ? DRIFT : 0.3)) {
            try { v.currentTime = target; } catch (_) {}
        }
    }

    async function applyState(position, playing) {
        const v = getVideo();
        if (!ready(v)) return;
        align(v, position, playing);
        if (playing && v.paused) await play(v);
        else if (!playing && !v.paused) v.pause();
    }

    return {
        start() {
            bind();
            clearInterval(timer);
            timer = setInterval(() => { bind(); pulse(); }, PULSE_MS);
        },
        stop() {
            clearInterval(timer);
        },
        // --- invitado ---
        remotePlay: (pos) => applyState(pos, true),
        remotePause: (pos) => applyState(pos, false),
        remoteSeek: (pos) => {
            const v = getVideo();
            if (ready(v) && Number.isFinite(pos)) { try { v.currentTime = pos; } catch (_) {} }
        },
        applyPulse(msg) {
            const url = String(msg?.media_url || "");
            const { episodeUrl } = getMedia();
            if (url && episodeUrl && url !== episodeUrl) {
                // El anfitrión cambió de episodio y no nos enteramos: lo seguimos (una sola vez por episodio).
                if (url !== lastFollowed) {
                    lastFollowed = url;
                    followMedia?.(msg);
                }
                return;
            }
            return applyState(Number(msg?.position), Boolean(msg?.playing));
        },
    };
}
