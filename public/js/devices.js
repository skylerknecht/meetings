// Which microphone, camera and speaker.
//
// The browser's default is right for most people and wrong for whoever has a
// webcam with a mic in it, a headset, and a laptop: three microphones, and the
// default is usually the worst one. So the choice is theirs, and remembered.
//
// A remembered device can vanish -- the headset is in a drawer today. A
// constraint that demands it exactly would then fail the whole call for want
// of one device, so every caller here asks for the remembered device and, if
// that is refused, asks again for whatever there is.

const KEY = { audioinput: "dev.mic", videoinput: "dev.cam", audiooutput: "dev.spk" };

const read = (k) => { try { return localStorage.getItem(`meetings.${k}`) || ""; } catch (e) { return ""; } };
const write = (k, v) => { try { localStorage.setItem(`meetings.${k}`, v); } catch (e) { /* private mode */ } };

export const chosen = (kind) => read(KEY[kind]);
export const choose = (kind, id) => write(KEY[kind], id || "");

export const canPickSpeaker = () =>
    typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;

// getUserMedia for one kind, with the remembered device if it is still here.
export async function capture(kind, constraints) {
    const media = kind === "audioinput" ? "audio" : "video";
    const id = chosen(kind);
    if (id) {
        try {
            return await navigator.mediaDevices.getUserMedia({
                [media]: { ...constraints, deviceId: { exact: id } },
            });
        } catch (err) {
            const gone = err && (err.name === "OverconstrainedError" || err.name === "NotFoundError");
            if (!gone) throw err;
            choose(kind, "");            // it is not coming back by itself
        }
    }
    return navigator.mediaDevices.getUserMedia({ [media]: constraints });
}

// Fill a <select> with the devices of one kind. Labels are empty until the
// person has granted the microphone or camera once, so before that there is
// only "Default" to show -- and the list is filled again after the grant.
export async function fill(select, kind) {
    let list = [];
    try { list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === kind); }
    catch (e) { /* no devices API: Default only */ }
    const want = chosen(kind);
    select.replaceChildren();
    const first = document.createElement("option");
    first.value = ""; first.textContent = "Default";
    select.append(first);
    for (const d of list) {
        if (!d.deviceId || d.deviceId === "default" || !d.label) continue;
        const o = document.createElement("option");
        o.value = d.deviceId; o.textContent = d.label;
        select.append(o);
    }
    select.value = [...select.options].some((o) => o.value === want) ? want : "";
}

export function sendTo(audioElement) {
    const id = chosen("audiooutput");
    if (!canPickSpeaker()) return;
    audioElement.setSinkId(id).catch(() => { /* device gone: stays on default */ });
}
