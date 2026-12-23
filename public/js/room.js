// The room socket: who is here, what they publish, and the relay the key
// exchange rides on. Carries no media.
//
//   welcome { uid, room, name, people }   once, on joining
//   joined  { uid, name, meta }
//   left    { uid }
//   meta    { uid, meta }                 somebody's published tracks changed
//   say     { from, body }                a message from one person
//   error   { why }                       refused; the socket closes after
//
// A dropped socket is not repaired in place. The server gives a new uid on
// every connection and everybody's keys are bound to the session, so the
// honest recovery is to join again from the top -- which main.js does by
// reloading into the same room.

// Same rule as the server, so what is typed, what is in the address bar and
// what the server calls the room are one string.
export const cleanRoom = (raw) =>
    String(raw || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40);

const PING_EVERY = 10_000;
const PING_MISSES = 3;

export class Room extends EventTarget {
    constructor() {
        super();
        this.ws = null;
        this.timer = 0;
        this.missed = 0;
        this.left = false;
    }

    emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

    join(room, name) {
        const scheme = location.protocol === "https:" ? "wss" : "ws";
        const ws = this.ws = new WebSocket(
            `${scheme}://${location.host}/ws/${room}?name=${encodeURIComponent(name)}`);
        ws.addEventListener("message", (e) => {
            if (e.data === "pong") { this.missed = 0; return; }
            let m;
            try { m = JSON.parse(e.data); } catch (err) { return; }
            if (m && m.t) this.emit(m.t, m);
        });
        ws.addEventListener("open", () => {
            this.timer = setInterval(() => {
                if (++this.missed > PING_MISSES) { try { ws.close(); } catch (e) { /* closed */ } return; }
                try { ws.send("ping"); } catch (e) { /* closing */ }
            }, PING_EVERY);
        });
        ws.addEventListener("close", () => {
            clearInterval(this.timer);
            if (!this.left) this.emit("lost", {});
        });
    }

    send(msg) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
    }

    meta(patch) { this.send({ t: "meta", meta: patch }); }
    say(to, body) { this.send(to ? { t: "say", to, body } : { t: "say", body }); }

    leave() {
        this.left = true;
        clearInterval(this.timer);
        try { if (this.ws) this.ws.close(1000, "bye"); } catch (e) { /* closed */ }
    }
}
