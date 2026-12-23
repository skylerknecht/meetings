// SFrame, RFC 9605.
//
// This app already had a per-frame encrypted container: seal() wrote
//
//     [epoch (1 byte)][random nonce (12)][AES-GCM ciphertext]
//
// which is SFrame's exact job -- authenticated encryption of one media frame,
// carrying the key identifier alongside it, designed to survive a relay that
// must forward the frame without being able to read it. We invented a near
// copy of a published RFC without knowing it existed.
//
// TWO THINGS IT DOES BETTER, and they are the reason to switch rather than a
// matter of taste:
//
//   The nonce is DERIVED, not drawn. Ours called crypto.getRandomValues() for
//   twelve fresh bytes on every frame -- roughly four hundred calls a second
//   in a small call -- and leaned on 96 bits of randomness never colliding.
//   SFrame XORs a per-key salt with a counter, which cannot collide while the
//   counter does not repeat, costs nothing, and is twelve fewer bytes on the
//   wire per frame.
//
//   The key is DERIVED from the key id. The same base key with a different
//   KID gives a different AEAD key, so the identifier and the key cannot
//   drift apart the way a lookup table and its index can.
//
// The header is variable length: one config byte, then as many bytes of KID
// and CTR as each actually needs. Small values live inside the config byte
// itself, so the common case is a SINGLE byte where ours always spent
// thirteen.
//
// Nothing here is invented. Every constant, label and rule below is from RFC
// 9605, and tests/sframe.test.mjs checks this file against the working
// group's own 289 header vectors and their full encryption vector, including
// the intermediate secret, key, salt and nonce -- because a round trip proves
// only that this file agrees with itself, which is exactly the mistake that
// would leave the room unable to read each other.

// Cipher suite 4, AES_128_GCM_SHA256_128: Nk 16, Nn 12, Nt 16.
// The only one we use -- WebCrypto gives us AES-GCM and SHA-256 natively, and
// the CTR+HMAC suites exist for platforms that do not.
export const SUITE = 4;
export const NK = 16;        // key bytes
export const NN = 12;        // nonce bytes

const enc = new TextEncoder();
const KEY_LABEL = enc.encode("SFrame 1.0 Secret key ");
const SALT_LABEL = enc.encode("SFrame 1.0 Secret salt ");

// ------------------------------------------------------------- the header
//
//   0 1 2 3 4 5 6 7
//   X K K K Y C C C
//
// X set means the KID did not fit in three bits, and K is then its LENGTH
// minus one, with the bytes following the config byte. Y and C say the same
// about the counter. So a three-bit field expresses one to eight bytes, and
// the four shapes are:
//
//   KID < 8, CTR < 8    0 KID 0 CTR
//   KID < 8, CTR >= 8   0 KID 1 CLEN            CTR...
//   KID >= 8, CTR < 8   1 KLEN 0 CTR   KID...
//   KID >= 8, CTR >= 8  1 KLEN 1 CLEN  KID...   CTR...
//
// KID first, then CTR, when both are extended.

// KID and CTR ARE UP TO EIGHT BYTES, which a JavaScript number cannot hold.
//
// Numbers are exact to 2^53 and the spec allows 2^64, so a third of the
// working group's own header vectors -- 93 of 289 -- do not survive being
// read as a number. They do not round-trip, they round: 2^56-1 comes back as
// 72057594037927940, four more than it is, and a test comparing against that
// checks the wrong value while looking perfectly healthy.
//
// So the arithmetic here is BigInt throughout, and the boundary takes a
// number, a bigint or a string. decodeHeader gives a number back when the
// value is exactly representable and a bigint when it is not -- this app's
// own counters are far below the line and always come back as numbers, but a
// module that quietly truncated a legal header would be wrong, and wrong in
// the direction nobody would notice.
const big = (n) => (typeof n === "bigint" ? n : BigInt(n));
const small = (v) => (v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v);

// Big-endian, in as few bytes as the value needs -- and never zero bytes, so
// a value of 0 still takes one byte in extended form.
function beBytes(v) {
    const out = [];
    do { out.unshift(Number(v & 0xffn)); v >>= 8n; } while (v > 0n);
    return out;
}

export function encodeHeader(kidIn, ctrIn) {
    const kid = big(kidIn), ctr = big(ctrIn);
    const kBig = kid >= 8n, cBig = ctr >= 8n;
    const kb = kBig ? beBytes(kid) : [];
    const cb = cBig ? beBytes(ctr) : [];
    const cfg = ((kBig ? 0x80 : 0) | ((kBig ? kb.length - 1 : Number(kid)) << 4)
                 | (cBig ? 0x08 : 0) | (cBig ? cb.length - 1 : Number(ctr)));
    return Uint8Array.from([cfg, ...kb, ...cb]);
}

// Returns { kid, ctr, size } or null. `size` is how many bytes the header
// took, which the caller needs to find the ciphertext behind it.
export function decodeHeader(buf) {
    if (!buf || buf.length < 1) return null;
    const cfg = buf[0];
    const kBig = !!(cfg & 0x80), cBig = !!(cfg & 0x08);
    const kLen = kBig ? ((cfg >> 4) & 0x07) + 1 : 0;
    const cLen = cBig ? (cfg & 0x07) + 1 : 0;
    const size = 1 + kLen + cLen;
    if (buf.length < size) return null;
    let at = 1;
    const read = (n) => {
        let v = 0n;
        for (let i = 0; i < n; i++) v = (v << 8n) | BigInt(buf[at++]);
        return small(v);
    };
    const kid = kBig ? read(kLen) : (cfg >> 4) & 0x07;
    const ctr = cBig ? read(cLen) : cfg & 0x07;
    return { kid, ctr, size };
}

// ------------------------------------------------------- key derivation
//
//   sframe_secret = HKDF-Extract("", base_key)
//   sframe_key    = HKDF-Expand(secret, "SFrame 1.0 Secret key "  + KID + suite, Nk)
//   sframe_salt   = HKDF-Expand(secret, "SFrame 1.0 Secret salt " + KID + suite, Nn)
//
// KID is eight bytes big-endian and the suite is two, both appended to the
// ASCII label. WebCrypto's HKDF does extract-and-expand in one call, so the
// empty salt and the label-as-info map straight onto deriveBits.

const label = (base, kid) => {
    const out = new Uint8Array(base.length + 10);
    out.set(base, 0);
    const dv = new DataView(out.buffer);
    dv.setBigUint64(base.length, big(kid));
    dv.setUint16(base.length + 8, SUITE);
    return out;
};

async function expand(base, info, bytes) {
    const k = await crypto.subtle.importKey("raw", base, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(await crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info }, k, bytes * 8));
}

// The key and salt for one KID. Worth caching by the caller: this is three
// WebCrypto calls and the answer never changes for a given base key and KID.
export async function derive(baseKey, kid) {
    const [raw, salt] = await Promise.all([
        expand(baseKey, label(KEY_LABEL, kid), NK),
        expand(baseKey, label(SALT_LABEL, kid), NN),
    ]);
    const key = await crypto.subtle.importKey(
        "raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
    return { key, salt, raw };
}

// The nonce: the salt XORed with the counter written big-endian into Nn
// bytes. Unique for as long as the counter does not repeat under one key,
// which is the whole contract -- repeat it and AES-GCM loses not just
// confidentiality but authenticity, so the counter is the one thing in this
// file a caller must never get wrong.
export function nonceFor(salt, ctr) {
    const out = salt.slice();
    let v = big(ctr);
    for (let i = NN - 1; i >= 0 && v > 0n; i--) {
        out[i] ^= Number(v & 0xffn);
        v >>= 8n;
    }
    return out;
}

// ----------------------------------------------------------- the operation
//
// AAD is the encoded header followed by whatever the application binds --
// for us the media wire header, so a frame cannot be replayed as a different
// slot, kind or layer. Output is the header followed by the ciphertext, so a
// receiver can read the KID and CTR without holding any key at all.

export async function encrypt(ctx, ctr, plain, metadata = new Uint8Array(0)) {
    const head = encodeHeader(ctx.kid, ctr);
    const aad = new Uint8Array(head.length + metadata.length);
    aad.set(head, 0);
    aad.set(metadata, head.length);
    const ct = new Uint8Array(await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonceFor(ctx.salt, ctr), additionalData: aad },
        ctx.key, plain));
    const out = new Uint8Array(head.length + ct.length);
    out.set(head, 0);
    out.set(ct, head.length);
    return out;
}

// `find` is handed the KID off the wire and returns the context for it, or
// null when we hold no such key. A function rather than a context, because
// the KID is in the frame and the frame is what tells you which key to reach
// for -- the caller cannot know before reading it.
export async function decrypt(find, sealed, metadata = new Uint8Array(0)) {
    const h = decodeHeader(sealed);
    if (!h) return null;
    const ctx = await find(h.kid, h.ctr);
    if (!ctx) return null;
    const head = sealed.subarray(0, h.size);
    const aad = new Uint8Array(h.size + metadata.length);
    aad.set(head, 0);
    aad.set(metadata, h.size);
    try {
        return new Uint8Array(await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: nonceFor(ctx.salt, h.ctr), additionalData: aad },
            ctx.key, sealed.subarray(h.size)));
    } catch (e) { return null; }
}
