// The shell: join, the people, the tiles, the dock.
//
// Three modules do the real work and this file only introduces them to each
// other:
//
//   room.js   who is here and what each of them publishes
//   sfu.js    our peer connection to Cloudflare Realtime
//   seal.js   who we have accepted, and the keys that follow from that
//
// THE ONE RULE THAT SHAPES EVERYTHING BELOW: we only ask for somebody's media
// once we can read it. Accepting a person is what makes their camera appear,
// revoking them is what makes it go, and there is no state in which their
// frames are arriving and being thrown away.

import { Room, cleanRoom } from "./room.js";
import { Sfu, e2eeSupported, av1Support } from "./sfu.js";
import { denoise } from "./denoise.js";
import { capture, fill, chosen, choose, canPickSpeaker, sendTo } from "./devices.js";
import { chime, primeSounds } from "./sounds.js";
import { meter } from "./meter.js";
import {
    sealState, setKeySink, startSeal, myKeyPayload, notePeer, peerFingerprint,
    isTrusted, knownPeer, sealMediaKeyFor, takeMediaKey, trust, distrust, rotate,
    commitKey, forgetPeer, forgetKeys, holdsKey, isStale, noteBlocked,
} from "./seal.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
};

// ------------------------------------------------------------------ settings

const CAMERA = {
    // Lowest first: the browser funds simulcast layers from the bottom up.
    // Named a (best) to c (smallest) because the SFU steps a struggling
    // viewer down the alphabet -- see layerChoice in sfu.js.
    //
    // The two smaller layers run at a lower frame rate on purpose. They are
    // what a thumbnail or a struggling connection gets, where motion is not
    // what anybody is looking at, and frame rate is most of what a layer
    // costs to encode and to carry.
    high: {
        capture: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } },
        layers: [
            { rid: "c", scaleResolutionDownBy: 4, maxBitrate: 250_000, maxFramerate: 15 },
            { rid: "b", scaleResolutionDownBy: 2, maxBitrate: 900_000, maxFramerate: 24 },
            { rid: "a", scaleResolutionDownBy: 1, maxBitrate: 6_000_000, maxFramerate: 60 },
        ],
    },
    standard: {
        capture: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
        layers: [
            { rid: "c", scaleResolutionDownBy: 4, maxBitrate: 150_000, maxFramerate: 15 },
            { rid: "b", scaleResolutionDownBy: 2, maxBitrate: 450_000, maxFramerate: 20 },
            { rid: "a", scaleResolutionDownBy: 1, maxBitrate: 2_000_000, maxFramerate: 30 },
        ],
    },
};
// A screen share comes in two kinds, and they want opposite things.
//
//   motion   a video or a game. Frame rate is the point; spend the bits on it.
//   detail   code, a document, slides. It barely moves, and what matters is
//            that the text is clean. A low frame rate is not a compromise
//            here: every bit not spent on frames nobody needs goes into
//            sharpness, and the stream costs a fraction as much.
//
// Each has a full-size layer (a) and a half-size one (b). The half-size layer
// is what a thumbnail gets, and what the SFU falls back to for a viewer whose
// connection cannot carry the full one -- who used to get the full one
// anyway, late.
const SCREEN = {
    motion: {
        fps: 60,
        layers: [
            { rid: "b", scaleResolutionDownBy: 2, maxBitrate: 1_500_000, maxFramerate: 30 },
            { rid: "a", scaleResolutionDownBy: 1, maxBitrate: 8_000_000, maxFramerate: 60 },
        ],
    },
    detail: {
        fps: 15,
        layers: [
            { rid: "b", scaleResolutionDownBy: 2, maxBitrate: 500_000, maxFramerate: 10 },
            { rid: "a", scaleResolutionDownBy: 1, maxBitrate: 3_000_000, maxFramerate: 15 },
        ],
    },
};

const pref = (key, fallback) => {
    try { return localStorage.getItem(`meetings.${key}`) || fallback; } catch (e) { return fallback; }
};
const setPref = (key, value) => {
    try { localStorage.setItem(`meetings.${key}`, value); } catch (e) { /* private mode */ }
};

// --------------------------------------------------------------------- state

let room = null;
let sfu = null;
let worker = null;
let me = null;                    // { uid, name }
let roomName = "";
const people = new Map();         // uid -> { uid, name, meta }
// What we are watching. key is `${uid}:mic|cam|screen`.
const pulls = new Map();          // key -> { key, uid, kind, role, sessionId, trackName, mid, track, rid }
const tiles = new Map();          // id -> { id, uid, role, root, video, big, sub, label, muted }
let spot = "";                    // tile id on the stage, or "" for the grid

const mine = {
    mic: null, micTrack: null, micClean: null, cam: null, camTrack: null,
    screen: null, screenTrack: null, screenAudio: null, screenAudioTrack: null,
};
// What we publish, as the room sees it: session, mic, camera, screen, and the
// sound that goes with the screen.
// av1: this build can open an AV1 screen share. sc: the codec of ours.
const AV1 = av1Support();
const myMeta = { sid: "", a: "", v: "", s: "", sa: "", sc: "", av1: AV1.recv ? 1 : 0, muted: true };

let toastTimer = 0;
function toast(text, ms = 3500) {
    $("toast").textContent = text;
    $("toast").hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $("toast").hidden = true; }, ms);
}

// ---------------------------------------------------------------------- join

const RESUME = "meetings.resume";

function showJoinError(why) {
    clearStay();
    $("join-error").textContent = why;
    $("join-error").hidden = false;
    $("join-go").disabled = false;
    joining = false;
}

// One join at a time. The button is disabled while one is under way, but Enter
// in the name field is not a button, and a second join on top of the first
// leaves two room sockets and two workers with the page pointing at one.
let joining = false;

async function join() {
    if (joining || me) return;
    const wanted = cleanRoom($("join-room").value);
    const name = $("join-name").value.trim();
    if (!wanted) { showJoinError("Enter a room name: letters, numbers and dashes."); $("join-room").focus(); return; }
    if (!name) { showJoinError("Enter your name."); $("join-name").focus(); return; }
    if (!e2eeSupported()) {
        showJoinError("This browser cannot encrypt calls. Use a current Chrome, Edge, Safari or Firefox.");
        return;
    }
    $("join-room").value = wanted;
    $("join-error").hidden = true;
    $("join-go").disabled = true;
    joining = true;
    // Whatever an earlier attempt that failed left behind.
    if (room) { try { room.leave(); } catch (e) { /* gone */ } room = null; }
    if (worker) { try { worker.terminate(); } catch (e) { /* gone */ } worker = null; }
    setPref("name", name);
    // This is the click the browser needs before it will play a sound.
    primeSounds();
    stopCheck();

    worker = new Worker("/js/e2ee-worker.js", { type: "module" });
    worker.addEventListener("message", (e) => { if (e.data.t === "tally") onTally(e.data.people); });
    worker.addEventListener("error", () => toast("Encryption worker failed to start."));
    setKeySink({
        mine: (raw, kid) => worker.postMessage({ t: "mine", raw, kid }),
        peer: (uid, kid, raw) => worker.postMessage({ t: "peer", uid, kid, raw }),
        drop: (uid) => worker.postMessage({ t: "drop", uid }),
    });

    room = new Room();
    room.addEventListener("welcome", (e) => onWelcome(e.detail).catch(fatal));
    room.addEventListener("joined", (e) => onJoined(e.detail));
    room.addEventListener("left", (e) => onLeft(e.detail));
    room.addEventListener("meta", (e) => onMeta(e.detail));
    room.addEventListener("say", (e) => onSay(e.detail.from, e.detail.body));
    room.addEventListener("error", (e) => { room.leave(); showJoinError(e.detail.why || "Could not join."); });
    room.addEventListener("lost", () => { if (me) reconnect("The connection dropped."); else showJoinError("Could not reach the server."); });
    room.join(wanted, name);
}

function fatal(err) {
    console.error(err);
    const why = String((err && err.message) || err);
    if (!me || $("app").hidden) { if (room) room.leave(); showJoinError(why); } else toast(why, 8000);
}

const sealPending = [];

async function onWelcome(m) {
    me = { uid: m.uid, name: m.name };
    roomName = m.room;
    // From the server's answer, not from what was typed: the address bar
    // always names the room you are actually in.
    history.replaceState(null, "", `/${roomName}`);
    $("room-name").textContent = roomName;
    for (const p of m.people) people.set(p.uid, p);

    // Keys first. Nothing is published until sealing is ready, so there is no
    // moment at which a track exists that could carry an unsealed frame.
    const ok = await startSeal(roomName);
    if (!ok) throw new Error(sealState.error || "Encryption could not start.");
    $("my-code").textContent = sealState.fp;

    sfu = new Sfu(worker);
    sfu.addEventListener("track", (e) => onTrack(e.detail));
    sfu.addEventListener("state", (e) => onConnection(e.detail));
    myMeta.sid = await sfu.start();

    // The microphone's slot is negotiated now, empty. It makes this a normal
    // offer-first connection even for somebody who never sends anything, and
    // it makes unmuting a replaceTrack rather than a renegotiation.
    mine.mic = await sfu.push("audio", null, [{ maxBitrate: 48_000, networkPriority: "high" }]);
    myMeta.a = mine.mic.trackName;
    room.meta(myMeta);

    $("join").hidden = true;
    $("app").hidden = false;
    reportUsage();
    setInterval(reportUsage, REPORT_EVERY);
    // Sampled more often than it is reported, so the beacon sent when the
    // tab closes is at most a few seconds short.
    setInterval(async () => { callBytes = await received(); }, 5000);
    ensureTile("me:cam", me.uid, "cam");
    for (const p of people.values()) {
        ensureTile(`${p.uid}:cam`, p.uid, "cam");
        if (p.meta && p.meta.s) ensureTile(`${p.uid}:screen`, p.uid, "screen");
    }

    for (const uid of people.keys()) publishKeys(uid, true);
    for (const [from, body] of sealPending.splice(0)) await onSay(from, body);
    paint();
    reconcile();
    // Open the codes if somebody here still needs checking -- asked a moment
    // later, once their keys have had time to arrive. Asked now, nobody's keys
    // are in yet, everybody looks unaccepted, and the dialog would open on
    // every rejoin for people accepted long ago.
    setTimeout(() => {
        if ([...people.keys()].some((uid) => knownPeer(uid) && !isTrusted(uid))) openKeys();
    }, 1200);
    // Come in as you were (a reload), or as you asked on the way in.
    const start = resume && resume.room === roomName
        ? resume
        : { cam: $("start-cam").checked && checked, mic: $("start-mic").checked && checked };
    saveStay();
    if (start.cam) setCamera(true);
    if (start.mic) setMic(true);
    refreshDevices();
    setInterval(tick, TICK);
    try {
        if (sessionStorage.getItem(`${RESUME}.shared`)) {
            sessionStorage.removeItem(`${RESUME}.shared`);
            toast("Updated. Your screen share ended; press Share to start it again.", 9000);
        }
    } catch (e) { /* fine */ }
}

function onJoined(p) {
    people.set(p.uid, p);
    ensureTile(`${p.uid}:cam`, p.uid, "cam");
    toast(`${p.name} joined`);
    if (pref("sounds", "on") === "on") chime("join");
    paint();
}

function onLeft({ uid }) {
    const p = people.get(uid);
    if (!p) return;
    const wasTrusted = isTrusted(uid);
    people.delete(uid);
    forgetPeer(uid);
    dropTile(`${uid}:cam`);
    dropTile(`${uid}:screen`);
    if (spot.startsWith(`${uid}:`)) spot = "";
    speakingUntil.delete(uid);
    wants.cam.delete(uid);
    wants.screen.delete(uid);
    told.delete(uid);
    applyLayers("cam");
    applyLayers("screen");
    toast(`${p.name} left`);
    if (pref("sounds", "on") === "on") chime("leave");
    // Somebody who held our key has gone. They could still fetch our frames
    // from the SFU, so the key they hold stops being the key we send under.
    if (wasTrusted) rekey();
    paint();
    reconcile();
}

function onMeta({ uid, meta }) {
    const p = people.get(uid);
    if (!p) return;
    const sharing = !p.meta.s && meta.s;
    p.meta = meta;
    if (meta.s) ensureTile(`${uid}:screen`, uid, "screen"); else { dropTile(`${uid}:screen`); if (spot === `${uid}:screen`) spot = ""; }
    // A new share takes an empty stage. It never takes one somebody chose.
    if (sharing && !spot && holdsKey(uid)) spot = `${uid}:screen`;
    checkScreenCodec();
    paint();
    reconcile();
}

// ---------------------------------------------------------------------- keys

const publishKeys = (uid, reply) => {
    const keys = myKeyPayload();
    if (keys) room.say(uid, { keys, reply: !!reply });
};

async function handKeysTo(uid) {
    const sealed = await sealMediaKeyFor(uid);
    if (sealed) room.say(uid, { seal: sealed });
}

async function handKeys() {
    await Promise.all([...people.keys()].filter(isTrusted).map(handKeysTo));
}

async function onSay(from, m) {
    if (!m || typeof m !== "object" || !people.has(from)) return;
    if (!sealState.ready) { sealPending.push([from, m]); return; }
    if (m.keys) {
        const fp = await notePeer(from, m.keys);
        if (!fp) return;                       // not signed by who it claims
        // They are asking for ours. Always answered: we cannot know whether
        // an earlier copy arrived while they were still starting up.
        if (m.reply) publishKeys(from, false);
        // Accepted on a previous visit. Same fingerprint, same person, so
        // there is nothing to ask a second time.
        if (isTrusted(from)) await handKeysTo(from);
    } else if (m.seal) {
        await takeMediaKey(from, m.seal);
    } else if (m.need === "key") {
        if (isTrusted(from)) await handKeysTo(from);
    } else if (typeof m.want === "string") {
        // How much of our camera and our screen this viewer is using. See
        // applyLayers.
        const ok = (v) => (["a", "b", "c"].includes(v) ? v : "");
        wants.cam.set(from, ok(m.want));
        wants.screen.set(from, ok(m.swant));
        applyLayers("cam");
        applyLayers("screen");
        return;
    } else if (m.nope === "av1") {
        // They have had our AV1 share for a while and cannot get a picture
        // out of it. Whatever the reason, VP8 is the answer.
        screenToVp8("Switched your screen share to the compatible format.", true);
        return;
    } else if (m.dropped) {
        // They revoked us. Stop fetching what we can no longer open; our own
        // acceptance of them stands, so if they accept again it just works.
        forgetKeys(from);
    } else return;
    paint();
    reconcile();
}

let rekeyTimer = 0;
// A new key for everything we send, handed to everybody still accepted, and
// only THEN switched to -- see commitKey in seal.js for why the order matters.
function rekey() {
    clearTimeout(rekeyTimer);
    rekeyTimer = setTimeout(async () => {
        if (!(await rotate())) return;
        await handKeys();
        setTimeout(commitKey, 400);
    }, 50);
}

async function accept(uid) {
    const p = people.get(uid);
    if (!p || !knownPeer(uid)) return;
    await trust(uid, p.name);
    await handKeysTo(uid);
    // Accepting gives them OUR key. Theirs has to be asked for when we are
    // not already holding it -- which is exactly the case after revoking
    // somebody and changing your mind: they never stopped accepting us, so
    // nothing on their side would prompt them to send it again.
    if (!holdsKey(uid)) room.say(uid, { need: "key" });
    toast(`Accepted ${p.name}.`);
    paint();
    reconcile();
}

function revoke(uid) {
    const p = people.get(uid);
    if (!p) return;
    distrust(uid);
    // Told, so their side stops trying to open what it no longer can and
    // shows the truth ("waiting for them to accept you") instead of a fault.
    room.say(uid, { dropped: true });
    rekey();
    if (spot.startsWith(`${uid}:`)) spot = "";
    toast(`${p.name} is revoked. You cannot see or hear each other.`);
    paint();
    reconcile();
}

// How long somebody's frames have been failing to open, in tallies (seconds).
const blockedFor = new Map();
const undecoded = new Map();      // uid -> frames of theirs that never opened
function onTally(report) {
    for (const [uid, t] of Object.entries(report)) {
        if (t.bad) undecoded.set(uid, (undecoded.get(uid) || 0) + t.bad);
        if (t.ok > 0 || t.bad === 0) { blockedFor.delete(uid); continue; }
        const n = (blockedFor.get(uid) || 0) + 1;
        blockedFor.set(uid, n);
        // Two seconds of nothing opening is past any rotation in flight.
        if (n === 2 && noteBlocked(uid)) { room.say(uid, { need: "key" }); paint(); }
        if (n > 2 && n % 5 === 0) room.say(uid, { need: "key" });
    }
}

function openKeys() { $("keys").hidden = false; paintKeys(); }

function paintKeys() {
    const list = $("keys-list");
    list.replaceChildren();
    if (!people.size) list.append(el("p", "note", "Nobody else is here yet."));
    for (const p of people.values()) {
        const row = el("div", "person");
        const who = el("div", "who");
        who.append(el("b", "", p.name));
        const fp = peerFingerprint(p.uid);
        who.append(el("span", "code", fp || "waiting for their code\u2026"));
        const state = el("div", "state");
        row.append(who);
        if (isTrusted(p.uid)) {
            row.classList.add("ok");
            state.textContent = holdsKey(p.uid) ? "You can see and hear each other." : "Waiting for them to accept you.";
            who.append(state);
            const b = el("button", "danger", "Revoke");
            b.addEventListener("click", () => revoke(p.uid));
            row.append(b);
            if (holdsKey(p.uid)) row.append(mixRow(p.uid));
        } else if (fp) {
            const b = el("button", "primary", "Accept");
            b.addEventListener("click", () => accept(p.uid));
            row.append(b);
        }
        list.append(row);
    }
}

// How loud somebody is FOR YOU, and whether you hear them at all. Yours
// alone: they are not told and nobody else is affected. Remembered by their
// code rather than their name, so it follows the person and not a nickname.
const mixOf = (uid) => {
    const fp = peerFingerprint(uid);
    const v = Number(pref(`vol.${fp}`, "100"));
    return { volume: Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 100, hushed: pref(`hush.${fp}`, "") === "1" };
};

function applyMix(uid) {
    const { volume, hushed } = mixOf(uid);
    for (const it of pulls.values()) {
        if (it.uid !== uid || !it.audio) continue;
        it.audio.volume = volume / 100;
        it.audio.muted = hushed;
    }
}

function mixRow(uid) {
    const fp = peerFingerprint(uid);
    const { volume, hushed } = mixOf(uid);
    const row = el("div", "mix");
    const slider = el("input");
    slider.type = "range"; slider.min = "0"; slider.max = "100"; slider.value = String(volume);
    slider.setAttribute("aria-label", "Their volume for you");
    const label = el("span", "", `${volume}%`);
    slider.addEventListener("input", () => {
        setPref(`vol.${fp}`, slider.value);
        label.textContent = `${slider.value}%`;
        applyMix(uid);
    });
    const hush = el("button", hushed ? "danger" : "", hushed ? "Muted for you" : "Mute for me");
    hush.addEventListener("click", () => {
        setPref(`hush.${fp}`, mixOf(uid).hushed ? "" : "1");
        applyMix(uid);
        paintKeys();
    });
    row.append(el("span", "", "Volume"), slider, label, hush);
    return row;
}

async function copyLink() {
    const link = `${location.origin}/${roomName}`;
    try { await navigator.clipboard.writeText(link); toast("Invite link copied."); }
    catch (e) { toast(link, 9000); }      // no clipboard access: show it to copy by hand
}

// --------------------------------------------------------------------- pulls
//
// What we SHOULD be watching is a pure function of the room and our keys.
// reconcile() works that out, compares it with what we ARE watching, and
// closes or opens the difference. It is the only thing that pulls or closes,
// so there is no order of events that can leave a stray track behind.

let reconciling = false, reconcileAgain = false;
const retries = new Map();

function desired() {
    const out = new Map();
    for (const p of people.values()) {
        if (!holdsKey(p.uid) || !p.meta || !p.meta.sid) continue;
        const add = (role, kind, trackName, codec) => {
            if (!trackName) return;
            const key = `${p.uid}:${role}`;
            out.set(key, { key, uid: p.uid, role, kind, sessionId: p.meta.sid, trackName, codec: codec || "" });
        };
        add("mic", "audio", p.meta.a);
        add("saudio", "audio", p.meta.sa);
        // Pictures only while there is somebody to look at them. A tab left
        // in the background keeps its sound and lets its video go.
        if (away) continue;
        add("cam", "video", p.meta.v);
        // An AV1 share from somebody is only fetched if we can open it. They
        // should not be sending one (we told them we cannot), but the room
        // server does not check, and noise is worse than no picture.
        if (p.meta.sc !== "av1" || AV1.recv) add("screen", "video", p.meta.s, p.meta.sc);
    }
    return out;
}

// Everything we are watching, forgotten. Used with sfu.resetSub(), which
// forgets it at the other end.
function dropAllPulls() {
    for (const it of pulls.values()) detach(it);
    pulls.clear();
}

let pullFailures = 0;

async function reconcile() {
    if (!sfu || !sfu.ready) return;
    if (reconciling) { reconcileAgain = true; return; }
    reconciling = true;
    try {
        const want = desired();
        const closing = [];
        for (const [key, it] of pulls) {
            const w = want.get(key);
            if (w && w.trackName === it.trackName && w.sessionId === it.sessionId) continue;
            pulls.delete(key);
            detach(it);
            if (it.mid) closing.push(it.mid);
        }
        if (closing.length) {
            // Nothing left to watch: do not close the last tracks one by one,
            // replace the connection. An emptied connection cannot be pulled
            // on again -- see resetSub().
            if (!pulls.size) await sfu.resetSub();
            else await sfu.unpull(closing);
        }

        const opening = [];
        for (const [key, w] of want) {
            if (pulls.has(key)) continue;
            if (w.kind === "video") w.rid = w.applied = ridFor(`${w.uid}:${w.role}`);
            pulls.set(key, w);
            opening.push(w);
        }
        if (opening.length) {
            const failed = await sfu.pull(opening);
            for (const it of failed) {
                pulls.delete(it.key);
                const n = (retries.get(it.key) || 0) + 1;
                retries.set(it.key, n);
                // Quick at first, then slow and for as long as it takes: a
                // person whose media we never fetch must not stay silent for
                // the rest of the call because a budget ran out.
                setTimeout(reconcile, n <= 8 ? 750 * n : 15000);
            }
            for (const it of opening) if (!failed.includes(it)) retries.delete(it.key);
        }
        pullFailures = 0;
        tellWants();
    } catch (err) {
        // A negotiation went wrong. Whatever state the watch connection is in
        // now, nothing in `pulls` can be trusted to match it -- and leaving
        // entries there is how somebody stays silent for the rest of a call,
        // because they look like they are already being fetched. So: new
        // connection, empty list, and work it out again from the top.
        console.error(err);
        pullFailures++;
        dropAllPulls();
        try { await sfu.resetSub(); } catch (e) { console.error(e); }
        if (pullFailures <= 3) {
            setTimeout(reconcile, 500 * pullFailures);
        } else {
            toast(`Could not receive media: ${err.message}`, 8000);
            // Stop hammering, but do not stop for good.
            setTimeout(() => { pullFailures = 0; reconcile(); }, 15000);
        }
    } finally {
        reconciling = false;
        if (reconcileAgain) { reconcileAgain = false; reconcile(); }
    }
    paint();
}

function onTrack({ key, track }) {
    const it = pulls.get(key);
    if (!it) return;
    it.track = track;
    it.since = performance.now();
    if (it.kind === "audio") {
        const a = it.audio = new Audio();
        a.autoplay = true;
        a.srcObject = new MediaStream([track]);
        $("audio").append(a);
        sendTo(a);
        applyMix(it.uid);
        a.play().catch(() => needGesture());
    }
    paint();
}

function detach(it) {
    if (it.audio) { it.audio.srcObject = null; it.audio.remove(); it.audio = null; }
    it.track = null;
}

// A browser that refused to start sound without a tap gets one.
let gestureAsked = false;
function needGesture() {
    if (gestureAsked) return;
    gestureAsked = true;
    toast("Tap anywhere to turn sound on.", 8000);
    addEventListener("pointerdown", () => {
        gestureAsked = false;
        for (const a of $("audio").querySelectorAll("audio")) a.play().catch(() => {});
    }, { once: true });
}

// ------------------------------------------------------------------- my media

// Noise removal has three settings:
//
//   strong    RNNoise, ours (denoise.js). The browser's own suppression is
//             turned OFF underneath it: two suppressors in a row each take a
//             bite out of the voice, and the second one is working on
//             artifacts left by the first.
//   standard  the browser's suppression, plus its stronger "voice isolation"
//             where it has one.
//   off       neither. For music, or a mic that already cleans itself.
//
// Echo cancellation and automatic gain stay on in all three.
function stopMicCapture() {
    if (mine.micClean) mine.micClean.stop();
    if (mine.micTrack) mine.micTrack.stop();
    mine.micClean = mine.micTrack = null;
}

async function setMic(on) {
    if (!mine.mic) return;
    if (on) {
        const mode = pref("noise", "strong");
        // The new microphone is opened BEFORE the old one is let go. This
        // runs on unmute, but also on a change of device or noise setting
        // while live -- and if that request fails, the person must be left
        // either still talking through the old one or visibly muted, never
        // shown as live with nothing behind it.
        let track;
        try {
            const stream = await capture("audioinput", {
                echoCancellation: true, autoGainControl: true,
                noiseSuppression: mode === "standard",
                voiceIsolation: mode === "standard",
            });
            track = stream.getAudioTracks()[0];
        } catch (err) {
            toast(deviceError("microphone", err));
            if (mine.micTrack && mine.micTrack.readyState === "live") return;   // still on the old one
            return setMic(false);
        }
        const old = { track: mine.micTrack, clean: mine.micClean };
        mine.micTrack = track;
        mine.micClean = null;
        // Unplugged mid-call. Say so and go quiet, rather than looking live
        // while sending nothing.
        track.addEventListener("ended", () => {
            if (mine.micTrack === track && !myMeta.muted) { toast("Your microphone disconnected."); setMic(false); }
        });
        let sending = track;
        if (mode === "strong") {
            mine.micClean = await denoise(track);
            if (mine.micClean) sending = mine.micClean.track;
            else toast("Strong noise removal is not available here; using the microphone as it is.", 6000);
        }
        await mine.mic.sender.replaceTrack(sending);
        if (old.clean) old.clean.stop();
        if (old.track) old.track.stop();
        refreshDevices();            // names appear once the mic has been granted
    } else {
        await mine.mic.sender.replaceTrack(null);
        stopMicCapture();
    }
    myMeta.muted = !on;
    room.meta({ muted: myMeta.muted });
    saveStay();
    paint();
}

async function openCamera() {
    const q = CAMERA[pref("cam", "high")] || CAMERA.high;
    const stream = await capture("videoinput", q.capture);
    const track = stream.getVideoTracks()[0];
    track.addEventListener("ended", () => { if (mine.camTrack === track) setCamera(false); });
    return { track, q };
}

// Capture and publication are two steps, and either can fail or be overtaken:
// the publish can be refused after the camera is already on, the camera can
// be unplugged while the publish is in flight, the button can be pressed
// again. In every one of those the camera must end up OFF, light included,
// unless it is truly being sent.
let camBusy = false, camStop = false;

async function setCamera(on) {
    if (camBusy) { if (!on) camStop = true; return; }
    camBusy = true;
    camStop = false;
    try { await switchCamera(on); } finally { camBusy = false; }
    const dead = !mine.camTrack || mine.camTrack.readyState === "ended";
    if (on && mine.cam && (camStop || dead)) { camStop = false; await setCamera(false); }
}

async function switchCamera(on) {
    if (on === !!mine.cam) return;
    try {
        if (on) {
            let got;
            try { got = await openCamera(); }
            catch (err) { toast(deviceError("camera", err)); return; }
            mine.camTrack = got.track;
            try {
                mine.cam = await sfu.push("video", mine.camTrack, got.q.layers, "maintain-framerate");
            } catch (err) {
                got.track.stop();
                mine.camTrack = null;
                throw err;
            }
            myMeta.v = mine.cam.trackName;
            applyLayers("cam", true);    // start with only what is being watched
            refreshDevices();
        } else {
            const mid = mine.cam.mid;
            mine.cam = null;
            if (mine.camTrack) mine.camTrack.stop();
            mine.camTrack = null;
            myMeta.v = "";
            await sfu.unpush([mid]);
        }
        room.meta({ v: myMeta.v });
    } catch (err) { fatal(err); }
    saveStay();
    paint();
}

async function swapCamera() {
    if (!mine.cam) return;
    let got;
    try { got = await openCamera(); }
    catch (err) { toast(deviceError("camera", err)); return; }
    const old = mine.camTrack;
    mine.camTrack = got.track;
    await mine.cam.sender.replaceTrack(got.track);
    if (old) old.stop();
    paint();
}

// ---------------------------------------------------------------------------
// Which codec a screen share goes out in.
//
// AV1 has coding tools made for screens -- flat colour, repeated glyphs, text
// that moves without changing -- and puts a much cleaner page of code into a
// thin uplink than VP8 can. It is also far heavier to encode, and not every
// browser can decode it. So it is used only when all of this holds:
//
//   - the share is in Sharp mode: 15 frames a second of text is what AV1 is
//     good at and cheap enough to encode. A game at 60 is neither.
//   - this browser can send it, and everybody in the room has said they can
//     open it (meta.av1, which only a build that knows the AV1 frame layout
//     sets -- an older build is treated as unable, correctly).
//   - nothing has gone wrong with it in this tab yet.
//
// And it is given up, for VP8, the moment any of these happens:
//
//   - the SFU refuses the AV1 track                         (Sfu.push)
//   - somebody joins who cannot open it                     (checkScreenCodec)
//   - a viewer reports eight seconds of share and no picture (onSay, "nope")
//   - our encoder cannot keep up for ten seconds straight    (tick)
//
// The last two also turn AV1 off for the rest of this tab's life. It never
// switches back UP mid-share: a share that changes codec every time somebody
// walks in is worse than one that stays on the plain one.
const AV1_OFF = "meetings.av1off";
let av1Off = false;
try { av1Off = sessionStorage.getItem(AV1_OFF) === "1"; } catch (e) { /* fine */ }
let cpuSince = 0;

function screenCodec() {
    if (mine.screenHint !== "detail" || !AV1.send || av1Off || pref("av1", "on") !== "on") return "vp8";
    for (const p of people.values()) if (p.meta && p.meta.sid && !p.meta.av1) return "vp8";
    return "av1";
}

async function publishScreen(codec) {
    const mode = SCREEN[mine.screenHint];
    const degrade = mine.screenHint === "detail" ? "maintain-resolution" : "maintain-framerate";
    // If the SFU turns AV1 down, push answers with VP8 instead and says so.
    mine.screen = await sfu.push("video", mine.screenTrack, mode.layers, degrade, codec);
    codec = mine.screen.codec === "av1" ? "av1" : "vp8";
    mine.screenCodec = codec;
    myMeta.s = mine.screen.trackName;
    myMeta.sc = codec === "av1" ? "av1" : "";
    applyLayers("screen", true);
}

// Move a running share to VP8. Viewers see the track name change and fetch
// the new one; the picture blinks once.
let recoding = false;
async function screenToVp8(why, forGood) {
    if (forGood && !av1Off) {
        av1Off = true;
        try { sessionStorage.setItem(AV1_OFF, "1"); } catch (e) { /* fine */ }
    }
    if (recoding || !mine.screen || mine.screenCodec !== "av1") return;
    recoding = true;
    try {
        const old = mine.screen;
        await publishScreen("vp8");
        room.meta({ s: myMeta.s, sc: myMeta.sc });
        await sfu.unpush([old.mid]);
        if (why) toast(why, 6000);
    } catch (err) { fatal(err); } finally { recoding = false; }
    cpuSince = 0;
    if (mine.screen && (screenStop || screenDead())) { screenStop = false; setScreen(false); }
}

function checkScreenCodec() {
    if (mine.screen && mine.screenCodec === "av1" && screenCodec() !== "av1") screenToVp8("");
}

// Starting a share takes a while: a picker, then a negotiation. In that time
// the person can press the button again, or the browser's own "Stop sharing"
// bar can end the capture. Neither may be lost, or the app ends up showing a
// share that is not there -- so a stop that arrives mid-start is remembered
// and carried out the moment the start finishes.
let screenBusy = false, screenStop = false;
const screenDead = () => !mine.screenTrack || mine.screenTrack.readyState === "ended";

async function setScreen(on) {
    if (screenBusy || recoding) { if (!on) screenStop = true; return; }
    screenBusy = true;
    screenStop = false;
    try { await switchScreen(on); } finally { screenBusy = false; }
    if (on && mine.screen && (screenStop || screenDead())) { screenStop = false; await setScreen(false); }
}

async function switchScreen(on) {
    if (on === !!mine.screen) return;
    try {
        if (on) {
            if (!navigator.mediaDevices.getDisplayMedia) { toast("This browser cannot share a screen."); return; }
            const hint = pref("screen", "motion") === "detail" ? "detail" : "motion";
            const mode = SCREEN[hint];
            let stream;
            try {
                stream = await navigator.mediaDevices.getDisplayMedia({
                    video: { frameRate: { ideal: mode.fps, max: mode.fps } },
                    // The sound of what is being shared, when the browser can
                    // capture it and the person ticks the box. Untouched: it
                    // is a video or a game, not a voice, and every one of
                    // these filters would mangle it. restrictOwnAudio keeps
                    // THIS call's voices out of it where the browser supports
                    // that, so nobody is sent their own voice back.
                    audio: {
                        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
                        suppressLocalAudioPlayback: false, restrictOwnAudio: true,
                    },
                    // Do not offer this call's own tab: sharing it is a hall
                    // of mirrors. Do offer "share this tab instead", so moving
                    // to another tab mid-share does not mean starting over.
                    selfBrowserSurface: "exclude",
                    surfaceSwitching: "include",
                    // Whole-system sound includes everybody in this call, and
                    // sending that back to them is an echo no canceller sees.
                    // A tab's or a window's own sound does not have that
                    // problem, and stays on offer.
                    systemAudio: "exclude",
                });
            } catch (err) {
                if (err && err.name !== "NotAllowedError") toast(deviceError("screen", err));
                return;
            }
            mine.screenTrack = stream.getVideoTracks()[0];
            mine.screenAudioTrack = stream.getAudioTracks()[0] || null;
            // "motion" keeps the frame rate and lets sharpness give; "detail"
            // keeps every pixel and lets the frame rate give.
            try { mine.screenTrack.contentHint = hint; } catch (e) { /* unsupported */ }
            // The browser's own "Stop sharing" bar is where most people stop.
            mine.screenTrack.addEventListener("ended", () => setScreen(false));
            mine.screenHint = hint;
            try { await publishScreen(screenCodec()); } catch (err) {
                // Refused: let go of the capture, or the browser keeps showing
                // "sharing your screen" for a share nobody is getting.
                for (const t of stream.getTracks()) t.stop();
                mine.screenTrack = mine.screenAudioTrack = null;
                throw err;
            }
            if (mine.screenAudioTrack) {
                mine.screenAudio = await sfu.push("audio", mine.screenAudioTrack, [{ maxBitrate: 128_000 }]);
                myMeta.sa = mine.screenAudio.trackName;
            }
            ensureTile("me:screen", me.uid, "screen");
            toast(mine.screenAudioTrack ? "Sharing your screen with its sound."
                : "Sharing your screen. No sound: pick a tab and tick \u201cshare tab audio\u201d to include it.", 6000);
        } else {
            const mids = [mine.screen.mid, mine.screenAudio && mine.screenAudio.mid];
            mine.screen = mine.screenAudio = null;
            for (const t of [mine.screenTrack, mine.screenAudioTrack]) if (t) t.stop();
            mine.screenTrack = mine.screenAudioTrack = null;
            myMeta.s = myMeta.sa = myMeta.sc = "";
            cpuSince = 0;
            dropTile("me:screen");
            if (spot === "me:screen") spot = "";
            await sfu.unpush(mids);
        }
        room.meta({ s: myMeta.s, sa: myMeta.sa, sc: myMeta.sc });
    } catch (err) { fatal(err); }
    paint();
}

function deviceError(what, err) {
    const n = err && err.name;
    if (n === "NotAllowedError" || n === "SecurityError") return `The ${what} is blocked for this site.`;
    if (n === "NotFoundError") return `No ${what} was found.`;
    if (n === "NotReadableError") return `The ${what} is in use by another app.`;
    return `Could not start the ${what}.`;
}

// --------------------------------------------------------------------- tiles

function ensureTile(id, uid, role) {
    if (tiles.has(id)) return tiles.get(id);
    const root = el("button", "tile");
    const video = el("video");
    video.autoplay = true; video.muted = true; video.playsInline = true;
    video.setAttribute("playsinline", "");
    const big = el("div", "big");
    const sub = el("div", "sub");
    const label = el("div", "label");
    const muted = el("div", "muted", "muted");
    root.append(video, big, sub, label, muted);
    const t = { id, uid, role, root, video, big, sub, label, muted, src: null };
    root.addEventListener("click", () => onTileClick(t));
    tiles.set(id, t);
    return t;
}

function dropTile(id) {
    const t = tiles.get(id);
    if (!t) return;
    t.video.srcObject = null;
    t.root.remove();
    tiles.delete(id);
}

function onTileClick(t) {
    const mineTile = t.uid === me.uid;
    if (!mineTile && !holdsKey(t.uid)) { openKeys(); return; }
    spot = spot === t.id ? "" : t.id;
    paint();
}

function setVideo(t, track) {
    if (t.src === track) return;
    t.src = track;
    t.video.srcObject = track ? new MediaStream([track]) : null;
    if (track) t.video.play().catch(() => {});
}

function paintTile(t) {
    const self = t.uid === me.uid;
    const p = self ? { name: me.name, meta: myMeta } : people.get(t.uid);
    if (!p) return;
    const who = self ? `${p.name} (you)` : p.name;
    let track = null, sub = "", locked = false;

    if (self) {
        // Your own share is shown to you as everybody else sees it. Without
        // that there is no way to tell which window you picked, or that the
        // thing you meant to show is the thing on screen.
        track = t.role === "cam" ? mine.camTrack : mine.screenTrack;
        if (t.role === "screen" && !track) sub = "Starting your screen share\u2026";
    } else if (!knownPeer(t.uid)) {
        sub = "Connecting\u2026";
    } else if (!isTrusted(t.uid)) {
        locked = true;
        t.sub.replaceChildren(el("span", "code", peerFingerprint(t.uid)), "Tap to check their code");
    } else if (!holdsKey(t.uid)) {
        sub = "Waiting for them to accept you";
    } else {
        const it = pulls.get(`${t.uid}:${t.role}`);
        track = it ? it.track : null;
        if (isStale(t.uid)) sub = "Lost their key \u2014 asking again";
    }
    if (!locked) t.sub.textContent = sub;
    setVideo(t, track);
    t.root.classList.toggle("has-video", !!track);
    t.root.classList.toggle("locked", locked);
    t.root.classList.toggle("mirror", self && t.role === "cam");
    t.big.textContent = t.role === "screen" ? `${p.name}\u2019s screen` : p.name;
    t.label.textContent = t.role === "screen" ? `${who} \u2014 screen` : who;
    t.label.hidden = !track;
    t.muted.hidden = t.role !== "cam" || p.meta.muted === false;
}

// The biggest 16:9 tile that lets `n` of them fit in a w-by-h box.
function gridTileWidth(n, w, h, gap) {
    let best = 0;
    for (let cols = 1; cols <= n; cols++) {
        const rows = Math.ceil(n / cols);
        let tw = (w - gap * (cols - 1)) / cols;
        let th = tw * 9 / 16;
        if (rows * th + gap * (rows - 1) > h) {
            th = (h - gap * (rows - 1)) / rows;
            tw = th * 16 / 9;
        }
        if (tw > best) best = tw;
    }
    return Math.max(80, Math.floor(best));
}

function paint() {
    if (!me || $("app").hidden) return;
    if (spot && !tiles.has(spot)) spot = "";
    const stage = $("stage"), strip = $("tiles");
    const order = [...tiles.values()].sort((a, b) =>
        (a.role === "screen" ? 0 : 1) - (b.role === "screen" ? 0 : 1));

    stage.hidden = !spot;
    strip.className = spot ? "strip" : "grid";
    for (const t of order) {
        const home = t.id === spot ? stage : strip;
        if (t.root.parentElement !== home) { home.append(t.root); if (t.src) t.video.play().catch(() => {}); }
        t.root.style.width = "";
        paintTile(t);
    }
    if (!spot) {
        const box = strip.getBoundingClientRect();
        const w = gridTileWidth(order.length, box.width - 16, box.height - 16, 8);
        for (const t of order) t.root.style.width = `${w}px`;
    }

    const others = [...people.values()];
    const hint = !others.length ? "Nobody else is here yet."
        : others.some((p) => knownPeer(p.uid) && !isTrusted(p.uid)) ? "Someone is waiting: open People to check their code."
        : "";
    $("hint-text").textContent = hint;
    $("hint-copy").hidden = others.length > 0;
    $("hint").hidden = !hint;

    $("mic").className = myMeta.muted ? "off" : "on";
    $("mic").firstElementChild.textContent = myMeta.muted ? "Unmute" : "Mute";
    $("cam").className = mine.cam ? "on" : "";
    $("screen").className = mine.screen ? "on" : "";
    $("screen").firstElementChild.textContent = mine.screen ? "Stop share" : "Share";
    // An open dialog is part of the picture: a code that arrives while it is
    // up has to appear in it, not on the next time it is opened.
    if (!$("keys").hidden) paintKeys();
    scheduleLayers();
}

// The most a camera tile has any use for, from how tall it is on THIS screen.
// It is a ceiling: the SFU sends less when the connection needs it.
//
// THE TOP LAYER HAS TO BE EARNED. It used to go to any tile over about 500
// pixels tall, which on a large or high-density screen is every tile in a
// small call -- so three people each pulled two full 1080p streams to fill
// tiles a quarter of that size. The thresholds are now roughly what Jitsi
// ships: full resolution only for a tile big enough to show it, which in
// practice means the stage.
//
// Screen density counts, but only up to 1.5. A tile 400 CSS pixels tall on a
// 2x display has 800 physical ones, and a face at half that resolution is not
// visibly softer; a 1080p stream to prove otherwise costs four times as much.
function ridFor(tileId) {
    const t = tiles.get(tileId);
    const screen = tileId.endsWith(":screen");
    if (!t || !t.root.isConnected) return screen ? "b" : "c";
    const px = t.root.clientHeight * Math.min(window.devicePixelRatio || 1, 1.5);
    // A shared screen is read, not glanced at, so it gets its full size
    // sooner than a face does -- and it has no third layer to drop to.
    if (screen) return px >= 450 ? "a" : "b";
    return px >= 700 ? "a" : px >= 300 ? "b" : "c";
}

let layerTimer = 0;
function scheduleLayers() {
    clearTimeout(layerTimer);
    layerTimer = setTimeout(() => {
        for (const it of pulls.values()) {
            if (it.kind !== "video" || !it.mid) continue;
            // rid is what we WANT (and tell the publisher, who has to switch
            // the layer on before anyone can have it); applied is what the
            // SFU has confirmed. A request that fails is asked again, not
            // remembered as done.
            const rid = it.rid = ridFor(`${it.uid}:${it.role}`);
            if (rid === it.applied || it.asking) continue;
            it.asking = true;
            sfu.prefer(it, rid).then((ok) => {
                it.asking = false;
                if (ok) it.applied = rid;
                if (!ok || it.rid !== rid) setTimeout(scheduleLayers, ok ? 0 : 2000);
            });
        }
        tellWants();
    }, 400);
}

// ------------------------------------------------- sending only what is watched
//
// A camera is encoded three times over, and until now all three ran all the
// time -- including full 1080p at 60 frames a second for a room in which
// everybody had that person in a thumbnail. Encoding is most of what a call
// costs a laptop, and most of it was for nobody.
//
// So viewers say what they are using. Each one tells each publisher the best
// layer it has any use for ("a", "b", "c", or "" for none: not watching, or
// the tab is in the background), and a publisher switches off every layer
// above the best one anybody asked for. Layers BELOW it stay on: they are
// cheap, and they are what the SFU falls back to for a viewer whose
// connection dips.
//
// It is a hint about cost, not a permission. Anybody in the room may send
// one, and the worst a false one can do is make us encode a layer we would
// have encoded anyway before this existed.

// What each viewer is using of OUR camera and OUR screen share.
const wants = { cam: new Map(), screen: new Map() };
const told = new Map();           // publisher uid -> what we last told them
let away = false;                 // this tab has been in the background a while

function tellWants() {
    if (!room || !me) return;
    for (const uid of people.keys()) {
        const using = (role, floor) => {
            const it = pulls.get(`${uid}:${role}`);
            return it && it.mid && !away ? it.rid || floor : "";
        };
        const want = using("cam", "c"), swant = using("screen", "b");
        const both = `${want}/${swant}`;
        if (told.get(uid) === both) continue;
        told.set(uid, both);
        room.say(uid, { want, swant });
    }
}

const layerTimers = { cam: 0, screen: 0 };
function applyLayers(role, now) {
    const pushed = mine[role];
    if (!pushed) return;
    let best = "";
    for (const w of wants[role].values()) if (w && (!best || w < best)) best = w;
    // Nobody watching still leaves the smallest layer running, so the first
    // person to look gets a picture at once rather than after a negotiation.
    const smallest = role === "cam" ? "c" : "b";
    if (!best) best = smallest;
    const set = async (floor) => {
        if (mine[role] !== pushed) return;
        try {
            const params = pushed.sender.getParameters();
            let changed = false;
            for (const e of params.encodings) {
                const on = !e.rid || e.rid >= floor;
                if (e.active !== on) { e.active = on; changed = true; }
            }
            if (changed) await pushed.sender.setParameters(params);
        } catch (e) { /* mid-negotiation; the next change applies it */ }
    };
    // Turning a layer ON is immediate: somebody is waiting for it. Turning
    // one OFF waits a few seconds, so a viewer flicking between the grid and
    // the stage does not make our encoder start and stop with every click.
    clearTimeout(layerTimers[role]);
    const live = pushed.sender.getParameters().encodings
        .filter((e) => e.active !== false && e.rid).map((e) => e.rid).sort()[0] || smallest;
    if (now || best <= live) set(best);
    else layerTimers[role] = setTimeout(() => set(best), 3000);
}

// A tab nobody is looking at. Given a few seconds first, because people
// glance at another window constantly and each trip would otherwise cost a
// round of negotiation on the way out and another on the way back.
let awayTimer = 0;
document.addEventListener("visibilitychange", () => {
    clearTimeout(awayTimer);
    if (!document.hidden) {
        if (away) { away = false; reconcile(); }
        return;
    }
    awayTimer = setTimeout(() => {
        if (!document.hidden || !me) return;
        away = true;
        reconcile();
        tellWants();
    }, 5000);
});

// ------------------------------------------------------ levels and statistics
//
// Four times a second the two connections are asked how they are doing, and
// that one reading feeds everything that moves by itself: the ring round
// whoever is talking, your own microphone bar, and the statistics panel.
//
// Levels come from the connection, not from listening to the audio ourselves.
// The browser already measures every stream it decodes, and it does so
// whether or not the page has ever been clicked -- which a listener of our
// own would not, after an automatic reload.

const TICK = 250;
const SPEAKING = 0.02;            // of full scale; above this is somebody talking
const HOLD = 600;                 // ms a ring outlasts the sound, so it does not flicker
const speakingUntil = new Map();  // uid -> time the ring comes off
let before = null;                // the previous reading, for rates
let ticks = 0;
let rates = { up: new Map(), down: new Map() };

function ring(uid, level, now) {
    if (level > SPEAKING) speakingUntil.set(uid, now + HOLD);
    const on = (speakingUntil.get(uid) || 0) > now;
    const id = uid === me.uid ? "me:cam" : `${uid}:cam`;
    const t = tiles.get(id);
    if (t) t.root.classList.toggle("speaking", on);
}

async function tick() {
    if (!sfu || !sfu.ready || document.hidden) return;
    let now;
    try { now = await sfu.stats(); } catch (e) { return; }
    const at = performance.now();
    const byMid = new Map(now.down.map((d) => [d.mid, d]));

    // An AV1 share we have been handed for eight seconds without one frame
    // of it decoding: tell them, once. See screenCodec.
    for (const it of pulls.values()) {
        if (it.role !== "screen" || it.codec !== "av1" || it.noped || !it.track) continue;
        // No stats entry at all means not one packet has arrived, which is
        // the same complaint.
        const d = byMid.get(it.mid);
        if (d && d.decoded > 0) { it.noped = true; continue; }
        if (at - it.since < 8000) continue;
        it.noped = true;
        room.say(it.uid, { nope: "av1" });
    }
    // Our own AV1 encoder, starved of processor for ten seconds straight.
    if (mine.screen && mine.screenCodec === "av1") {
        const starved = now.up.some((u) => u.mid === mine.screen.mid && u.active && u.limit === "cpu");
        if (!starved) cpuSince = 0;
        else if (!cpuSince) cpuSince = at;
        else if (at - cpuSince > 10000) screenToVp8("Your computer was struggling, so the share moved to a lighter format.", true);
    }

    // Who is talking. Screen sound is not somebody talking.
    for (const it of pulls.values()) {
        if (it.role !== "mic") continue;
        const d = byMid.get(it.mid);
        ring(it.uid, d && !mixOf(it.uid).hushed ? d.level : 0, at);
    }
    const sent = mine.micClean ? mine.micClean.track : mine.micTrack;
    const mineNow = sent ? (now.sources.find((x) => x.trackId === sent.id) || {}).level || 0 : 0;
    ring(me.uid, myMeta.muted ? 0 : mineNow, at);

    if (!$("prefs").hidden) {
        $("mic-level").style.width = `${Math.min(100, Math.round(Math.sqrt(mineNow) * 100))}%`;
        $("mic-note").textContent = myMeta.muted ? "Unmute to see your microphone level."
            : "Talk: the bar should move. If it does not, pick another microphone.";
    }

    // Rates once a second, from the difference between two readings.
    if (++ticks % 4 === 0) {
        if (before) {
            const secs = (at - before.at) / 1000;
            const rate = (a, b, key) => new Map(a.map((x) => {
                const was = b.find((y) => y.mid === x.mid && (y.rid || "") === (x.rid || ""));
                return [`${x.mid}:${x.rid || ""}`, was ? Math.max(0, (x[key] - was[key]) * 8 / secs) : 0];
            }));
            rates = { up: rate(now.up, before.now.up, "bytes"), down: rate(now.down, before.now.down, "bytes") };
        }
        before = { now, at };
        if (!$("stats").hidden) paintStats(now);
    }
}

const kbps = (bits) => (bits >= 1e6 ? `${(bits / 1e6).toFixed(1)} Mbps` : `${Math.round(bits / 1e3)} kbps`);
const shape = (x) => (x.w && x.h ? `${x.w}\u00d7${x.h} @ ${Math.round(x.fps || 0)} fps` : "no picture yet");

function paintStats(now) {
    const body = $("stats-body");
    body.replaceChildren();
    const line = (label, value, bad) => {
        const row = el("div", "line");
        row.append(el("span", "", label), el("span", bad ? "bad" : "", value));
        body.append(row);
    };
    const head = (text) => body.append(el("h4", "", text));

    head("Connection");
    line("Round trip", now.rtt == null ? "\u2014" : `${Math.round(now.rtt * 1000)} ms`, now.rtt > 0.3);
    line("Room to send", now.available ? kbps(now.available) : "\u2014");
    line("Version", myVersion.slice(0, 8) || "\u2014");

    head("You are sending");
    const names = { [mine.mic && mine.mic.mid]: "Microphone", [mine.cam && mine.cam.mid]: "Camera",
        [mine.screen && mine.screen.mid]: "Screen", [mine.screenAudio && mine.screenAudio.mid]: "Screen sound" };
    const ups = now.up.filter((u) => names[u.mid]).sort((a, b) => (a.rid || "").localeCompare(b.rid || ""));
    if (!ups.length) line("Nothing", "\u2014");
    for (const u of ups) {
        const r = rates.up.get(`${u.mid}:${u.rid}`) || 0;
        const what = names[u.mid] + (u.kind === "video" && u.codec && u.codec !== "VP8" ? ` (${u.codec})` : "")
            + (u.rid ? ` \u00b7 layer ${u.rid}` : "");
        if (u.kind === "audio") { line(what, myMeta.muted && names[u.mid] === "Microphone" ? "muted" : kbps(r)); continue; }
        const held = u.limit && u.limit !== "none" ? ` \u00b7 held back by ${u.limit}` : "";
        const on = u.w && u.active;
        line(what, on ? `${shape(u)} \u00b7 ${kbps(r)}${held}` : "off: nobody is watching at this size", on && !!held);
    }

    const byMid = new Map(now.down.map((d) => [d.mid, d]));
    for (const p of people.values()) {
        if (!holdsKey(p.uid)) continue;
        head(p.name);
        let any = false;
        for (const [role, label] of [["cam", "Camera"], ["screen", "Screen"], ["mic", "Voice"], ["saudio", "Screen sound"]]) {
            const it = pulls.get(`${p.uid}:${role}`);
            const d = it && byMid.get(it.mid);
            if (!d) continue;
            any = true;
            const r = rates.down.get(`${d.mid}:`) || 0;
            const loss = d.got + d.lost > 0 ? (d.lost / (d.got + d.lost)) * 100 : 0;
            const lossText = loss >= 0.1 ? ` \u00b7 ${loss.toFixed(1)}% lost` : "";
            if (d.kind === "video") {
                line(label, `${shape(d)} \u00b7 ${kbps(r)}${lossText}${d.freezes ? ` \u00b7 ${d.freezes} freezes` : ""}`, loss > 3);
            } else {
                const gaps = d.samples > 0 ? (d.concealed / d.samples) * 100 : 0;
                line(label, `${kbps(r)}${lossText}${gaps >= 0.5 ? ` \u00b7 ${gaps.toFixed(1)}% patched` : ""}`, loss > 3 || gaps > 5);
            }
        }
        if (!any) line("Nothing arriving", "\u2014");
        const lostFrames = undecoded.get(p.uid) || 0;
        if (lostFrames) line("Frames that would not decrypt", String(lostFrames), true);
    }
}

// -------------------------------------------------------------------- devices

async function refreshDevices() {
    await Promise.all([
        fill($("pref-mic"), "audioinput"), fill($("check-mic"), "audioinput"),
        fill($("pref-camdev"), "videoinput"), fill($("check-cam"), "videoinput"),
        fill($("pref-spk"), "audiooutput"),
    ]);
    $("spk-row").hidden = !canPickSpeaker();
}

// ------------------------------------------------------------ before joining
//
// A look at yourself and a bar that moves when you talk, before anybody else
// can see or hear you. Nothing here is sent anywhere: it is your own camera on
// your own screen. It all stops the moment you join, and what you publish in
// the call is started fresh by the call.

let checked = false;              // was the check opened this visit
const check = { cam: null, mic: null, meter: null, timer: 0 };

// Counts every start and stop. A device request can take seconds -- there may
// be a permission prompt up -- and Join can be clicked in the meantime; what
// such a request returns afterwards belongs to nobody and is switched off.
let checkRun = 0;

function stopCheck() {
    checkRun++;
    clearInterval(check.timer);
    if (check.meter) check.meter.stop();
    for (const t of [check.cam, check.mic]) if (t) t.stop();
    check.cam = check.mic = check.meter = null;
    $("check-video").srcObject = null;
}

async function startCheck() {
    stopCheck();
    const run = checkRun;
    const stale = (track) => { if (run === checkRun) return false; track.stop(); return true; };
    checked = true;
    $("check").hidden = false;
    $("check-go").hidden = true;
    try {
        const mic = (await capture("audioinput", { echoCancellation: true, autoGainControl: true, noiseSuppression: true }))
            .getAudioTracks()[0];
        if (stale(mic)) return;
        check.mic = mic;
        check.meter = meter(check.mic);
        check.timer = setInterval(() => {
            $("check-level").style.width = `${Math.round(check.meter.level() * 100)}%`;
        }, 80);
    } catch (err) {
        if (run !== checkRun) return;
        showJoinError(deviceError("microphone", err)); $("join-go").disabled = false;
    }
    try {
        const cam = (await capture("videoinput", { width: { ideal: 1280 }, height: { ideal: 720 } })).getVideoTracks()[0];
        if (stale(cam)) return;
        check.cam = cam;
        $("check-video").srcObject = new MediaStream([check.cam]);
        $("check-none").hidden = true;
    } catch (err) {
        if (run !== checkRun) return;
        $("check-none").hidden = false; $("check-none").textContent = deviceError("camera", err);
    }
    refreshDevices();
}

// --------------------------------------------------------------------- usage
//
// Cloudflare bills on what it SENDS to browsers, past a monthly allowance. So
// each browser measures what it received and tells the Worker, which keeps one
// running total for the month. Shown in Settings; a warning at 80%.
//
// Measured off the transport, not the tracks, so it includes everything on
// the wire and matches what is billed as closely as a client can.

const REPORT_EVERY = 30_000;
let reported = 0;                 // bytes already told to the Worker
let callBytes = 0;                // received in this call
let usage = null;                 // the Worker's last answer
let warned = false;

async function received() {
    if (!sfu || !sfu.ready) return callBytes;
    try { return Math.max(callBytes, await sfu.received()); } catch (e) { return callBytes; }
}

// In the unit that shows it moving. A voice-only minute is a few hundred
// kilobytes, and printed in gigabytes that is "0.00" for an hour -- which reads
// as a meter that is broken rather than a call that is cheap.
const size = (bytes) => {
    if (bytes < 1e3) return `${Math.round(bytes)} B`;
    if (bytes < 1e6) return `${(bytes / 1e3).toFixed(0)} KB`;
    if (bytes < 1e9) return `${(bytes / 1e6).toFixed(1)} MB`;
    const v = bytes / 1e9;
    return `${v < 10 ? v.toFixed(2) : v.toFixed(1)} GB`;
};

function paintUsage() {
    if (!usage) return;
    const share = usage.bytes / usage.freeBytes;
    $("usage-text").textContent = `${size(usage.bytes)} of ${Math.round(usage.freeBytes / 1e9).toLocaleString()} GB free`;
    $("usage-bar").style.width = `${Math.min(100, share * 100).toFixed(1)}%`;
    $("usage-bar").parentElement.className = `bar${share >= 1 ? " over" : share >= 0.8 ? " warn" : ""}`;
    $("usage-note").textContent = (usage.usd > 0
        ? `Past the free allowance: about $${usage.usd.toFixed(2)} so far this month. `
        : "Nothing owed so far. ")
        + `This call: ${size(callBytes)} to you. An estimate counted by the app for ${usage.month}; Cloudflare’s billing page is the real figure.`;
    if (share >= 0.8 && !warned) {
        warned = true;
        toast(share >= 1 ? "The free Cloudflare allowance for this month is used up. Calls now cost $0.05 per GB."
            : "Over 80% of this month’s free Cloudflare allowance is used.", 9000);
    }
}

// One report at a time, and each acknowledges exactly the reading it sent:
// the counter keeps moving while a request is in flight, and crediting
// whatever it says on return would skip the bytes in between.
let reporting = false;
let inFlight = 0;                 // a reading sent and not yet acknowledged

async function reportUsage() {
    if (reporting) return;
    reporting = true;
    try {
        const snapshot = await received();
        callBytes = Math.max(callBytes, snapshot);
        const delta = snapshot - reported;
        if (delta > 0) inFlight = snapshot;
        const res = delta > 0
            ? await fetch("/api/usage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bytes: delta }) })
            : await fetch("/api/usage");
        if (res.ok) { usage = await res.json(); if (delta > 0) reported = snapshot; }
    } catch (e) { /* offline; the next report carries it */ } finally { reporting = false; inFlight = 0; }
    paintUsage();
}

// The last stretch of a call, sent as the tab goes away. A beacon, because a
// normal request is cancelled when the page unloads.
addEventListener("pagehide", () => {
    // Not what a report already on its way is carrying.
    const delta = callBytes - Math.max(reported, inFlight);
    if (delta > 0) {
        reported = callBytes;
        navigator.sendBeacon("/api/usage", new Blob([JSON.stringify({ bytes: delta })], { type: "application/json" }));
    }
});

// ---------------------------------------------------------------- connection

function onConnection(state) {
    const pill = $("pill");
    pill.classList.toggle("ok", state === "connected");
    pill.classList.toggle("bad", state === "failed" || state === "disconnected");
    $("conn-note").textContent = `Connection: ${state} \u00b7 version ${myVersion.slice(0, 8) || "?"}`;
    if (state === "failed") reconnect("The media connection failed.");
}

// WHERE YOU ARE, written down so a reload puts you back there.
//
// Kept in sessionStorage: it belongs to this tab, it survives a reload, and
// it is gone when the tab is closed -- which is exactly the lifetime of "I am
// in this meeting". Any reload at all lands you back in the room as you were,
// muted or not, camera on or not: your own refresh, an update, or a rejoin
// after the connection dropped. Only Leave clears it.
function saveStay() {
    if (!me) return;
    try {
        sessionStorage.setItem(RESUME, JSON.stringify({
            room: roomName, name: me.name, cam: !!mine.cam, mic: !myMeta.muted,
        }));
    } catch (e) { /* private mode: a reload lands on the join form */ }
}

function clearStay() {
    try { sessionStorage.removeItem(RESUME); } catch (e) { /* fine */ }
}

function reloadIntoRoom() {
    saveStay();
    location.reload();
}

// Rejoin from the top. Keys are bound to the session and the server hands out
// a new identity per connection, so there is nothing worth patching in place.
let reconnecting = false;
function reconnect(why) {
    if (reconnecting) return;
    reconnecting = true;
    toast(`${why} Rejoining\u2026`, 10000);
    let tries = [];
    try { tries = JSON.parse(sessionStorage.getItem(`${RESUME}.tries`) || "[]"); } catch (e) { /* fresh */ }
    const now = Date.now();
    tries = tries.filter((t) => now - t < 60_000);
    if (tries.length >= 4) { toast("Could not stay connected. Reload to try again.", 60000); return; }
    tries.push(now);
    try { sessionStorage.setItem(`${RESUME}.tries`, JSON.stringify(tries)); } catch (e) { /* fine */ }
    setTimeout(reloadIntoRoom, 1200);
}

// ------------------------------------------------------------------- updates
//
// A deploy replaces the files and every tab already open keeps running the
// old ones. The person least likely to notice is the one in a call, which is
// usually who the fix was for. So the page asks the Worker which deployment
// it is, once a minute and whenever the tab comes back to the front, and
// reloads into the same room the moment the answer changes -- whatever you
// are doing. You come back as you were: muted or unmuted, camera on or off.
//
// THE ONE THING THAT CANNOT COME BACK is a screen share. A browser will not
// start one without you choosing what to share, so an update ends it and says
// so afterwards.

const VERSION_EVERY = 60_000;
let myVersion = "";

function takeUpdate() {
    if (reconnecting) return;
    if (!me) { location.reload(); return; }          // not in a call: just take it
    reconnecting = true;
    try { if (mine.screen) sessionStorage.setItem(`${RESUME}.shared`, "1"); } catch (e) { /* fine */ }
    toast("Updating to the new version\u2026", 5000);
    setTimeout(reloadIntoRoom, 600);
}

async function checkVersion() {
    if (document.hidden) return;
    try {
        const res = await fetch("/api/version", { cache: "no-store" });
        if (!res.ok) return;
        const { id } = await res.json();
        if (!id) return;
        if (!myVersion) { myVersion = id; return; }
        if (id !== myVersion) takeUpdate();
    } catch (e) { /* offline; asked again in a minute */ }
}

checkVersion();
setInterval(checkVersion, VERSION_EVERY);
document.addEventListener("visibilitychange", checkVersion);

function leave() {
    clearStay();
    if (room) room.leave();
    if (sfu) sfu.stop();
    stopMicCapture();
    for (const t of [mine.camTrack, mine.screenTrack, mine.screenAudioTrack]) if (t) t.stop();
    location.href = "/";
}

// ---------------------------------------------------------------------- wire

$("join-go").addEventListener("click", join);
$("join-room").addEventListener("keydown", (e) => { if (e.key === "Enter") $("join-name").focus(); });
$("join-name").addEventListener("keydown", (e) => { if (e.key === "Enter") join(); });
$("mic").addEventListener("click", () => setMic(myMeta.muted));
$("cam").addEventListener("click", () => setCamera(camBusy ? false : !mine.cam));
// Pressed again while a share is still starting means "never mind".
$("screen").addEventListener("click", () => setScreen(screenBusy ? false : !mine.screen));
$("who").addEventListener("click", openKeys);
$("keys-done").addEventListener("click", () => { $("keys").hidden = true; });
const openPrefs = () => { $("prefs").hidden = false; reportUsage(); refreshDevices(); };
$("settings").addEventListener("click", openPrefs);
// The room name is the way into the numbers: what you send, what you get.
$("pill").addEventListener("click", () => { $("stats").hidden = false; $("stats-body").textContent = "Measuring\u2026"; });
$("stats-done").addEventListener("click", () => { $("stats").hidden = true; });
$("copy-link").addEventListener("click", copyLink);
$("hint-copy").addEventListener("click", copyLink);
$("check-go").addEventListener("click", startCheck);

// Device choices. Each takes effect at once if the thing is in use.
$("pref-mic").addEventListener("change", (e) => { choose("audioinput", e.target.value); if (me && !myMeta.muted) setMic(true); });
$("pref-camdev").addEventListener("change", (e) => { choose("videoinput", e.target.value); swapCamera(); });
$("pref-spk").addEventListener("change", (e) => {
    choose("audiooutput", e.target.value);
    for (const it of pulls.values()) if (it.audio) sendTo(it.audio);
});
$("check-mic").addEventListener("change", (e) => { choose("audioinput", e.target.value); startCheck(); });
$("check-cam").addEventListener("change", (e) => { choose("videoinput", e.target.value); startCheck(); });
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener("devicechange", refreshDevices);
}
$("pref-sounds").value = pref("sounds", "on");
$("pref-sounds").addEventListener("change", (e) => setPref("sounds", e.target.value));
for (const [id, key] of [["start-mic", "start.mic"], ["start-cam", "start.cam"]]) {
    $(id).checked = pref(key, "") === "1";
    $(id).addEventListener("change", (e) => setPref(key, e.target.checked ? "1" : ""));
}
$("prefs-done").addEventListener("click", () => { $("prefs").hidden = true; });
$("leave").addEventListener("click", leave);
for (const id of ["keys", "prefs", "stats"]) {
    $(id).addEventListener("click", (e) => { if (e.target === $(id)) $(id).hidden = true; });
}
addEventListener("keydown", (e) => {
    if (e.key === "Escape") { $("keys").hidden = true; $("prefs").hidden = true; $("stats").hidden = true; }
});
$("pref-cam").value = pref("cam", "high");
$("pref-screen").value = pref("screen", "motion");
$("pref-av1").value = pref("av1", "on");
$("pref-av1").addEventListener("change", (e) => setPref("av1", e.target.value));
$("pref-noise").value = pref("noise", "strong");
// Takes effect at once: if the mic is live, it is restarted with the new mode.
$("pref-noise").addEventListener("change", (e) => {
    setPref("noise", e.target.value);
    if (me && !myMeta.muted) setMic(true);
});
$("pref-cam").addEventListener("change", (e) => setPref("cam", e.target.value));
$("pref-screen").addEventListener("change", (e) => setPref("screen", e.target.value));
addEventListener("resize", () => paint());

// A tab that was in a meeting goes straight back into it. Only if the address
// still names that meeting: somebody who typed a different room into this tab
// meant to go there, not back.
let resume = null;
try { resume = JSON.parse(sessionStorage.getItem(RESUME) || "null"); } catch (e) { /* private mode */ }

let fromPath = "";
try { fromPath = decodeURIComponent(location.pathname.slice(1)); } catch (e) { /* not a room */ }
fromPath = cleanRoom(fromPath);
if (resume && !(resume.room && resume.name && (!fromPath || fromPath === resume.room))) {
    resume = null;
    clearStay();
}

$("join-room").value = (resume && resume.room) || fromPath;
$("join-name").value = (resume && resume.name) || pref("name", "");
if (resume) join();
else ($("join-room").value ? $("join-name") : $("join-room")).focus();

// For the console and the tests: what this tab is sending and watching.
globalThis.meetingsDebug = () => {
    const layers = (x) => (x ? x.sender.getParameters().encodings.map((e) => [e.rid, e.active !== false, e.maxFramerate]) : null);
    return {
        layers: layers(mine.cam),
        screenLayers: layers(mine.screen),
        wants: { cam: Object.fromEntries(wants.cam), screen: Object.fromEntries(wants.screen) },
        told: Object.fromEntries(told),
        away,
        mic: { muted: myMeta.muted, live: !!(mine.mic && mine.mic.sender.track && mine.mic.sender.track.readyState === "live") },
        sharing: !!mine.screen, sharedAs: myMeta.s,
        screenCodec: mine.screen ? mine.screenCodec : "",
        av1: { ...AV1, off: av1Off },
        pulls: [...pulls.values()].map((it) => [it.key, it.rid || "", !!it.track, it.codec || ""]),
    };
};
