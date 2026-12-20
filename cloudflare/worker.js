export class RoomDurableObject {
    constructor(state, env) {
        this.state = state;
        this.env = env;
        this.sessions = new Set();
        this.roomData = {
            media_url: "",
            media_title: "",
            referer: "",
            playing: false,
            position: 0,
        };
    }

    async fetch(request) {
        const url = new URL(request.url);
        if (request.headers.get("Upgrade") === "websocket") {
            const pair = new WebSocketPair();
            const [client, server] = Object.values(pair);
            server.accept();
            this.sessions.add(server);

            server.send(
                JSON.stringify({
                    type: "sync_state",
                    ...this.roomData,
                    viewers: this.sessions.size,
                })
            );

            server.addEventListener("message", (ev) => {
                try {
                    const msg = JSON.parse(ev.data);
                    if (msg.type === "change_media") {
                        this.roomData = {
                            media_url: msg.media_url || "",
                            media_title: msg.media_title || "",
                            referer: msg.referer || msg.media_url || "",
                            playing: true,
                            position: 0,
                        };
                    } else if (msg.type === "play") {
                        this.roomData.playing = true;
                        this.roomData.position = Number(msg.position || 0);
                    } else if (msg.type === "pause") {
                        this.roomData.playing = false;
                        this.roomData.position = Number(msg.position || 0);
                    } else if (msg.type === "seek") {
                        this.roomData.position = Number(msg.position || 0);
                    }
                    this.broadcast(ev.data, server);
                } catch (_) {}
            });

            const cleanup = () => this.sessions.delete(server);
            server.addEventListener("close", cleanup);
            server.addEventListener("error", cleanup);

            return new Response(null, { status: 101, webSocket: client });
        }

        if (request.method === "POST" && url.pathname.endsWith("/init")) {
            const body = await request.json().catch(() => ({}));
            this.roomData.media_url = body.media_url || "";
            this.roomData.media_title = body.media_title || "";
            return Response.json({ ok: true, ...this.roomData });
        }

        return Response.json({ ok: true, ...this.roomData, viewers: this.sessions.size });
    }

    broadcast(raw, sender) {
        for (const ws of this.sessions) {
            if (ws === sender) continue;
            try {
                ws.send(raw);
            } catch (_) {
                this.sessions.delete(ws);
            }
        }
    }
}

function nextUtcMidnightIso() {
    const now = new Date();
    const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
    return reset.toISOString();
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const cors = {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
        };

        if (request.method === "OPTIONS") {
            return new Response(null, { headers: cors });
        }

        try {
            if (request.method === "POST" && url.pathname === "/api/rooms") {
                const roomId = crypto.randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
                const id = env.ROOMS.idFromName(roomId);
                const stub = env.ROOMS.get(id);
                const body = await request.text();
                await stub.fetch(new Request(`https://room/init`, { method: "POST", body }));
                return new Response(JSON.stringify({ room_id: roomId }), {
                    headers: { ...cors, "Content-Type": "application/json" },
                });
            }

            if (url.pathname.startsWith("/ws/")) {
                const roomId = (url.pathname.split("/")[2] || "").toUpperCase();
                if (!roomId) return new Response("Sala inválida", { status: 400, headers: cors });
                const id = env.ROOMS.idFromName(roomId);
                const stub = env.ROOMS.get(id);
                return stub.fetch(request);
            }

            return new Response(JSON.stringify({ ok: true, service: "AnimeAv Rooms Relay" }), {
                headers: { ...cors, "Content-Type": "application/json" },
            });
        } catch (err) {
            return new Response(
                JSON.stringify({
                    ok: false,
                    code: "RATE_LIMIT",
                    detail: "No disponible por el momento.",
                    reset_at: nextUtcMidnightIso(),
                }),
                {
                    status: 429,
                    headers: { ...cors, "Content-Type": "application/json" },
                }
            );
        }
    },
};