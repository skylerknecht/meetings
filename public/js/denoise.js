// A microphone track in, the same voice with the room taken out.
//
// The browser's own noise suppression handles a steady hiss. It does little
// for a keyboard, a fan that changes speed, or a dog, and those are what
// people in a call complain about. RNNoise is a small neural network trained
// to keep voices and drop the rest; it is what Jitsi and Cloudflare's own
// meeting app run, in the same place we run it: an AudioWorklet between the
// microphone and the peer connection.
//
//   const clean = await denoise(micTrack);   // null if it cannot run here
//   clean.track                               // send this instead
//   clean.stop()                              // when the mic goes off

let wasm = null;                 // the bytes, fetched once

async function bytes() {
    if (!wasm) {
        const res = await fetch("/vendor/rnnoise.wasm");
        if (!res.ok) throw new Error(`rnnoise ${res.status}`);
        wasm = await res.arrayBuffer();
    }
    // A copy: the worklet's constructor receives a clone anyway, and keeping
    // ours intact lets the next unmute reuse it.
    return wasm.slice(0);
}

export async function denoise(track) {
    let ctx = null;
    try {
        // RNNOISE IS 48 kHz AND ONLY 48 kHz. Its frame is 480 samples because
        // that is 10 ms there; at any other rate every band is read in the
        // wrong place and the result is a gated, buzzing voice with nothing
        // to say it went wrong. So: this rate, or not at all.
        ctx = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
        if (Math.round(ctx.sampleRate) !== 48000) throw new Error("not 48 kHz");
        // A context made without a click can start suspended, and a suspended
        // context is a silent microphone. Better the raw mic than that.
        if (ctx.state !== "running") {
            await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 600))]);
            if (ctx.state !== "running") throw new Error("audio not allowed to start");
        }
        await ctx.audioWorklet.addModule("/js/worklets/denoise.js");
        const node = new AudioWorkletNode(ctx, "denoise", {
            numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
            channelCount: 1, channelCountMode: "explicit",
            processorOptions: { wasm: await bytes() },
        });
        const started = await new Promise((resolve) => {
            node.port.onmessage = (e) => resolve(e.data);
            setTimeout(() => resolve({ t: "error", why: "no answer" }), 2000);
        });
        if (started.t !== "ready") throw new Error(started.why || "did not start");

        const source = ctx.createMediaStreamSource(new MediaStream([track]));
        const out = ctx.createMediaStreamDestination();
        source.connect(node).connect(out);
        const clean = out.stream.getAudioTracks()[0];
        return {
            track: clean,
            node,
            stop() {
                try { source.disconnect(); node.disconnect(); } catch (e) { /* gone */ }
                try { clean.stop(); } catch (e) { /* stopped */ }
                ctx.close().catch(() => {});
            },
        };
    } catch (err) {
        if (ctx) ctx.close().catch(() => {});
        console.warn("noise removal unavailable:", err && err.message);
        return null;
    }
}
