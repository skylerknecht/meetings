// Two people, each a separate copy of seal.js, doing the whole handshake the
// way main.js drives it: publish keys, accept each other, exchange media keys.
import test from "node:test";
import assert from "node:assert/strict";

// Node has no localStorage or IndexedDB. seal.js treats storage as optional,
// so a small in-memory localStorage is all it needs; each copy gets its own.
function person() {
    const store = new Map();
    return {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
    };
}

async function load(tag) {
    const storage = person();
    const mod = await import(`../public/js/seal.js?${tag}`);
    const got = { mine: null, peer: new Map(), dropped: [] };
    mod.setKeySink({
        mine: (raw, kid) => { got.mine = { raw: raw.slice(), kid }; },
        peer: (uid, kid, raw) => { got.peer.set(`${uid}:${kid}`, raw.slice()); },
        drop: (uid) => { got.dropped.push(uid); },
    });
    // seal.js reads the global at call time, so swap it in around each call.
    const as = async (fn) => { globalThis.localStorage = storage; try { return await fn(); } finally { delete globalThis.localStorage; } };
    return { mod, got, as };
}

test("accepting each other moves the media keys both ways", async () => {
    const A = await load("a1"), B = await load("b1");
    assert.ok(await A.as(() => A.mod.startSeal("room")));
    assert.ok(await B.as(() => B.mod.startSeal("room")));
    assert.match(A.mod.sealState.fp, /^([0-9A-F]{4} ){3}[0-9A-F]{4}$/);
    assert.notEqual(A.mod.sealState.fp, B.mod.sealState.fp);
    assert.ok(A.got.mine && A.got.mine.kid === 1, "our own key reaches the worker at once");

    // Each learns the other's signed keys.
    assert.equal(await A.as(() => A.mod.notePeer("b", B.mod.myKeyPayload())), B.mod.sealState.fp);
    assert.equal(await B.as(() => B.mod.notePeer("a", A.mod.myKeyPayload())), A.mod.sealState.fp);

    // Nobody has accepted anybody: no key is handed out.
    assert.equal(await A.as(() => A.mod.sealMediaKeyFor("b")), null);

    // A accepts B and hands over a key. B has not accepted A, so B holds it
    // unopened.
    await A.as(() => A.mod.trust("b", "B"));
    const toB = await A.as(() => A.mod.sealMediaKeyFor("b"));
    assert.ok(toB);
    await B.as(() => B.mod.takeMediaKey("a", toB));
    assert.equal(B.mod.holdsKey("a"), false);
    assert.equal(B.got.peer.size, 0);

    // B accepts A: the waiting key opens, and it is A's key.
    await B.as(() => B.mod.trust("a", "A"));
    assert.equal(B.mod.holdsKey("a"), true);
    assert.deepEqual(B.got.peer.get("a:1"), A.got.mine.raw);

    // And the other direction.
    const toA = await B.as(() => B.mod.sealMediaKeyFor("a"));
    await A.as(() => A.mod.takeMediaKey("b", toA));
    assert.deepEqual(A.got.peer.get("b:1"), B.got.mine.raw);
});

test("a key sealed for one person does not open for another", async () => {
    const A = await load("a2"), B = await load("b2"), C = await load("c2");
    for (const P of [A, B, C]) await P.as(() => P.mod.startSeal("room"));
    await A.as(() => A.mod.notePeer("b", B.mod.myKeyPayload()));
    await C.as(() => C.mod.notePeer("a", A.mod.myKeyPayload()));
    await A.as(() => A.mod.trust("b", "B"));
    await C.as(() => C.mod.trust("a", "A"));
    const toB = await A.as(() => A.mod.sealMediaKeyFor("b"));
    await C.as(() => C.mod.takeMediaKey("a", toB));
    assert.equal(C.mod.holdsKey("a"), false);
});

test("keys signed for another room are refused", async () => {
    const A = await load("a3"), B = await load("b3");
    await A.as(() => A.mod.startSeal("room-one"));
    await B.as(() => B.mod.startSeal("room-two"));
    assert.equal(await A.as(() => A.mod.notePeer("b", B.mod.myKeyPayload())), null);
});

test("revoking drops their key and rotation gives a new one", async () => {
    const A = await load("a4"), B = await load("b4");
    for (const P of [A, B]) await P.as(() => P.mod.startSeal("room"));
    await A.as(() => A.mod.notePeer("b", B.mod.myKeyPayload()));
    await B.as(() => B.mod.notePeer("a", A.mod.myKeyPayload()));
    await A.as(() => A.mod.trust("b", "B"));
    await B.as(() => B.mod.trust("a", "A"));
    await A.as(async () => A.mod.takeMediaKey("b", await B.as(() => B.mod.sealMediaKeyFor("a"))));
    assert.equal(A.mod.holdsKey("b"), true);

    const before = A.got.mine.raw;
    await A.as(() => A.mod.distrust("b"));
    assert.equal(A.mod.holdsKey("b"), false);
    assert.deepEqual(A.got.dropped, ["b"]);
    assert.equal(await A.as(() => A.mod.sealMediaKeyFor("b")), null);

    await A.mod.rotate();
    assert.deepEqual(A.got.mine.raw, before, "not switched until committed");
    A.mod.commitKey();
    assert.equal(A.got.mine.kid, 2);
    assert.notDeepEqual(A.got.mine.raw, before);
});
