# Meetings

Encrypted video calls for a small group: camera, microphone and screen share.

Media goes browser → [Cloudflare Realtime](https://developers.cloudflare.com/realtime/) → browser over WebRTC.
Every frame is encrypted in the browser before it leaves (SFrame, RFC 9605), so
neither Cloudflare nor this Worker can see or hear a call. People verify each
other by reading out a short code and pressing Accept.

No build step. The repository deploys as it is.

## Layout

| Path | What it is |
|---|---|
| `src/worker.js` | The whole server: serves the page, forwards five Realtime API calls with the app secret attached, and runs one Durable Object per room (roster and key-exchange relay). Touches no media. |
| `public/js/main.js` | The interface and the glue between the modules below. |
| `public/js/sfu.js` | Two peer connections to Cloudflare Realtime, one to publish on and one to watch on. |
| `public/js/room.js` | The room WebSocket. |
| `public/js/seal.js` | Identity keys, the read-aloud codes, accept and revoke, media key exchange. |
| `public/js/sframe.js` | SFrame, RFC 9605. |
| `public/js/framecrypt.js` | Seals one encoded frame, leaving the few bytes the SFU must read. |
| `public/js/e2ee-worker.js` | Runs the sealing on every frame sent and received. |
| `public/js/denoise.js`, `public/js/worklets/denoise.js` | RNNoise noise removal between the microphone and the connection. |
| `public/js/devices.js` | Microphone, camera and speaker choice, remembered, with a fallback when a device is gone. |
| `public/js/meter.js`, `public/js/sounds.js` | The mic level bar before joining; the join and leave chimes. |
| `public/vendor/rnnoise.wasm` | The RNNoise binary. See `public/vendor/README.md`. |
| `test/` | `npm test`: frame encryption and the key exchange between two people. |

## Deploy

1. In the Cloudflare dashboard, create an app under **Realtime → SFU**. Note its App ID and App Secret.
2. Connect this repository to a Worker named `meetings` (Workers & Pages → Create → Import a repository). Leave the build command empty; the deploy command is `npx wrangler deploy`.
3. On the Worker, under **Settings → Variables & Secrets**, add:
   - `CALLS_APP_ID`: the App ID (text)
   - `CALLS_APP_SECRET`: the App Secret (secret)

Every push to `main` redeploys.

## Run locally

```sh
npm install
printf 'CALLS_APP_ID=...\nCALLS_APP_SECRET=...\n' > .dev.vars
npm run dev
```

## Media choices

- **Noise removal**: Strong (RNNoise, with the browser's suppression off beneath it), Standard (the browser's, plus voice isolation where supported) or Off. Echo cancellation and automatic gain are always on. Audio is sent at up to 48 kbps.
- **Camera**: three simulcast layers named `a` (full, up to 60 fps), `b` (half, 24 fps) and `c` (quarter, 15 fps). Each viewer asks for the most its tile can use: `a` only for a tile at least 700 pixels tall, which in practice is the stage. The SFU steps a viewer down the alphabet when bandwidth is short. Under load the camera keeps frame rate and gives up resolution.
- **Only what is watched**: viewers tell each publisher the best layer they are using (`{want}` over the room socket), and a publisher switches off every layer above the best one asked for. A tab in the background for five seconds drops its video pulls and keeps its audio.
- **Screen share**: two layers, `a` (full) and `b` (half). Smooth mode captures at 60 fps for video and games (8 Mbps / 1.5 Mbps). Sharp mode captures at 15 fps for text and code (3 Mbps / 0.5 Mbps) and keeps resolution under load. A viewer gets `a` only when the share's tile is at least 450 pixels tall; the sharer stops encoding `a` when nobody has it that large.
- **Screen share codec**: VP8, except a Sharp share, which goes out as AV1 when this browser can send it and everyone in the room has said they can open it. It moves to VP8 if the SFU refuses the track, someone joins who cannot open it, a viewer reports eight seconds with no picture, or the encoder is short of processor for ten seconds; the last two keep AV1 off for the rest of that tab. AV1 frames are not sealed whole: OBU headers, sizes and the sequence header stay readable and authenticated, every other payload is sealed, and the SFrame header and tag ride at the end of the last OBU (`public/js/framecrypt.js`). LiveKit does not support AV1 with E2EE, so this layout is ours; it is tested in Chrome only.
- **Before joining**: an optional check shows your camera and a microphone level bar, lets you pick devices, and lets you choose to join with either already on.
- **Speaking**: a green outline on whoever is talking, read from the connection's own audio levels.
- **People**: per-person volume and "mute for me", remembered by that person's code. Copy invite link.
- **Settings**: microphone, speaker and camera pickers (changes apply live), a microphone level bar, noise removal, join and leave sounds.
- **Statistics**: click the room name. Shows what you send per layer and what you receive per person: resolution, frame rate, bitrate, loss, and frames that failed to decrypt.
- **Screen share sound**: a shared tab's or window's audio is sent alongside the picture when the browser offers it.

## Staying in a meeting

A tab that is in a meeting remembers it (sessionStorage). Any reload, whether a manual refresh, an update or a rejoin after a dropped connection, goes straight back into the room with the microphone and camera as they were. Leave clears it; closing the tab clears it.

## Updates

Open tabs ask the Worker which deployment it is once a minute and when they return to the foreground. When it changes they reload at once. A screen share cannot be restarted without the person choosing what to share, so it ends and the app says so.

## Usage meter

Settings shows how much of Cloudflare's monthly 1,000 GB Realtime allowance has been used, and warns at 80%. Each browser reports what it received and the Worker keeps one total per calendar month (UTC). It is an estimate counted from the outside; the Cloudflare billing page is the real figure.

## Known limits

- **VP8 only.** The bytes left unencrypted are VP8's. H.264 (hardware encoding) needs NAL-aware sealing and is the next step.
- **No TURN relay yet.** Networks that block UDP entirely will not connect.
- **No replay protection on media frames.** A relay could re-send an old frame; it cannot forge or read one.
- **The page is served by the same Worker it hides media from.** Whoever controls the deployment can ship a build that leaks keys. That is the limit of doing this in a web page.
- **The Realtime proxy is not authenticated.** It only accepts same-origin requests and five call shapes, but anyone who can load the page can open sessions against your quota.
- Not built yet: games, chat, TURN, H.264.
