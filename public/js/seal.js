// End-to-end encryption: identities, trust, and the key the media is sealed
// with.
//
// Ported from the WebSocket app (v2) rather than reinvented, which was itself
// ported from v1. The design was right and the reasons
// are worth keeping in front of whoever reads this next.
//
// THE TWO KEYS, AND WHY THERE ARE TWO
//
// The identity pair is ECDSA, long-lived, and kept in IndexedDB with a private
// half the browser will not export. Its fingerprint is what people read to
// each other, and accepting somebody is accepting that fingerprint.
//
// The session pair is ECDH, made fresh on every page load and never written
// down anywhere. Media keys are sealed with a secret derived from two session
// keys, so once a session ends its secrets cannot be recovered from anything
// that survives it: recording today's traffic and stealing the identity key
// tomorrow yields nothing, because the identity key never touched the media.
//
// The session key is signed by the identity key, which is what stops the
// server substituting a session key of its own. A signature it cannot forge
// means it can only substitute a whole identity -- and that changes the
// fingerprint, which is the thing a person is being asked to check.
//
// WHAT NONE OF THIS FIXES
//
// This page is served by the same machine it is hiding the media from. A
// compromised server can serve a build that mails the keys home. That is not a
// gap in the scheme, it is the limit of doing cryptography in a web page, and
// no amount of work here closes it.

// WHERE THE FRAMES ARE SEALED NOW
//
// In the WebSocket app this file also sealed every frame, on the main thread,
// because the frames passed through it on their way to our own socket. Media
// now travels on a real peer connection, where the only place a frame can be
// touched is an encoded transform running in a worker. So the sealing moved to
// e2ee-worker.js and this file kept the part that is about PEOPLE: who we are,
// who we have accepted, and which raw keys the worker should be holding.
//
// The worker is told through a sink, set once by whoever owns the worker:
//
//   mine(raw, kid)       our own base key, for everything we send
//   peer(uid, kid, raw)  a key somebody we accepted gave us
//   drop(uid)            forget everything of theirs
let sink = { mine() {}, peer() {}, drop() {} };
export function setKeySink(s) { sink = { ...sink, ...s }; }

const EMPTY = new Uint8Array(0);

const IDB_NAME = "meetings-keys";
const IDB_STORE = "identity";
const TRUST_STORE = "meetings.trusted.v2";

const SIGN_ALG = { name: "ECDSA", namedCurve: "P-256" };
const SIGN_PARAMS = { name: "ECDSA", hash: "SHA-256" };
const ECDH_ALG = { name: "ECDH", namedCurve: "P-256" };

export const sealState = {
    ready: false,
    fp: "",                      // our own fingerprint, to read out loud
    error: "",                   // set when the machinery could not start
    opened: 0,                   // sealed frames we could read
    blocked: 0,                  // sealed frames we could not
    replayed: 0,                 // frames that opened but were not new
    stored: false,               // will this identity still be ours next visit
};

// Whether our own frames go out sealed. There is no other kind.
//
// This used to turn on only once somebody had been accepted, so a room that
// had not got round to it yet ran in the clear. That is a switch, and a
// switch has an off position somebody will end up sitting in without knowing
// it. Sealing is now simply whether the machinery started: if it did,
// everything leaving this client is encrypted, to nobody in particular until
// somebody is accepted. If it did not, nothing leaves at all -- see ship().
Object.defineProperty(sealState, "sealing", {
    get: () => sealState.ready,
    enumerable: true,
});

let identity = null;             // { priv, pubJwk, fp } -- kept across visits
let session = null;              // { priv, pubJwk, sig } -- this page load only
let room = "";                   // the meeting the server admitted us to

const peers = new Map();         // uid -> { idJwk, ephJwk, fp, ecdh }
// Keyed by uid, then by epoch, rather than by a joined string.
//
// It used to be one flat map of `${uid}:${epoch}` scanned with startsWith,
// and uids come from the server. A uid of "a:1" makes "a:1:2" start with
// "a:" AND with "a:1:", so the server could choose names that alias each
// other's keys and decide whose entries a distrust or a prune reaches. A map
// of maps has no such namespace to play in.
// uid -> Map(kid -> the SFrame context derived from their base key at that
// kid). Derived once when a key arrives rather than per frame: it is three
// WebCrypto calls and the answer never changes.
const inbound = new Map();

const keysFor = (uid) => inbound.get(uid);
const dropKeys = (uid) => inbound.delete(uid);
let trusted = new Map();         // fingerprint -> { name, at }
// OUR BASE KEY IS RAW BYTES NOW, not a CryptoKey.
//
// SFrame derives its AEAD key and its salt from key MATERIAL via HKDF, so the
// thing we generate, wrap and hand out has to be bytes. It also makes the
// handout simpler: sealMediaKeyFor used to exportKey() before wrapping, and
// there is nothing to export from a byte array.
let mediaKey = null;             // Uint8Array, the SFrame base key
let epoch = 0;


const enc = new TextEncoder();
const dec = new TextDecoder();

const b64 = (bytes) => {
    let out = "";
    for (const b of new Uint8Array(bytes)) out += String.fromCharCode(b);
    return btoa(out);
};

const unb64 = (text) => {
    const raw = atob(text);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
};

// IndexedDB rather than localStorage because it can hold a CryptoKey itself
// rather than a copy of the bytes. An unextractable key put in here comes back
// out still unextractable, which is the whole reason for using it.
// Storage that does not answer must not be able to stop the meeting being
// encrypted.
//
// IndexedDB has a third outcome besides success and error, and it is the one
// that hurts: `blocked`, fired when something else is holding the database
// against an upgrade or a delete. While that lasts, NEITHER onsuccess nor
// onerror fires. Without a handler the promise simply never settles, the
// await in startSeal never returns, and the client sits there not ready, with
// no error to show and nothing to say -- silently unencrypted for the whole
// call. Caught live: clearing site data with the app open did exactly that.
//
// The same shape turns up wherever storage is refused rather than broken --
// private windows, partitioned contexts, a profile out of quota. So every
// wait here is bounded, and running out of patience is not fatal: the
// identity is made in memory instead and this session is encrypted anyway.
// What is lost is only that the fingerprint is new next time, which is worth
// saying out loud and is not worth failing over.
const IDB_WAIT = 2500;

const bounded = (make) => new Promise((resolve, reject) => {
    let done = false;
    const end = (fn) => (v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
    const timer = setTimeout(() => end(reject)(new Error("storage did not answer")), IDB_WAIT);
    try { make(end(resolve), end(reject)); } catch (e) { end(reject)(e); }
});

function idb() {
    return bounded((resolve, reject) => {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error("storage busy"));
    });
}

const idbGet = (key) => idb().then((db) => bounded((resolve, reject) => {
    const req = db.transaction(IDB_STORE, "readonly").objectStore(IDB_STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
}));

const idbPut = (key, value) => idb().then((db) => bounded((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
}));

// Only the parts of the JWK that are the key itself. Anything else in there is
// metadata, and letting it into the fingerprint would make the same key
// fingerprint differently depending on who exported it.
const keyBytes = (jwk) => enc.encode(JSON.stringify([jwk.crv, jwk.kty, jwk.x, jwk.y]));

// Short enough to read out loud, long enough that nobody is producing a second
// key with the same one between two people noticing.
async function fingerprint(jwk) {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", keyBytes(jwk)));
    return [...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0"))
        .join("").toUpperCase().match(/.{4}/g).join(" ");
}

function loadTrusted() {
    try {
        trusted = new Map(Object.entries(JSON.parse(localStorage.getItem(TRUST_STORE) || "{}")));
    } catch (e) { trusted = new Map(); }
}

// Applied to whatever is on disk NOW, not written back wholesale.
//
// This used to serialise this tab's whole in-memory map over the key. Two tabs
// in the same browser share that storage, so the second one to write put back
// its own stale copy -- and a revocation made in one tab was silently undone
// by the other, which is the one direction this must never fail in.
function saveTrusted(fp, entry) {
    // Apply to OUR map first, then merge whatever else is on disk into it.
    // loadTrusted() used to run first and REPLACE the map -- so on a browser
    // that refuses storage it read back an empty one, and accepting a second
    // person quietly forgot the first.
    if (entry) trusted.set(fp, entry); else trusted.delete(fp);
    const mine = new Map(trusted);
    loadTrusted();
    for (const [k, v] of mine) trusted.set(k, v);
    if (!entry) trusted.delete(fp);
    try {
        localStorage.setItem(TRUST_STORE, JSON.stringify(Object.fromEntries(trusted)));
    } catch (e) { /* private mode: trust lasts as long as the tab does */ }
}

// Kept across visits on purpose. A key that changed every time would make
// every reconnect look like a new person and train everyone to accept without
// reading, which is the one failure this whole mechanism has.
async function loadIdentity() {
    let stored = null;
    try { stored = await idbGet("self"); } catch (e) { /* fall through */ }
    if (stored && stored.priv && stored.pubJwk) {
        sealState.stored = true;
        return { priv: stored.priv, pubJwk: stored.pubJwk, fp: await fingerprint(stored.pubJwk) };
    }
    // extractable: false applies to the private half. The public half stays
    // exportable either way, and that is what gets published.
    const pair = await crypto.subtle.generateKey(SIGN_ALG, false, ["sign", "verify"]);
    const pubJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    // Whether this survives matters to somebody: an identity that cannot be
    // written is a new code every visit, so everyone who accepted you has to
    // do it again and nothing on screen would explain why.
    try {
        await idbPut("self", { priv: pair.privateKey, pubJwk });
        sealState.stored = true;
    } catch (e) { sealState.stored = false; }
    return { priv: pair.privateKey, pubJwk, fp: await fingerprint(pubJwk) };
}

// Bound to the meeting, so a signed key lifted from one room is not a signed
// key for another.
const ephBytes = (jwk, meeting) =>
    enc.encode(JSON.stringify(["meetings-session-v2", meeting, jwk.crv, jwk.x, jwk.y]));

async function newSession() {
    const pair = await crypto.subtle.generateKey(ECDH_ALG, false, ["deriveKey", "deriveBits"]);
    const pubJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const sig = await crypto.subtle.sign(SIGN_PARAMS, identity.priv, ephBytes(pubJwk, room));
    return { priv: pair.privateKey, pubJwk, sig: b64(sig) };
}

// Start, or say why not. A client whose crypto will not start sends unsealed
// rather than sending nothing -- the meeting still works and the state is said
// out loud instead of being left to be discovered.
export async function startSeal(meeting) {
    // A rebuild is not a running seal. Reconnecting throws away every key and
    // makes new ones, and for as long as that takes this client has nothing
    // to seal with -- so it says so, and ship() sends nothing rather than
    // sealing with a key that is halfway out of the door.
    sealState.ready = false;
    room = meeting || "";
    loadTrusted();
    // Anything keyed by a uid is stale the moment we reconnect, because the
    // server hands out new ones. Left in place it is not merely useless: a
    // recycled uid would inherit a stranger's entry and be treated as a peer
    // whose keys we never actually saw.
    peers.clear();
    inbound.clear();
    pending.clear();
    stale.clear();
    misses.clear();
    sealState.stored = false;
    try {
        identity = await loadIdentity();
        session = await newSession();
        mediaKey = crypto.getRandomValues(new Uint8Array(32));
        epoch = 1;
        sink.mine(mediaKey, epoch);
        sealState.fp = identity.fp;
        sealState.ready = true;
        sealState.error = "";
        return true;
    } catch (e) {
        sealState.ready = false;
        sealState.error = `encryption unavailable: ${e && e.name ? e.name : e}`;
        return false;
    }
}

export const myKeyPayload = () => (sealState.ready
    ? { id: identity.pubJwk, eph: session.pubJwk, sig: session.sig }
    : null);

// A session key not signed by the identity being claimed is not that person's
// key, whatever the server says. Rejected outright rather than shown as
// something to accept: there is nothing here a human could usefully check.
async function verifyPayload(p) {
    if (!p || !p.id || !p.eph || !p.sig) return false;
    try {
        const verifier = await crypto.subtle.importKey("jwk", p.id, SIGN_ALG, true, ["verify"]);
        return await crypto.subtle.verify(SIGN_PARAMS, verifier, unb64(p.sig),
            ephBytes(p.eph, room));
    } catch (e) { return false; }
}

// Somebody published their keys. Returns their fingerprint if it verified, so
// the caller can show it, or null if it did not.
export async function notePeer(uid, payload) {
    if (!sealState.ready) return null;
    if (!(await verifyPayload(payload))) return null;
    const fp = await fingerprint(payload.id);
    // A uid belongs to one identity for as long as that connection lasts.
    // The server chooses which uid a message claims to come from, so without
    // this it could publish a SECOND, different identity for somebody already
    // accepted -- and the new one would walk into the trust, the media keys
    // and the padlock that the first one earned. A person who changes their
    // key gets a new uid, so refusing this costs nothing real.
    const had = peers.get(uid);
    if (had && had.fp !== fp) return null;
    peers.set(uid, { idJwk: payload.id, ephJwk: payload.eph, fp, ecdh: null });
    await tryPending(uid);       // their key may already be here, waiting for this
    return fp;
}

// Everyone whose published keys we have verified.
//
// NOT the same as the room's member list, and that difference is a bug that
// actually happened: a joining member's key publish can overtake the server's
// own "so-and-so joined", so handing out media keys by walking the roster
// skipped the one person who had just asked for one -- and they sat watching
// a frozen picture of somebody who believed they had sent it.
export const peerUids = () => [...peers.keys()];

export const peerFingerprint = (uid) => (peers.get(uid) || {}).fp || "";
export const isTrusted = (uid) => {
    const p = peers.get(uid);
    return !!(p && trusted.has(p.fp));
};
export const knownPeer = (uid) => peers.has(uid);

// The secret between this client and one other, for this session only, used to
// seal media keys. Never used on the media itself: that would mean one
// ciphertext per recipient and an upload that grows with the room.
// The secret between this client and one other, for this session only, used
// to wrap media keys. Never used on the media itself: that would mean one
// ciphertext per recipient and an upload that grows with the room.
//
// THROUGH A KDF, AND WITH A DIRECTION.
//
// deriveKey straight from ECDH to AES-GCM was the shape v1 used and it has
// two problems. The raw shared secret is a curve point, not uniform key
// material, which is what a KDF is for. And it is IDENTICAL in both
// directions -- ECDH(a, B) and ECDH(b, A) are the same number -- so a key
// message A sealed FOR B opens with the key B would use to seal for A, and
// the relay can simply hand A its own message back and watch it accept it.
//
// The info string names the direction as SENDER then RECIPIENT, which both
// ends can write down identically without being told who is who: the one
// sealing puts itself first, the one opening puts the peer first, and they
// agree. A message reflected back at its own sender is then opened against
// [peer, me] when it was sealed under [me, peer] -- a different key, so it
// does not open. The room is in there too, so a secret derived in one
// meeting is useless in another.
async function sharedKey(uid, fromMe) {
    const p = peers.get(uid);
    if (!p || !session || !identity) return null;
    if (!p.ecdh) p.ecdh = await crypto.subtle.importKey("jwk", p.ephJwk, ECDH_ALG, true, []);
    const bits = await crypto.subtle.deriveBits(
        { name: "ECDH", public: p.ecdh }, session.priv, 256);
    const seed = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
    const from = fromMe ? identity.fp : p.fp;
    const to = fromMe ? p.fp : identity.fp;
    const info = enc.encode(JSON.stringify(["meetings-wrap-v2", room, from, to]));
    return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info },
        seed, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}



// Sealed to one person at a time, because the whole point is that who gets it
// is a decision rather than a side effect of being in the room.
export async function sealMediaKeyFor(uid) {
    if (!sealState.ready || !mediaKey || !isTrusted(uid)) return null;
    // Sampled together, before the awaits, for the same reason seal() does:
    // a rotation landing in the middle of this would label the OLD key with
    // the NEW epoch, and the recipient would file it under an epoch it does
    // not open -- every frame after that unreadable, with a key in hand.
    const raw = mediaKey, era = epoch;
    const wrap = await sharedKey(uid, true);
    if (!wrap) return null;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const wrapped = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: new Uint8Array([era & 0xff]) }, wrap, raw);
    return { epoch: era, iv: b64(iv), wrapped: b64(wrapped) };
}

// A key that arrives is used, even from somebody we have not accepted.
//
// It used to be refused until we had accepted them back, which sounds
// careful and is actually the opposite. Measured: the moment ONE person in a
// room accepted ONE other, everybody else's picture of them went black, with
// a padlock as the only clue and nothing they could do about it. Turning on
// encryption broke the meeting for everyone who had not yet reciprocated.
//
// And it bought nothing. Accepting is a decision about who may read what you
// SEND -- a sender picks its recipients, which is the only decision the
// cryptography here actually implements. Refusing to open a stream you were
// happily watching in the clear a second ago does not authenticate anything;
// the key still had to be signed by the identity it claims, which is checked
// in notePeer and is not waived by any of this.
// Two things have to be true before somebody's key is any use: we must know
// who they are, and we must have accepted them. Neither is guaranteed to
// happen before the key turns up -- their identity travels in a separate
// message with no promised order, and accepting is a person deciding, which
// can be an hour later. A key that is no use YET is kept, never dropped: they
// have already sent it and they have no reason to ever send it again.
export async function takeMediaKey(uid, msg) {
    if (!sealState.ready || !msg) return false;
    pending.set(uid, msg);
    return tryPending(uid);
}

const pending = new Map();       // uid -> a key waiting for one of those facts

async function tryPending(uid) {
    const msg = pending.get(uid);
    if (!msg || !peers.has(uid) || !isTrusted(uid)) return false;
    pending.delete(uid);
    return openMediaKey(uid, msg);
}

async function openMediaKey(uid, msg) {
    try {
        // Sealed by THEM for US, so the direction is theirs. A key we sealed
        // cannot be handed back and opened: it would be the other direction.
        const wrap = await sharedKey(uid, false);
        if (!wrap) return false;
        // The epoch is bound in, so the relay cannot file a valid key under
        // the wrong epoch and make every frame after it unreadable.
        const era = new Uint8Array([msg.epoch & 0xff]);
        const raw = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: unb64(msg.iv), additionalData: era },
            wrap, unb64(msg.wrapped));
        // Derived once, here, rather than on every frame. kid is the epoch:
        // SFrame folds the key id into the derivation, so a key and the
        // identifier it is filed under cannot drift apart.
        const at = msg.epoch & 0xff;
        const bytes = new Uint8Array(raw);
        let mine = keysFor(uid);
        if (!mine) { mine = new Map(); inbound.set(uid, mine); }
        mine.set(at, true);
        for (const n of [...mine.keys()]) if (((at - n) & 0xff) > 1) mine.delete(n);
        sink.peer(uid, at, bytes);
        stale.delete(uid);
        misses.delete(uid);
        return true;
    } catch (e) { return false; }
}

export async function trust(uid, name) {
    const p = peers.get(uid);
    if (!p) return false;
    saveTrusted(p.fp, { name: name || "", at: Date.now() });
    await tryPending(uid);       // the key they sent while we were deciding
    return true;
}

// Revoking somebody cuts the link in both directions, because that is what
// the word means to the person doing it. They stop being able to read us --
// the caller rotates, so everything from there is closed to them -- and we
// stop being able to read them, here: the keys we hold for them are thrown
// away and any that arrive later are not used.
//
// Half of it would be worse than neither. Somebody who revokes a person and
// then keeps hearing their voice has been told the app did something it did
// not do.
export function distrust(uid) {
    const p = peers.get(uid);
    if (!p) return false;
    saveTrusted(p.fp, null);
    pending.delete(uid);
    stale.delete(uid);
    misses.delete(uid);
    dropKeys(uid);
    sink.drop(uid);
    return true;
}

// Whether we can open what they are sending RIGHT NOW.
//
// Holding a key is not the same thing, and the difference is exactly what
// being revoked looks like from the other side. Somebody who rotates away
// from us leaves us holding the key to an epoch they have stopped using: the
// frames stop opening, and a check that only asked "is there a key here"
// would go on answering yes forever -- a frozen face behind a padlock that
// says everything is fine, which is the single worst thing this screen can
// say.
//
// So the last word belongs to the frames. `stale` is set when one arrives
// under an epoch we have no key for, which is the structural failure that
// means they rotated without us, and cleared whenever a key arrives, which
// is the only way back in.
const stale = new Set();           // uid -> their frames stopped opening

// Consecutive frames from somebody that found no key. Reset by anything that
// proves the link is alive again -- a frame that opens, or a key arriving.
const misses = new Map();

const hasKey = (uid) => (keysFor(uid)?.size || 0) > 0;

export const canRead = (uid) => isTrusted(uid) && !stale.has(uid) && hasKey(uid);

// Accepted and holding a key of theirs -- worth pulling their tracks for, even
// if the newest frames are under a key still on its way.
export const holdsKey = (uid) => isTrusted(uid) && hasKey(uid);

// Whether their frames stopped opening, as opposed to never having started.
// The caller uses it to ask them once for a fresh key rather than waiting for
// a frame that -- having just unsubscribed from them -- will never come.
export const isStale = (uid) => stale.has(uid);


// Somebody declined or left. They keep whatever they already decoded -- that
// is not recoverable -- but a new key means they decode nothing from here on.
export async function rotate() {
    if (!sealState.ready) return false;
    mediaKey = crypto.getRandomValues(new Uint8Array(32));
    epoch = (epoch + 1) & 0xff;
    return true;
}

// Start SENDING under the key rotate() made. Separate from rotate() so the
// caller can hand the new key to everybody who should have it first: switch
// at once and every listener drops frames until their copy arrives, which on
// video is a freeze until the next keyframe. The person being cut off never
// gets a copy, so waiting a moment costs nothing against them.
export function commitKey() {
    if (sealState.ready && mediaKey) sink.mine(mediaKey, epoch);
}

// The worker saw frames from somebody arrive under a key we do not hold. Once
// is a rotation in flight; a run of them means their key never reached us,
// and the answer is to ask again.
export function noteBlocked(uid) {
    if (!isTrusted(uid)) return false;
    const was = stale.has(uid);
    stale.add(uid);
    return !was;
}

export function forgetPeer(uid) {
    peers.delete(uid);
    pending.delete(uid);
    stale.delete(uid);
    misses.delete(uid);
    dropKeys(uid);
    sink.drop(uid);
}

// Whether anything we send is actually sealed. Nobody trusted means nobody can
// open it, and sending ciphertext to a room that cannot read it is worse than
// sending plaintext: it looks like it is working.
// They have stopped sharing their key with us (they revoked us, and said so).
// Our acceptance of THEM is untouched -- that is our decision and it has not
// changed -- but the keys of theirs we hold are now useless, and holding on to
// them would leave us fetching media we can no longer open.
export function forgetKeys(uid) {
    pending.delete(uid);
    stale.delete(uid);
    misses.delete(uid);
    dropKeys(uid);
    sink.drop(uid);
}

export const anyoneTrusted = () => [...peers.keys()].some(isTrusted);
