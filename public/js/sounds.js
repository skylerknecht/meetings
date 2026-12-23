// The two sounds a call makes: somebody arrived, somebody left.
//
// Made here rather than loaded: two short notes do not need a file, a fetch,
// or a decision about formats. Rising for a join, falling for a leave, quiet
// enough to sit under a conversation.
//
// A browser will not start audio without a click somewhere on the page. The
// first join is a click, so this normally just works; after an automatic
// reload there has been no click, and the sound is skipped rather than
// queued up to play late and confuse everybody.

let ctx = null;

function note(at, hz, len) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = hz;
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(0.08, at + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + len);
    osc.connect(gain).connect(ctx.destination);
    osc.start(at);
    osc.stop(at + len + 0.02);
}

export function chime(kind) {
    try {
        if (!ctx) ctx = new AudioContext();
        if (ctx.state !== "running") { ctx.resume().catch(() => {}); return; }
        const t = ctx.currentTime + 0.01;
        const [a, b] = kind === "join" ? [523.25, 783.99] : [659.25, 440];
        note(t, a, 0.16);
        note(t + 0.11, b, 0.22);
    } catch (e) { /* no audio output: a silent join is still a join */ }
}

// Called from a click, so the context exists and is running before the first
// person arrives.
export function primeSounds() {
    try {
        if (!ctx) ctx = new AudioContext();
        if (ctx.state !== "running") ctx.resume().catch(() => {});
    } catch (e) { /* fine */ }
}
