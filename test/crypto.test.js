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
