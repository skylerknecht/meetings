// How loud a microphone track is, for the check before joining.
//
// Inside a call the level comes from the connection's own statistics. Before
// a call there is no connection, so this listens to the track directly. Only
// ever started from a click, which is what lets the browser run it.

export function meter(track) {
    const ctx = new AudioContext();
    ctx.resume().catch(() => {});
    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    return {
        // 0 to 1, roughly: 0 is silence, 1 is as loud as speech gets.
        level() {
            analyser.getFloatTimeDomainData(buf);
            let sum = 0;
            for (const v of buf) sum += v * v;
            return Math.min(1, Math.sqrt(sum / buf.length) * 6);
        },
        stop() {
            try { source.disconnect(); } catch (e) { /* gone */ }
            ctx.close().catch(() => {});
        },
    };
}
