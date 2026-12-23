# vendor

## rnnoise.wasm

Recurrent-network noise suppression (RNNoise), compiled to WebAssembly. Carried
over unchanged from the earlier WebSocket version of this app, which recorded
it as Apache 2 licensed and recovered from its own git history.

Three traps, all paid for once already:

- A `WebAssembly.Module` cannot be posted into an AudioWorklet; the message is
  dropped silently. Post the BYTES and compile inside the worklet.
- The network was trained on signed 16-bit audio. Samples go in multiplied by
  32768 and come back divided, or it hears silence and returns silence.
- The export to call is `j`. `i` takes the same arguments, raises no error and
  returns silence.

It is 48 kHz only: 480 samples is one 10 ms frame there and nowhere else.
