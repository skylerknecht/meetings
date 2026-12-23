// Every frame this tab sends is sealed here, and every frame it receives is
// opened here. One worker for all of them, on purpose.
//
// SFrame's nonce is a counter, and a counter that repeats under one key breaks
// AES-GCM outright. Audio, three camera layers and a screen share all send
// under the SAME key, so they must share ONE counter -- and the only way to
// share a counter without locks is to keep every sender in one thread. This
// one.
//
// The page tells us which keys to hold (see seal.js):
//
//   { t: "mine", kid, raw }        our key; resets the counter, because the
//                                  key is always new when this arrives
//   { t: "peer", uid, kid, raw }   somebody's key
//   { t: "drop", uid }             forget theirs
//
// and each transform arrives either as an rtctransform event (Safari, Firefox,
// current Chrome) or as a pair of transferred streams (older Chrome).

import { derive } from "./sframe.js";
import { protect, unprotect } from "./framecrypt.js";

let mine = null;                 // { key, salt, kid }
let ctr = 0;
const peers = new Map();         // uid -> Map(kid -> context)

// Told to the page about once a second, per person: how many of their frames
// opened and how many did not. A run of failures is how the page learns a key
// went missing.
const tally = new Map();         // uid -> { ok, bad }
const count = (uid, ok) => {
    let t = tally.get(uid);
    if (!t) { t = { ok: 0, bad: 0 }; tally.set(uid, t); }
    if (ok) t.ok++; else t.bad++;
};
setInterval(() => {
    if (!tally.size) return;
    const out = {};
    for (const [uid, t] of tally) out[uid] = t;
    tally.clear();
    postMessage({ t: "tally", people: out });
}, 1000);

// Which codec a video frame is in decides which bytes of it stay readable
// (framecrypt.js), so getting this wrong must fail SHUT, and it does: a VP8
// frame taken for AV1 does not parse and is dropped; an AV1 frame taken for
// VP8 is sealed almost whole and never arrives. Neither leaks a picture.
//
// The frame's own metadata is the authority where the browser provides it.
// The hint is what the page negotiated, for browsers that do not.
function codecOf(frame, hint) {
    try {
        const mime = frame.getMetadata().mimeType;
        if (mime) return /av1/i.test(mime) ? "av1" : "vp8";
    } catch (e) { /* no metadata on this browser */ }
    return hint === "av1" ? "av1" : "vp8";
}

function sender(kind, hint) {
    return new TransformStream({
        async transform(frame, controller) {
            // An empty frame is what the audio encoder emits for silence when
            // it is allowed to stop transmitting. There is nothing in it to
            // protect and nothing to seal, so it goes through as it is.
            if (frame.data.byteLength === 0) { controller.enqueue(frame); return; }
            // No key, no frame. There is no path by which media leaves in the
            // clear: a frame that cannot be sealed is dropped.
            const ctx = mine;
            if (!ctx) return;
            const n = ctr++;
            const out = await protect(ctx, n, new Uint8Array(frame.data), kind,
                kind === "video" ? codecOf(frame, hint) : "");
            if (!out) return;
            frame.data = out.buffer;
            controller.enqueue(frame);
        },
    });
}

function receiver(kind, uid, hint) {
    return new TransformStream({
        async transform(frame, controller) {
            // Silence, sent empty. Passed on, and NOT counted: a quiet person
            // must not look like somebody whose key we have lost.
            if (frame.data.byteLength === 0) { controller.enqueue(frame); return; }
            const keys = peers.get(uid);
            const out = keys
                ? await unprotect((kid) => keys.get(kid) || null, new Uint8Array(frame.data), kind,
                    kind === "video" ? codecOf(frame, hint) : "")
                : null;
            count(uid, !!out);
            // Not opened means not delivered. Handing the decoder ciphertext
            // would paint noise; dropping it makes the decoder ask for a
            // keyframe, which is what we want once the key turns up.
            if (!out) return;
            frame.data = out.buffer;
            controller.enqueue(frame);
        },
    });
}

function wire(readable, writable, o) {
    const through = o.side === "send" ? sender(o.kind, o.codec) : receiver(o.kind, o.uid, o.codec);
    readable.pipeThrough(through).pipeTo(writable).catch(() => { /* track ended */ });
}

self.onrtctransform = (e) => {
    const t = e.transformer;
    wire(t.readable, t.writable, t.options);
};

self.onmessage = async (e) => {
    const m = e.data;
    if (m.t === "mine") {
        const ctx = await derive(m.raw, m.kid);
        ctx.kid = m.kid;
        // Counter and key change together or not at all.
        ctr = 0;
        mine = ctx;
    } else if (m.t === "peer") {
        const ctx = await derive(m.raw, m.kid);
        ctx.kid = m.kid;
        let keys = peers.get(m.uid);
        if (!keys) { keys = new Map(); peers.set(m.uid, keys); }
        keys.set(m.kid, ctx);
        // Keep the current key and the one before it, for frames in flight
        // across a rotation.
        for (const k of [...keys.keys()]) if (((m.kid - k) & 0xff) > 1) keys.delete(k);
    } else if (m.t === "drop") {
        peers.delete(m.uid);
    } else if (m.t === "streams") {
        wire(m.readable, m.writable, m);
    }
};

postMessage({ t: "ready" });
