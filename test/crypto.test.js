// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { derive } from "../public/js/sframe.js";
import { protect, unprotect, clearBytes } from "../public/js/framecrypt.js";

const ctxFor = async (raw, kid) => { const c = await derive(raw, kid); c.kid = kid; return c; };
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));

test("clear prefix sizes follow the codec", () => {
    assert.equal(clearBytes("audio", new Uint8Array([0x78, 1, 2])), 1);
    assert.equal(clearBytes("video", new Uint8Array([0x10, 1, 2])), 10);  // low bit 0: keyframe
    assert.equal(clearBytes("video", new Uint8Array([0x11, 1, 2])), 3);   // low bit 1: delta
});

test("a frame round-trips and keeps its clear prefix", async () => {
    const raw = rand(32);
    const tx = await ctxFor(raw, 1), rx = await ctxFor(raw, 1);
    for (const [kind, first, size] of [["video", 0x10, 1200], ["video", 0x11, 300], ["audio", 0x78, 80]]) {
        const frame = rand(size); frame[0] = first;
        const n = clearBytes(kind, frame);
        const sealed = await protect(tx, 7, frame, kind);
        assert.deepEqual(sealed.subarray(0, n), frame.subarray(0, n), "prefix is readable");
        assert.notDeepEqual(sealed.subarray(n, n + 40), frame.subarray(n, n + 40), "payload is not");
        const opened = await unprotect((kid) => (kid === 1 ? rx : null), sealed, kind);
        assert.deepEqual(opened, frame);
    }
});

test("the wrong key, a missing key and tampering all fail closed", async () => {
    const tx = await ctxFor(rand(32), 1), other = await ctxFor(rand(32), 1);
    const frame = rand(500); frame[0] = 0x11;
    const sealed = await protect(tx, 0, frame, "video");
    assert.equal(await unprotect(() => other, sealed, "video"), null);
    assert.equal(await unprotect(() => null, sealed, "video"), null);
    const body = sealed.slice(); body[body.length - 1] ^= 1;
    assert.equal(await unprotect(() => tx, body, "video"), null);
    // The clear prefix is authenticated: change it and the frame will not open.
    const head = sealed.slice(); head[1] ^= 1;
    assert.equal(await unprotect(() => tx, head, "video"), null);
});

test("two counters never give the same ciphertext", async () => {
    const tx = await ctxFor(rand(32), 1);
    const frame = new Uint8Array(200).fill(9); frame[0] = 0x11;
    const a = await protect(tx, 1, frame, "video"), b = await protect(tx, 2, frame, "video");
    assert.notDeepEqual(a, b);
});

// ---- AV1 ----
import { parseObus } from "../public/js/framecrypt.js";

const leb = (v) => { const o = []; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return o; };
const obu = (type, payload, { size = true, ext = -1 } = {}) =>
    [(type << 3) | (ext >= 0 ? 4 : 0) | (size ? 2 : 0), ...(ext >= 0 ? [ext] : []), ...(size ? leb(payload.length) : []), ...payload];
const SEQ = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const av1Key = (picture) => Uint8Array.from([...obu(2, []), ...obu(1, SEQ), ...obu(6, picture)]);
const av1Delta = (picture) => Uint8Array.from([...obu(2, []), ...obu(6, picture)]);
const has = (hay, needle) => { outer: for (let i = 0; i + needle.length <= hay.length; i++) { for (let k = 0; k < needle.length; k++) if (hay[i + k] !== needle[k]) continue outer; return true; } return false; };

test("AV1: a frame round-trips to what the receiving browser would decode", async () => {
    const raw = rand(32);
    const tx = await ctxFor(raw, 1), rx = await ctxFor(raw, 1);
    for (const n of [1, 5, 127, 128, 300, 20000]) {
        const picture = rand(n);
        for (const frame of [av1Key(picture), av1Delta(picture)]) {
            const sealed = await protect(tx, n, frame, "video", "av1");
            const open = await unprotect(() => rx, sealed, "video", "av1");
            // The temporal delimiter is gone (the packetizer removes it anyway);
            // everything else is byte for byte.
            assert.deepEqual([...open], [...frame.subarray(2)]);
        }
    }
});

test("AV1: the structure stays readable and none of the picture does", async () => {
    const tx = await ctxFor(rand(32), 1);
    const picture = rand(4000);
    const sealed = await protect(tx, 0, av1Key(picture), "video", "av1");
    const obus = parseObus(sealed);
    assert.deepEqual(obus.map((o) => o.type), [1, 6]);
    assert.deepEqual([...sealed.subarray(obus[0].start, obus[0].start + obus[0].size)], SEQ);
    // No 8-byte run of the picture survives anywhere in what is sent.
    for (let i = 0; i + 8 <= picture.length; i += 8) assert.equal(has(sealed, picture.subarray(i, i + 8)), false);
    // 1 header byte + 16 tag + 1 length byte on top of the payload.
    assert.equal(obus[1].size, picture.length + 18);
});

test("AV1: every sealed kind of OBU is sealed, including metadata", async () => {
    const raw = rand(32);
    const tx = await ctxFor(raw, 1), rx = await ctxFor(raw, 1);
    const fh = rand(40), meta = rand(60), tiles = rand(900);
    const frame = Uint8Array.from([...obu(2, []), ...obu(1, SEQ), ...obu(5, [...meta]), ...obu(3, [...fh], { ext: 0x28 }), ...obu(4, [...tiles], { size: false })]);
    const sealed = await protect(tx, 9, frame, "video", "av1");
    for (const part of [fh, meta, tiles]) assert.equal(has(sealed, part.subarray(0, 12)), false);
    const open = await unprotect(() => rx, sealed, "video", "av1");
    assert.deepEqual(parseObus(open).map((o) => [o.type, o.ext, o.size]), [[1, -1, 10], [5, -1, 60], [3, 0x28, 40], [4, -1, 900]]);
    const o = parseObus(open);
    assert.deepEqual([...open.subarray(o[3].start)], [...tiles]);
});

test("AV1: any change to a sealed frame makes it fail to open", async () => {
    const raw = rand(32);
    const tx = await ctxFor(raw, 1), rx = await ctxFor(raw, 1);
    const frame = Uint8Array.from([...obu(1, SEQ), ...obu(3, [...rand(30)]), ...obu(4, [...rand(500)])]);
    const sealed = await protect(tx, 3, frame, "video", "av1");
    assert.ok(await unprotect(() => rx, sealed, "video", "av1"));
    // Every single byte, flipped: headers, sizes, sequence header, ciphertext, trailer.
    for (let i = 0; i < sealed.length; i++) {
        const bad = sealed.slice(); bad[i] ^= 0x04;
        assert.equal(await unprotect(() => rx, bad, "video", "av1"), null, `byte ${i}`);
    }
    // Moving the boundary between two sealed OBUs: same bytes, different shape.
    const o = parseObus(sealed);
    const moved = Uint8Array.from([
        ...sealed.subarray(0, o[1].start - 1), o[1].size + 1, ...sealed.subarray(o[1].start, o[1].start + o[1].size),
        sealed[o[2].start],                                   // first tile byte joins the header OBU
        sealed[o[2].start - 1 - leb(o[2].size).length], ...leb(o[2].size - 1), ...sealed.subarray(o[2].start + 1),
    ]);
    assert.deepEqual(parseObus(moved).map((x) => x.type), [1, 3, 4]);
    assert.equal(await unprotect(() => rx, moved, "video", "av1"), null);
    // Truncated, the wrong key, no key.
    assert.equal(await unprotect(() => rx, sealed.subarray(0, sealed.length - 1), "video", "av1"), null);
    assert.equal(await unprotect(async () => ctxFor(rand(32), 1), sealed, "video", "av1"), null);
    assert.equal(await unprotect(() => null, sealed, "video", "av1"), null);
});

test("AV1: what is not a run of OBUs is dropped, never sent as it is", async () => {
    const tx = await ctxFor(rand(32), 1);
    for (const junk of [new Uint8Array([0x80, 1, 2]), new Uint8Array([0x32, 0x09, 1, 2]), new Uint8Array([0x12, 0x00]), new Uint8Array([0x32])]) {
        assert.equal(await protect(tx, 0, junk, "video", "av1"), null);
    }
    // A VP8 frame handed to the AV1 path by mistake: dropped or sealed, never passed through.
    const vp8 = Uint8Array.from([0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, ...rand(200)]);
    const out = await protect(tx, 1, vp8, "video", "av1");
    if (out) assert.equal(has(out, vp8.subarray(40, 60)), false);
});
