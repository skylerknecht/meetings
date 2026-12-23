// One encoded media frame in, one sealed frame out, and back.
//
// A frame on a peer connection cannot be encrypted end to end the way a frame
// on our own socket could. Two things downstream still have to read part of
// it: the browser's packetizer, which cuts the frame into RTP packets, and
// the SFU, which has to tell a keyframe from a delta to switch a viewer
// between simulcast layers. So the first few bytes stay in the clear and the
// rest is sealed with SFrame:
//
//     [ clear prefix ][ SFrame header ][ ciphertext + tag ]
//
// The prefix is not secret but it IS authenticated -- it goes in as SFrame's
// metadata, so a relay cannot flip a delta into a keyframe without the frame
// failing to open.
//
// HOW MUCH STAYS CLEAR. These are the numbers every insertable-streams
// implementation converged on, and they are per codec:
//
//   VP8 keyframe   10 bytes   the frame tag, start code and dimensions
//   VP8 delta       3 bytes   the frame tag
//   Opus            1 byte    the TOC byte
//
// VP8 can be handled that way because nothing downstream reads past the first
// few bytes of it. AV1 cannot, and has its own layout further down. H.264
// would need its NAL unit headers left readable and its payload escaped so it
// cannot fake a start code; it is not handled here, and sfu.js never
// negotiates it.

import { encrypt, decrypt } from "./sframe.js";

// VP8: the low bit of the first byte is the INVERSE keyframe flag.
export function clearBytes(kind, data) {
    if (kind === "audio") return 1;
    if (data.length < 1) return 0;
    return (data[0] & 0x01) === 0 ? 10 : 3;
}

// ctx is an SFrame context ({ key, salt, kid }); ctr must never repeat under
// one key. Returns null for a frame too short to hold its own clear prefix.
export async function protect(ctx, ctr, data, kind, codec) {
    if (kind === "video" && codec === "av1") return protectAv1(ctx, ctr, data);
    const n = clearBytes(kind, data);
    if (data.length < n) return null;
    const clear = data.subarray(0, n);
    const sealed = await encrypt(ctx, ctr, data.subarray(n), clear);
    const out = new Uint8Array(n + sealed.length);
    out.set(clear, 0);
    out.set(sealed, n);
    return out;
}

// find(kid) -> context or null. Returns the original frame bytes, or null if
// it could not be opened: wrong key, no key, or tampered with.
export async function unprotect(find, data, kind, codec) {
    if (kind === "video" && codec === "av1") return unprotectAv1(find, data);
    const n = clearBytes(kind, data);
    if (data.length <= n) return null;
    const clear = data.subarray(0, n);
    const plain = await decrypt(async (kid) => find(kid), data.subarray(n), clear);
    if (!plain) return null;
    const out = new Uint8Array(n + plain.length);
    out.set(clear, 0);
    out.set(plain, n);
    return out;
}

// ---------------------------------------------------------------------------
// AV1
//
// An AV1 frame is a run of OBUs, each one a header byte (plus an optional
// extension byte), usually a size, and a payload. The browser does not cut
// an AV1 frame into packets blindly, the way it does VP8: it walks the OBUs,
// throws some away, and strips the size fields, and the receiving browser
// puts them back. A frame sealed whole has no OBUs in it to walk, and never
// arrives. (Measured, not assumed: sealed whole, a receiver decodes nothing.)
//
// So the STRUCTURE stays readable and the CONTENT is sealed:
//
//   clear    every OBU's header and size, and the sequence header OBU, which
//            is the stream's dimensions, profile and coding-tool flags.
//   sealed   the payload of every other OBU: frame headers, tile data,
//            metadata. All of the picture.
//
// The sealed payloads are joined, encrypted as ONE SFrame message, and the
// ciphertext is written back into the same places at the same lengths.
// SFrame's header and tag have no place of their own in that, so they ride
// at the end of the last OBU, with one byte saying how long the header was:
//
//   ... [ last OBU payload ][ SFrame header ][ tag ][ header length ]
//
// Everything left clear is authenticated -- each header, each payload size,
// and the sequence header's bytes -- so a relay cannot change a frame's
// shape, move a boundary between two OBUs, or swap in other dimensions
// without the frame failing to open.

const TAG = 16;                       // AES-GCM tag, SFrame suite 4
const OBU_SEQUENCE_HEADER = 1;
// The packetizer removes these, so the receiver never sees them. They are
// removed here first, or the two ends would authenticate different frames.
// None carries picture data: a delimiter, an unused list, and padding.
const NOT_SENT = new Set([2, 8, 15]);

function leb128(d, at) {
    let value = 0;
    for (let n = 0; n < 4; n++) {
        const b = d[at + n];
        if (b === undefined) return null;
        value |= (b & 0x7f) << (7 * n);
        if (!(b & 0x80)) return { value, bytes: n + 1 };
    }
    return null;                      // nothing we handle is 256 MB long
}

function lebBytes(v) {
    const out = [];
    do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; out.push(b); } while (v);
    return out;
}

// Returns the OBUs the receiver will see, or null if this is not a well-formed
// run of OBUs -- in which case the frame is dropped, never sent as it is.
export function parseObus(d) {
    const out = [];
    let at = 0;
    while (at < d.length) {
        const head = d[at];
        if (head & 0x81) return null;             // forbidden bit, reserved bit
        const type = (head >> 3) & 0x0f;
        const hasExt = (head & 0x04) !== 0, hasSize = (head & 0x02) !== 0;
        let p = at + 1;
        let ext = -1;
        if (hasExt) { if (p >= d.length) return null; ext = d[p++]; }
        let size;
        if (hasSize) {
            const l = leb128(d, p);
            if (!l) return null;
            size = l.value; p += l.bytes;
        } else size = d.length - p;
        if (p + size > d.length) return null;
        if (!NOT_SENT.has(type)) out.push({ type, head: head | 0x02, ext, start: p, size });
        at = p + size;
    }
    return out.length ? out : null;
}

const sealedObu = (o) => o.type !== OBU_SEQUENCE_HEADER;

// What both ends bind the ciphertext to. `sizes` are the TRUE payload sizes:
// the last OBU's does not include the trailer.
function av1Binding(d, obus, sizes) {
    const out = [0xa1, obus.length & 0xff];       // not a VP8 prefix; how many
    obus.forEach((o, i) => {
        out.push(o.head);
        if (o.ext >= 0) out.push(o.ext);
        out.push(...lebBytes(sizes[i]));
        if (!sealedObu(o)) for (let k = 0; k < sizes[i]; k++) out.push(d[o.start + k]);
    });
    return Uint8Array.from(out);
}

function av1Write(d, obus, sizes, sealedBytes, trailer) {
    let total = trailer.length;
    obus.forEach((o, i) => {
        const wire = sizes[i] + (i === obus.length - 1 ? trailer.length : 0);
        total += 1 + (o.ext >= 0 ? 1 : 0) + lebBytes(wire).length + sizes[i];
    });
    const out = new Uint8Array(total);
    let at = 0, from = 0;
    obus.forEach((o, i) => {
        const last = i === obus.length - 1;
        out[at++] = o.head;
        if (o.ext >= 0) out[at++] = o.ext;
        const l = lebBytes(sizes[i] + (last ? trailer.length : 0));
        out.set(l, at); at += l.length;
        if (sealedObu(o)) { out.set(sealedBytes.subarray(from, from + sizes[i]), at); from += sizes[i]; }
        else out.set(d.subarray(o.start, o.start + sizes[i]), at);
        at += sizes[i];
        if (last) { out.set(trailer, at); at += trailer.length; }
    });
    return out;
}

function gather(d, obus, sizes) {
    let n = 0;
    obus.forEach((o, i) => { if (sealedObu(o)) n += sizes[i]; });
    const out = new Uint8Array(n);
    let at = 0;
    obus.forEach((o, i) => {
        if (!sealedObu(o)) return;
        out.set(d.subarray(o.start, o.start + sizes[i]), at);
        at += sizes[i];
    });
    return out;
}

async function protectAv1(ctx, ctr, data) {
    const obus = parseObus(data);
    if (!obus) return null;
    const sizes = obus.map((o) => o.size);
    const plain = gather(data, obus, sizes);
    const sealed = await encrypt(ctx, ctr, plain, av1Binding(data, obus, sizes));
    const headLen = sealed.length - plain.length - TAG;
    const trailer = new Uint8Array(headLen + TAG + 1);
    trailer.set(sealed.subarray(0, headLen), 0);
    trailer.set(sealed.subarray(sealed.length - TAG), headLen);
    trailer[trailer.length - 1] = headLen;
    return av1Write(data, obus, sizes, sealed.subarray(headLen, headLen + plain.length), trailer);
}

async function unprotectAv1(find, data) {
    const obus = parseObus(data);
    if (!obus) return null;
    const last = obus[obus.length - 1];
    if (last.size < 1) return null;
    const headLen = data[last.start + last.size - 1];
    const trailerLen = headLen + TAG + 1;
    if (headLen < 1 || headLen > 17 || last.size < trailerLen) return null;
    const sizes = obus.map((o) => o.size);
    sizes[sizes.length - 1] -= trailerLen;
    const trailerAt = last.start + sizes[sizes.length - 1];
    const cipher = gather(data, obus, sizes);
    const sealed = new Uint8Array(headLen + cipher.length + TAG);
    sealed.set(data.subarray(trailerAt, trailerAt + headLen), 0);
    sealed.set(cipher, headLen);
    sealed.set(data.subarray(trailerAt + headLen, trailerAt + headLen + TAG), headLen + cipher.length);
    const plain = await decrypt(async (kid) => find(kid), sealed, av1Binding(data, obus, sizes));
    if (!plain) return null;
    return av1Write(data, obus, sizes, plain, new Uint8Array(0));
}
