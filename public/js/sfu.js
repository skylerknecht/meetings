// Our two connections to Cloudflare Realtime: one we publish on, one we watch
// on. It is ordinary WebRTC: UDP when the network allows it, congestion
// control, simulcast, a jitter buffer and a decoder -- all of it the
// browser's, none of it ours. What is ours is four calls:
//
//   push(track)      publish something, get back the name others ask for
//   unpush(mids)     stop publishing it
//   pull(tracks)     watch something somebody else published
//   unpull(mids)     stop watching it
//
// WHY TWO CONNECTIONS AND NOT ONE. It was one, and it broke on the first real
// call with a camera. Publishing is negotiated by OUR offer; watching is
// negotiated by the SFU's offer. On a single connection the two take turns
// describing the same media sections, and each side numbers RTP header
// extensions its own way. With simulcast in the mix the SFU's next offer
// reused an extension id the camera's section had already given to something
// else, and the browser refused it outright:
//
//     RTP extension ID reassignment not supported (collision on active MID 2,
//     id=1, old_uri=...rtp-stream-id, new_uri=...transport-wide-cc)
//
// -- after which the connection was stuck half way through a negotiation and
// could not publish either. Splitting them means every offer on the publish
// side is ours and every offer on the watch side is the SFU's, so there is
// nobody to disagree with. It is also how Cloudflare's own examples do it.
//
// EVERY CHANGE TO A CONNECTION IS AN OFFER AND AN ANSWER, and two of those in
// flight at once corrupt each other. So each connection has one queue, and
// nothing in this file touches a connection outside it.
//
// Frames are sealed on the way out and opened on the way in by e2ee-worker.js.
// The transform is attached the moment a sender or receiver exists and BEFORE
// the negotiation that lets media flow, so there is no window in which a
// frame could leave unsealed.

const API = "/api/rtc";

// Scripted transforms where the browser has them; the older Chrome-only
// stream pair where it does not. Decided once.
const SCRIPTED = typeof RTCRtpScriptTransform === "function";

export const e2eeSupported = () => SCRIPTED
    || (typeof RTCRtpSender !== "undefined" && "createEncodedStreams" in RTCRtpSender.prototype);

// Every request has a deadline. They are made one at a time per connection
// (Link.lock), so one that never answers would otherwise hold up every mute,
// camera and share behind it for good.
const DEADLINE = 15000;

async function call(method, path, body) {
    const short = path.replace(/^sessions\/[a-f0-9]+\//, "");
    let res;
    try {
        res = await fetch(`${API}/${path}`, {
            method,
            headers: { "content-type": "application/json" },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(DEADLINE),
        });
    } catch (err) {
        if (err && (err.name === "TimeoutError" || err.name === "AbortError")) {
            throw new Error(`${short}: no answer from the media server after ${DEADLINE / 1000} seconds`);
        }
        throw err;
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* not json */ }
    if (!res.ok || !data || data.errorCode) {
        const why = (data && (data.errorDescription || data.errorCode)) || `HTTP ${res.status}`;
        throw new Error(`${path.replace(/^sessions\/[a-f0-9]+\//, "")}: ${why}`);
    }
    return data;
}

// One codec and its retransmission format, nothing else. The codec is pinned
// because the bytes we leave unencrypted are specific to it (framecrypt.js):
// VP8 for everything, except a screen share that main.js has decided can be
// AV1.
const MIME = { vp8: "video/VP8", av1: "video/AV1" };
function pin(transceiver, codec) {
    try {
        const caps = RTCRtpSender.getCapabilities("video");
        const mime = MIME[codec] || MIME.vp8;
        const want = (caps ? caps.codecs : []).filter(
            (c) => c.mimeType === mime || c.mimeType === "video/rtx");
        if (want.some((c) => c.mimeType === mime)) transceiver.setCodecPreferences(want);
        else if (codec === "av1") throw new Error("This browser cannot send AV1.");
    } catch (e) {
        if (codec === "av1") throw e;
        /* a browser without the API negotiates what it likes */
    }
}

// Whether this browser can send / receive AV1 at all.
export function av1Support() {
    const has = (side) => {
        try { return side.getCapabilities("video").codecs.some((c) => c.mimeType === MIME.av1); }
        catch (e) { return false; }
    };
    return { send: has(RTCRtpSender), recv: has(RTCRtpReceiver) };
}

async function transportBytes(pc) {
    let n = 0;
    for (const r of (await pc.getStats()).values()) if (r.type === "transport") n += r.bytesReceived || 0;
    return n;
}

// How we ask for a camera's simulcast layer.
//
// Layers are named a, b, c from best to smallest, and that naming is the
// mechanism, not a label: with "asciibetical" ordering the SFU treats an
// earlier letter as more desirable and moves a viewer DOWN the alphabet when
// their connection cannot carry what they asked for, and back up when it can.
//
// So `preferredRid` is a ceiling -- the most this tile has any use for at its
// size on this screen -- and the SFU picks the best layer at or below it that
// the viewer's bandwidth allows. Without the ordering, a viewer on a bad
// connection keeps being sent the layer they asked for and stalls. And
// without `ridNotAvailable`, asking for a layer the publisher is not sending
// (a small webcam produces two, not three) gets nothing at all.
const layerChoice = (rid) => ({
    preferredRid: rid,
    priorityOrdering: "asciibetical",
    ridNotAvailable: "asciibetical",
});

// One peer connection, its SFU session, and the queue that serialises every
// negotiation on it.
class Link {
    constructor(sessionId, pc) {
        this.sessionId = sessionId;
        this.pc = pc;
        this.queue = Promise.resolve();
    }

    lock(fn) {
        const guarded = async () => {
            try { return await fn(); } catch (err) {
                // A negotiation that failed half way leaves the connection
                // mid-offer, and everything after it fails with "not stable".
                // Put it back so one bad exchange is one bad exchange.
                try {
                    if (this.pc.signalingState !== "stable") {
                        await this.pc.setLocalDescription({ type: "rollback" });
                    }
                } catch (e) { /* nothing to roll back */ }
                throw err;
            }
        };
        const run = this.queue.then(guarded, guarded);
        this.queue = run.catch(() => {});
        return run;
    }
}

export class Sfu extends EventTarget {
    constructor(worker) {
        super();
        this.worker = worker;
        this.pub = null;          // what we send
        this.sub = null;          // what we watch
        this.retired = 0;         // bytes received on watch connections since replaced
        // mid -> { uid, kind, key } for tracks we asked for, filled in just
        // before the offer that creates them is applied, so the track event
        // can attach the right transform before the first frame.
        this.expected = new Map();
    }

    // The session others pull our tracks from.
    get sessionId() { return this.pub ? this.pub.sessionId : ""; }
    get ready() { return !!(this.pub && this.sub); }

    async open() {
        const { sessionId } = await call("POST", "sessions/new");
        const config = {
            iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
            bundlePolicy: "max-bundle",
        };
        // Chrome's older API needs to be told up front, and must NOT be told
        // when scripted transforms are in use.
        if (!SCRIPTED) config.encodedInsertableStreams = true;
        return new Link(sessionId, new RTCPeerConnection(config));
    }

    async start() {
        [this.pub, this.sub] = await Promise.all([this.open(), this.open()]);
        this.pub.pc.addEventListener("connectionstatechange", () => this.report());
        this.wireSub();
        return this.pub.sessionId;
    }

    report() { this.dispatchEvent(new CustomEvent("state", { detail: this.state() })); }

    wireSub() {
        const link = this.sub;
        link.pc.addEventListener("connectionstatechange", () => { if (this.sub === link) this.report(); });
        link.pc.addEventListener("track", (e) => {
            if (this.sub !== link) return;
            const want = this.expected.get(e.transceiver.mid);
            if (!want) return;
            this.expected.delete(e.transceiver.mid);
            this.transform(e.receiver, { side: "recv", kind: want.kind, uid: want.uid, codec: want.codec || "" });
            this.dispatchEvent(new CustomEvent("track", {
                detail: { ...want, mid: e.transceiver.mid, track: e.track },
            }));
        });
    }

    // Throw the watch connection away and start a clean one. Everything that
    // was being watched is gone with it; the caller pulls again.
    //
    // Two reasons this exists. A watch connection whose every track has been
    // closed is left with an EMPTY bundle, and the SFU's next offer on it has
    // no BUNDLE group at all, which the browser refuses ("max-bundle configured
    // but session description has no BUNDLE group") -- seen the first time the
    // only other person in a room left and came back. And more generally: a
    // watch connection holds nothing we cannot ask for again, so when one is
    // in a state we do not understand, replacing it is cheaper and far more
    // certain than repairing it.
    async resetSub() {
        const old = this.sub;
        this.expected.clear();
        this.sub = await this.open();
        this.wireSub();
        // Its byte count goes with it unless it is written down first, and
        // the usage meter would then lose everything received so far.
        try { if (old) this.retired += await transportBytes(old.pc); } catch (e) { /* closed */ }
        try { if (old) old.pc.close(); } catch (e) { /* closed */ }
        this.report();
    }

    // One word for both connections. The watch side is "new" until there is
    // somebody to watch, which is not a problem and is not reported as one.
    state() {
        const a = this.pub ? this.pub.pc.connectionState : "closed";
        const b = this.sub ? this.sub.pc.connectionState : "closed";
        if (a === "failed" || b === "failed") return "failed";
        if (a === "disconnected" || b === "disconnected") return "disconnected";
        // Sending works but what we asked to watch is still on its way.
        if (a === "connected" && b === "connecting") return "connecting";
        return a;
    }

    // Bytes received on both connections, for the usage meter.
    async received() {
        let n = this.retired;
        for (const link of [this.pub, this.sub]) if (link) n += await transportBytes(link.pc);
        return n;
    }

    // One reading of both connections, in plain objects: what we are sending
    // per layer, what we are receiving per track, and how the path is doing.
    // Counters are totals since the start; the caller subtracts two readings
    // to get a rate.
    async stats() {
        const out = { up: [], down: [], sources: [], rtt: null, available: null };
        if (this.pub) {
            const report = await this.pub.pc.getStats();
            const codecs = new Map();
            for (const r of report.values()) if (r.type === "codec") codecs.set(r.id, (r.mimeType || "").replace("video/", ""));
            for (const r of report.values()) {
                if (r.type === "outbound-rtp") {
                    out.up.push({
                        kind: r.kind, mid: r.mid, rid: r.rid || "", w: r.frameWidth, h: r.frameHeight,
                        fps: r.framesPerSecond, bytes: r.bytesSent, limit: r.qualityLimitationReason,
                        active: r.active !== false, encoder: r.encoderImplementation || "",
                        codec: codecs.get(r.codecId) || "",
                    });
                } else if (r.type === "media-source" && r.kind === "audio") {
                    out.sources.push({ trackId: r.trackIdentifier, level: r.audioLevel || 0 });
                } else if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded") {
                    out.rtt = r.currentRoundTripTime;
                    out.available = r.availableOutgoingBitrate;
                }
            }
        }
        if (this.sub) {
            for (const r of (await this.sub.pc.getStats()).values()) {
                if (r.type !== "inbound-rtp") continue;
                out.down.push({
                    kind: r.kind, mid: r.mid, trackId: r.trackIdentifier, level: r.audioLevel || 0,
                    w: r.frameWidth, h: r.frameHeight, fps: r.framesPerSecond,
                    bytes: r.bytesReceived, lost: r.packetsLost || 0, got: r.packetsReceived || 0,
                    freezes: r.freezeCount || 0, decoded: r.framesDecoded || 0, concealed: r.concealedSamples || 0,
                    samples: r.totalSamplesReceived || 0, decoder: r.decoderImplementation || "",
                });
            }
        }
        return out;
    }

    transform(endpoint, options) {
        if (SCRIPTED) {
            endpoint.transform = new RTCRtpScriptTransform(this.worker, options);
            return;
        }
        const { readable, writable } = endpoint.createEncodedStreams();
        this.worker.postMessage({ t: "streams", readable, writable, ...options },
            [readable, writable]);
    }

    // Publish. `track` may be null: the slot is negotiated now and filled
    // later with replaceTrack, which is how unmuting is instant.
    // `degrade` says what gives first when the machine or the network cannot
    // keep up: "maintain-framerate" lets the picture soften, "maintain-
    // resolution" lets it stutter.
    push(kind, track, encodings, degrade, codec) {
        const { pc, sessionId } = this.pub;
        return this.pub.lock(async () => {
            const tr = pc.addTransceiver(track || kind, {
                direction: "sendonly",
                sendEncodings: encodings || [{}],
            });
            if (kind === "video") pin(tr, codec || "vp8");
            this.transform(tr.sender, { side: "send", kind, codec: codec || "" });
            const trackName = crypto.randomUUID();
            const negotiate = async () => {
                await pc.setLocalDescription(await pc.createOffer());
                const res = await call("POST", `sessions/${sessionId}/tracks/new`, {
                    sessionDescription: { type: "offer", sdp: pc.localDescription.sdp },
                    tracks: [{ location: "local", mid: tr.mid, trackName }],
                });
                // The request can succeed while this one track is refused.
                // Checked before the answer is applied, so a refusal rolls
                // back like any other failure and nothing is advertised to
                // the room that the SFU does not have.
                const got = (res.tracks || []).find((t) => t.trackName === trackName || t.mid === tr.mid);
                if (got && got.errorCode) throw new Error(`tracks/new: ${got.errorDescription || got.errorCode}`);
                await pc.setRemoteDescription(res.sessionDescription);
            };
            try { await negotiate(); } catch (err) {
                // AV1 is the one codec we offer that an SFU might turn down.
                // The slot is kept and offered again as VP8: a slot that has
                // been offered once cannot be cleanly taken back out, and a
                // dead one would ride along in every offer after this.
                if (codec !== "av1") {
                    // Nothing else to try. The slot cannot be taken back out
                    // of the connection, but it can be emptied and switched
                    // off so it carries nothing in the offers after this one.
                    try {
                        if (pc.signalingState !== "stable") await pc.setLocalDescription({ type: "rollback" });
                        tr.sender.replaceTrack(null);
                        tr.direction = "inactive";
                    } catch (e) { /* closed */ }
                    throw err;
                }
                console.warn("AV1 was refused; sending VP8 instead.", err);
                if (pc.signalingState !== "stable") await pc.setLocalDescription({ type: "rollback" });
                codec = "vp8";
                pin(tr, codec);
                if (SCRIPTED) this.transform(tr.sender, { side: "send", kind, codec: "" });
                await negotiate();
            }
            if (degrade) {
                try {
                    const params = tr.sender.getParameters();
                    params.degradationPreference = degrade;
                    await tr.sender.setParameters(params);
                } catch (e) { /* a browser without it keeps its default */ }
            }
            return { trackName, mid: tr.mid, sender: tr.sender, transceiver: tr, codec: codec || "" };
        });
    }

    // Watch. Each item: { sessionId, trackName, uid, kind, key, rid? }.
    // Resolves to the items that could not be pulled (not published yet,
    // usually), so the caller can try them again.
    pull(items) {
        if (!items.length) return Promise.resolve([]);
        const { pc, sessionId } = this.sub;
        return this.sub.lock(async () => {
            const res = await call("POST", `sessions/${sessionId}/tracks/new`, {
                tracks: items.map((it) => ({
                    location: "remote",
                    sessionId: it.sessionId,
                    trackName: it.trackName,
                    ...(it.rid ? { simulcast: layerChoice(it.rid) } : {}),
                })),
            });
            const failed = [];
            for (const it of items) {
                const got = (res.tracks || []).find(
                    (t) => t.trackName === it.trackName && t.sessionId === it.sessionId);
                if (!got || got.errorCode || !got.mid) { failed.push(it); continue; }
                it.mid = got.mid;
                this.expected.set(got.mid, { uid: it.uid, kind: it.kind, key: it.key, codec: it.codec || "" });
            }
            if (res.requiresImmediateRenegotiation) {
                await pc.setRemoteDescription(res.sessionDescription);
                await pc.setLocalDescription(await pc.createAnswer());
                await call("PUT", `sessions/${sessionId}/renegotiate`, {
                    sessionDescription: { type: "answer", sdp: pc.localDescription.sdp },
                });
            }
            return failed;
        });
    }

    // Which simulcast layer of a pulled camera we want. Costs no negotiation.
    prefer(item, rid) {
        return call("PUT", `sessions/${this.sub.sessionId}/tracks/update`, {
            tracks: [{
                location: "remote", sessionId: item.sessionId, trackName: item.trackName,
                mid: item.mid, simulcast: layerChoice(rid),
            }],
        }).then(() => true, () => false);
    }

    unpush(mids) { return this.shut(this.pub, mids); }
    unpull(mids) { return this.shut(this.sub, mids); }

    shut(link, mids) {
        mids = mids.filter(Boolean);
        if (!link || !mids.length) return Promise.resolve();
        const { pc, sessionId } = link;
        return link.lock(async () => {
            if (pc.connectionState === "closed") return;
            for (const tr of pc.getTransceivers()) {
                if (mids.includes(tr.mid)) { try { tr.stop(); } catch (e) { /* stopped */ } }
            }
            await pc.setLocalDescription(await pc.createOffer());
            const res = await call("PUT", `sessions/${sessionId}/tracks/close`, {
                tracks: mids.map((mid) => ({ mid })),
                sessionDescription: { type: "offer", sdp: pc.localDescription.sdp },
                force: false,
            });
            await pc.setRemoteDescription(res.sessionDescription);
        });
    }

    stop() {
        for (const link of [this.pub, this.sub]) {
            try { if (link) link.pc.close(); } catch (e) { /* closed */ }
        }
        this.pub = this.sub = null;
    }
}
