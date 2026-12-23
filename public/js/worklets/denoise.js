// Noise removal, on the audio thread.
//
// The microphone goes in, RNNoise takes out what is not a voice, and the
// result goes on to the peer connection. See vendor/README.md for the three
// ways this binary returns silence without complaining.
//
// RNNoise works in frames of exactly 480 samples and the audio thread hands us
// 128 at a time, so samples are collected until there is a frame, cleaned, and
// queued for the way out. The queue costs about 10 ms of delay.

const FRAME = 480;               // 10 ms at 48 kHz, the only rate this runs at

class Denoiser {
    constructor(bytes) {
        const mod = new WebAssembly.Module(bytes);
        const self = this;
        this.x = new WebAssembly.Instance(mod, {
            a: {
                a() { throw new Error("rnnoise aborted"); },
                b(dest, src, len) {
                    new Uint8Array(self.x.c.buffer).copyWithin(dest, src, src + len);
                    return dest;
                },
            },
        }).exports;
        this.x.d();
        this.state = this.x.h(0);
        this.inPtr = this.x.e(FRAME * 4);
        this.outPtr = this.x.e(FRAME * 4);
    }

    // One frame, cleaned in place. Returns RNNoise's own estimate of how
    // speech-like the frame was, 0 to 1.
    frame(buf) {
        const mem = new Float32Array(this.x.c.buffer);
        const inAt = this.inPtr / 4;
        for (let i = 0; i < FRAME; i++) {
            const v = buf[i] * 32768;
            mem[inAt + i] = v > 32767 ? 32767 : (v < -32768 ? -32768 : v);
        }
        const vad = this.x.j(this.state, this.outPtr, this.inPtr);
        // Re-read: growing the heap replaces the buffer underneath us.
        const after = new Float32Array(this.x.c.buffer);
        const outAt = this.outPtr / 4;
        for (let i = 0; i < FRAME; i++) buf[i] = after[outAt + i] / 32768;
        return vad;
    }
}

class Denoise extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this.pending = new Float32Array(FRAME);
        this.filled = 0;
        this.ring = new Float32Array(FRAME * 4);
        this.readAt = 0;
        this.writeAt = 0;
        this.held = 0;
        this.frames = 0;
        this.denoiser = null;
        try {
            this.denoiser = new Denoiser(options.processorOptions.wasm);
            this.port.postMessage({ t: "ready" });
        } catch (e) {
            // Still passes audio through: a mic with noise on it beats no mic.
            this.port.postMessage({ t: "error", why: String((e && e.message) || e) });
        }
        this.port.onmessage = (e) => {
            if (e.data === "stats") this.port.postMessage({ t: "stats", frames: this.frames });
        };
    }

    process(inputs, outputs) {
        const input = inputs[0] && inputs[0][0];
        const output = outputs[0] && outputs[0][0];
        if (!output) return true;
        if (!input) { output.fill(0); return true; }
        if (!this.denoiser) { output.set(input); return true; }

        for (let i = 0; i < input.length; i++) {
            this.pending[this.filled++] = input[i];
            if (this.filled < FRAME) continue;
            this.filled = 0;
            try { this.denoiser.frame(this.pending); this.frames++; }
            catch (e) { this.denoiser = null; this.port.postMessage({ t: "error", why: String(e) }); }
            const ring = this.ring;
            for (let k = 0; k < FRAME; k++) {
                ring[this.writeAt] = this.pending[k];
                this.writeAt = (this.writeAt + 1) % ring.length;
            }
            this.held = Math.min(ring.length, this.held + FRAME);
        }

        // Not enough cleaned audio yet: wait rather than play a partial block.
        // Each wait leaves the queue one block deeper, so after the first few
        // milliseconds of a call there is always a block ready.
        if (this.held < output.length) { output.fill(0); return true; }
        for (let i = 0; i < output.length; i++) {
            output[i] = this.ring[this.readAt];
            this.readAt = (this.readAt + 1) % this.ring.length;
        }
        this.held -= output.length;
        return true;
    }
}

registerProcessor("denoise", Denoise);
