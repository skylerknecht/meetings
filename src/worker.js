// The whole server.
//
// Three jobs, and none of them touches media:
//
//   /api/rtc/*   forwards a short list of calls to Cloudflare Realtime with
//                the app secret attached, so the secret never reaches a browser
//   /ws/<room>   a Durable Object per room: who is here, what they publish,
//                and a relay for the key-exchange messages between them
//   anything else  the page
//
// Video and audio go browser -> Cloudflare Realtime -> browser. They are
// encrypted in the browser before they leave, so neither this Worker nor the
// SFU can read them.

const RTC = "https://rtc.live.cloudflare.com/v1/apps";

const MAX_MEMBERS = 32;
const MAX_NAME = 40;
const MAX_MESSAGE = 16 * 1024;
// A socket's attachment is capped at 2048 bytes by the platform and has to
// hold uid, name and meta together, so meta is kept well under that.
const MAX_META = 1200;

// Same rule the client applies, so the room in the address bar is the room
// you are in.
export function cleanRoom(raw) {
    return String(raw || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40);
}

// The room named by a /ws/<room> path, percent-decoded first so "a%20b" is the
// room "ab" and not "a20b".
function roomFromPath(pathname) {
    let raw = pathname.slice(4);
    try { raw = decodeURIComponent(raw); } catch (e) { /* cleaned as written */ }
    return cleanRoom(raw);
}

const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
});

// method + path shape -> allowed. Everything else under /api/rtc is refused,
// so the secret cannot be borrowed for calls this app never makes.
const SID = "[a-f0-9]{16,64}";
const ALLOWED = [
    ["POST", new RegExp(`^sessions/new$`)],
    ["POST", new RegExp(`^sessions/${SID}/tracks/new$`)],
    ["PUT", new RegExp(`^sessions/${SID}/renegotiate$`)],
    ["PUT", new RegExp(`^sessions/${SID}/tracks/close$`)],
    ["PUT", new RegExp(`^sessions/${SID}/tracks/update$`)],
];

async function rtc(request, env, url) {
    if (!env.CALLS_APP_ID || !env.CALLS_APP_SECRET) {
        return json({ errorCode: "not_configured", errorDescription:
            "CALLS_APP_ID and CALLS_APP_SECRET are not set on this Worker" }, 500);
    }
    // Browsers always send Origin on these; another site's page would send its
    // own. Not authentication -- it stops other pages spending your quota.
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return json({ errorCode: "forbidden" }, 403);

    const path = url.pathname.slice("/api/rtc/".length);
    if (!ALLOWED.some(([m, re]) => m === request.method && re.test(path))) {
        return json({ errorCode: "not_found" }, 404);
    }
    const body = await request.text();
    if (body.length > 256 * 1024) return json({ errorCode: "too_large" }, 413);
    const res = await fetch(`${RTC}/${env.CALLS_APP_ID}/${path}`, {
        method: request.method,
        headers: {
            authorization: `Bearer ${env.CALLS_APP_SECRET}`,
            "content-type": "application/json",
        },
        body: body || undefined,
    });
    return new Response(res.body, {
        status: res.status,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname.startsWith("/api/rtc/")) return rtc(request, env, url);
        if (url.pathname.startsWith("/ws/")) {
            const room = roomFromPath(url.pathname);
            if (!room) return new Response("bad room", { status: 400 });
            if (request.headers.get("upgrade") !== "websocket") {
                return new Response("expected a websocket", { status: 426 });
            }
            return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request);
        }
        if (url.pathname.startsWith("/api/")) return json({ errorCode: "not_found" }, 404);
        if (request.method !== "GET" && request.method !== "HEAD") {
            return new Response("method not allowed", { status: 405 });
        }
        // /<room> is the page. Real files (js, css) were already served by the
        // asset layer before this Worker ran.
        return env.ASSETS.fetch(new Request(new URL("/", url), request));
    },
};

// One room. Holds no history and no media: only the sockets of the people in
// it, each carrying { uid, name, meta } as its attachment so the room survives
// being put to sleep between messages.
export class Room {
    constructor(ctx, env) {
        this.ctx = ctx;
        // Answered by the platform without waking this object.
        this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }

    people(except) {
        const out = [];
        for (const ws of this.ctx.getWebSockets()) {
            if (ws === except) continue;
            const a = ws.deserializeAttachment();
            if (a) out.push({ ws, ...a });
        }
        return out;
    }

    send(ws, msg) {
        try { ws.send(JSON.stringify(msg)); } catch (e) { /* already gone */ }
    }

    broadcast(msg, except) {
        const text = JSON.stringify(msg);
        for (const ws of this.ctx.getWebSockets()) {
            if (ws === except) continue;
            try { ws.send(text); } catch (e) { /* already gone */ }
        }
    }

    async fetch(request) {
        const url = new URL(request.url);
        const room = roomFromPath(url.pathname);
        const name = (url.searchParams.get("name") || "").trim().slice(0, MAX_NAME) || "someone";
        const pair = new WebSocketPair();
        const [client, server] = [pair[0], pair[1]];

        const here = this.people();
        if (here.length >= MAX_MEMBERS) {
            server.accept();
            server.send(JSON.stringify({ t: "error", why: "This room is full." }));
            server.close(4001, "full");
            return new Response(null, { status: 101, webSocket: client });
        }

        const uid = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
        this.ctx.acceptWebSocket(server, [uid]);
        server.serializeAttachment({ uid, name, meta: {} });
        this.send(server, {
            t: "welcome", uid, room, name,
            people: here.map(({ uid, name, meta }) => ({ uid, name, meta })),
        });
        this.broadcast({ t: "joined", uid, name, meta: {} }, server);
        return new Response(null, { status: 101, webSocket: client });
    }

    webSocketMessage(ws, data) {
        if (typeof data !== "string" || data.length > MAX_MESSAGE) return;
        const me = ws.deserializeAttachment();
        if (!me) return;
        let msg;
        try { msg = JSON.parse(data); } catch (e) { return; }
        if (!msg || typeof msg !== "object") return;

        if (msg.t === "meta" && msg.meta && typeof msg.meta === "object") {
            const meta = { ...me.meta, ...msg.meta };
            if (JSON.stringify(meta).length > MAX_META) return;
            ws.serializeAttachment({ ...me, meta });
            this.broadcast({ t: "meta", uid: me.uid, meta }, ws);
            return;
        }
        // Relayed without being read. Bodies are public keys, already-sealed
        // media keys, or one-word hints.
        if (msg.t === "say" && msg.body !== undefined) {
            const out = { t: "say", from: me.uid, body: msg.body };
            if (typeof msg.to === "string") {
                for (const peer of this.ctx.getWebSockets(msg.to)) this.send(peer, out);
            } else {
                this.broadcast(out, ws);
            }
        }
    }

    gone(ws) {
        const me = ws.deserializeAttachment();
        // Cleared first: close and error can both fire for one socket, and
        // "left" must be announced once.
        try { ws.serializeAttachment(null); } catch (e) { /* closed */ }
        try { ws.close(1000, "bye"); } catch (e) { /* already closed */ }
        if (me) this.broadcast({ t: "left", uid: me.uid }, ws);
    }

    webSocketClose(ws) { this.gone(ws); }
    webSocketError(ws) { this.gone(ws); }
}
