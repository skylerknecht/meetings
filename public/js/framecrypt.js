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
// Which is why the camera and screen are pinned to VP8 in sfu.js. H.264 needs
// its NAL unit headers left readable and its payload escaped so it cannot
// fake a start code, which is a much bigger piece of work.

import { encrypt, decrypt } from "./sframe.js";

// VP8: the low bit of the first byte is the INVERSE keyframe flag.
export function clearBytes(kind, data) {
    if (kind === "audio") return 1;
    if (data.length < 1) return 0;
    return (data[0] & 0x01) === 0 ? 10 : 3;
}

// ctx is an SFrame context ({ key, salt, kid }); ctr must never repeat under
// one key. Returns null for a frame too short to hold its own clear prefix.
export async function protect(ctx, ctr, data, kind) {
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
export async function unprotect(find, data, kind) {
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
