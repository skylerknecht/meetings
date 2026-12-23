// Our one connection to Cloudflare Realtime.
//
// Everything we publish and everything we watch rides a single peer
// connection to the SFU. It is ordinary WebRTC: UDP when the network allows
// it, congestion control, simulcast, a jitter buffer and a decoder -- all of
// it the browser's, none of it ours. What is ours is three calls:
//
//   push(track)      publish something, get back the name others ask for
//   pull(tracks)     watch something somebody else published
//   close(mids)      stop either
//
// EVERY CHANGE TO THE CONNECTION IS AN OFFER AND AN ANSWER, and two of those
// in flight at once corrupt each other. So every operation goes through one
// queue, and nothing in this file touches the connection outside it.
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

async function call(method, path, body) {
    const res = await fetch(`${API}/${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* not json */ }
    if (!res.ok || !data || data.errorCode) {
        const why = (data && (data.errorDescription || data.errorCode)) || `HTTP ${res.status}`;
        throw new Error(`${path.replace(/^sessions\/[a-f0-9]+\//, "")}: ${why}`);
    }
    return data;
}

// VP8 and its retransmission format only. See framecrypt.js for why the codec
// is pinned: the bytes we leave unencrypted are VP8's.
function pinVp8(transceiver) {
    try {
        const caps = RTCRtpSender.getCapabilities("video");
        const want = (caps ? caps.codecs : []).filter(
            (c) => c.mimeType === "video/VP8" || c.mimeType === "video/rtx");
        if (want.some((c) => c.mimeType === "video/VP8")) transceiver.setCodecPreferences(want);
    } catch (e) { /* a browser without the API negotiates what it likes */ }
}

export class Sfu extends EventTarget {
    constructor(worker) {
        super();
        this.worker = worker;
        this.pc = null;
        this.sessionId = "";
        this.queue = Promise.resolve();
        // mid -> { uid, kind, key } for tracks we asked for, filled in just
        // before the offer that creates them is applied, so the track event
        // can attach the right transform before the first frame.
        this.expected = new Map();
    }

    lock(fn) {
        const run = this.queue.then(fn, fn);
        this.queue = run.catch(() => {});
        return run;
    }

    async start() {
        const { sessionId } = await call("POST", "sessions/new");
        this.sessionId = sessionId;
        const config = {
            iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
            bundlePolicy: "max-bundle",
        };
        // Chrome's older API needs to be told up front, and must NOT be told
        // when scripted transforms are in use.
        if (!SCRIPTED) config.encodedInsertableStreams = true;
        const pc = this.pc = new RTCPeerConnection(config);
        pc.addEventListener("connectionstatechange", () => {
            this.dispatchEvent(new CustomEvent("state", { detail: pc.connectionState }));
        });
        pc.addEventListener("track", (e) => {
            const want = this.expected.get(e.transceiver.mid);
            if (!want) return;
            this.expected.delete(e.transceiver.mid);
            this.transform(e.receiver, { side: "recv", kind: want.kind, uid: want.uid });
            this.dispatchEvent(new CustomEvent("track", {
                detail: { ...want, mid: e.transceiver.mid, track: e.track },
            }));
        });
        return sessionId;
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
    push(kind, track, encodings) {
        return this.lock(async () => {
            const pc = this.pc;
            const tr = pc.addTransceiver(track || kind, {
                direction: "sendonly",
                sendEncodings: encodings || [{}],
            });
            if (kind === "video") pinVp8(tr);
            this.transform(tr.sender, { side: "send", kind });
            const trackName = crypto.randomUUID();
            await pc.setLocalDescription(await pc.createOffer());
            const res = await call("POST", `sessions/${this.sessionId}/tracks/new`, {
                sessionDescription: { type: "offer", sdp: pc.localDescription.sdp },
                tracks: [{ location: "local", mid: tr.mid, trackName }],
            });
            await pc.setRemoteDescription(res.sessionDescription);
            return { trackName, mid: tr.mid, sender: tr.sender, transceiver: tr };
        });
    }

    // Watch. Each item: { sessionId, trackName, uid, kind, key, rid? }.
    // Resolves to the items that could not be pulled (not published yet,
    // usually), so the caller can try them again.
    pull(items) {
        if (!items.length) return Promise.resolve([]);
        return this.lock(async () => {
            const pc = this.pc;
            const res = await call("POST", `sessions/${this.sessionId}/tracks/new`, {
                tracks: items.map((it) => ({
                    location: "remote",
                    sessionId: it.sessionId,
                    trackName: it.trackName,
                    ...(it.rid ? { simulcast: { preferredRid: it.rid } } : {}),
                })),
            });
            const failed = [];
            for (const it of items) {
                const got = (res.tracks || []).find(
                    (t) => t.trackName === it.trackName && t.sessionId === it.sessionId);
                if (!got || got.errorCode || !got.mid) { failed.push(it); continue; }
                it.mid = got.mid;
                this.expected.set(got.mid, { uid: it.uid, kind: it.kind, key: it.key });
            }
            if (res.requiresImmediateRenegotiation) {
                await pc.setRemoteDescription(res.sessionDescription);
                await pc.setLocalDescription(await pc.createAnswer());
                await call("PUT", `sessions/${this.sessionId}/renegotiate`, {
                    sessionDescription: { type: "answer", sdp: pc.localDescription.sdp },
                });
            }
            return failed;
        });
    }

    // Which simulcast layer of a pulled camera we want. Costs no negotiation.
    prefer(item, rid) {
        return call("PUT", `sessions/${this.sessionId}/tracks/update`, {
            tracks: [{
                location: "remote", sessionId: item.sessionId, trackName: item.trackName,
                mid: item.mid, simulcast: { preferredRid: rid },
            }],
        }).catch(() => { /* the next layout pass asks again */ });
    }

    close(mids) {
        mids = mids.filter(Boolean);
        if (!mids.length) return Promise.resolve();
        return this.lock(async () => {
            const pc = this.pc;
            if (!pc || pc.connectionState === "closed") return;
            for (const tr of pc.getTransceivers()) {
                if (mids.includes(tr.mid)) { try { tr.stop(); } catch (e) { /* stopped */ } }
            }
            await pc.setLocalDescription(await pc.createOffer());
            const res = await call("PUT", `sessions/${this.sessionId}/tracks/close`, {
                tracks: mids.map((mid) => ({ mid })),
                sessionDescription: { type: "offer", sdp: pc.localDescription.sdp },
                force: false,
            });
            await pc.setRemoteDescription(res.sessionDescription);
        });
    }

    stop() {
        try { if (this.pc) this.pc.close(); } catch (e) { /* closed */ }
        this.pc = null;
    }
}
