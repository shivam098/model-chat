import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PcmQueue, RecentAudio, Resampler, VoiceActivityDetector, base64ToBytes, bytesToBase64, floatToPcm16, pcm16Base64ToFloat32,
  pcm16ToBytes, readPreferences, VOICE_WEB_DEFAULT, awayCaption, hiddenPolicy, insertDictation, overlapSeconds, voiceBlocked, voiceDevice, voiceFailure, type VadEvent,
} from "../lib/voice-client";

const RATE = 16_000;
// Deterministic background noise around -71 dBFS.
function noise(ms: number, amplitude = 0.0005) {
  const out = new Float32Array(Math.round(RATE * ms / 1000));
  let seed = 12345;
  for (let index = 0; index < out.length; index++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    out[index] = (seed / 0x7fffffff * 2 - 1) * amplitude;
  }
  return out;
}
// Speech-like sound: a voiced tone whose loudness rises and falls with the syllables (about 4 a second).
function speech(ms: number, amplitude = 0.1) {
  const out = new Float32Array(Math.round(RATE * ms / 1000));
  for (let index = 0; index < out.length; index++) {
    const t = index / RATE;
    out[index] = amplitude * (0.35 + 0.65 * Math.abs(Math.sin(2 * Math.PI * 2 * t))) * Math.sin(2 * Math.PI * 180 * t);
  }
  return out;
}
function hum(ms: number, amplitude = 0.02) {
  const out = new Float32Array(Math.round(RATE * ms / 1000));
  for (let index = 0; index < out.length; index++) out[index] = amplitude * Math.sin(2 * Math.PI * 100 * index / RATE);
  return out;
}
function feed(vad: VoiceActivityDetector, ...parts: Float32Array[]) {
  const events: VadEvent[] = [];
  for (const part of parts) for (let start = 0; start < part.length; start += 320) events.push(...vad.process(part.subarray(start, start + 320), RATE));
  return events;
}
const types = (events: VadEvent[]) => events.map(event => event.type);

test("silence and room noise never start a turn", () => {
  const vad = new VoiceActivityDetector();
  assert.deepEqual(feed(vad, noise(5000)), []);
  assert.ok(vad.floorDb < -60, `noise floor ${vad.floorDb}`);
});

test("a normal pause mid-sentence doesn't end the turn; a long silence does", () => {
  const vad = new VoiceActivityDetector({ silenceMs: 1000 });
  const events = feed(vad, noise(500), speech(1200), noise(600), speech(900), noise(1500));
  assert.deepEqual(types(events), ["onset", "speech", "pause", "resume", "pause", "end"]);
  const end = events.at(-1) as Extract<VadEvent, { type: "end" }>;
  assert.equal(end.reason, "silence");
  // Ends about one silence length after the second stretch of speech (ending at 3200 ms), not after the first pause.
  assert.ok(end.at >= 4200 && end.at < 4300, `ended at ${end.at}`);
  assert.ok(end.silenceMs >= 1000);
});

test("the chosen pause length decides when the turn ends", () => {
  const short = new VoiceActivityDetector({ silenceMs: 700 });
  const shortEnd = feed(short, noise(500), speech(800), noise(1000)).find(event => event.type === "end");
  const long = new VoiceActivityDetector({ silenceMs: 1500 });
  assert.ok(shortEnd && shortEnd.at < 2050, "short pause ends after about 0.7 s");
  assert.equal(feed(long, noise(500), speech(800), noise(1000)).some(event => event.type === "end"), false, "long pause is still waiting");
});

test("sounds shorter than the minimum speech are dropped, steady hums become the noise floor", () => {
  const vad = new VoiceActivityDetector();
  assert.deepEqual(types(feed(vad, noise(500), speech(160), noise(1500))), ["onset", "discard"]);
  const hummed = feed(vad, hum(2000));
  assert.ok(hummed.some(event => event.type === "discard" && event.noise), "hum recognised as noise");
  assert.equal(hummed.some(event => event.type === "speech"), false);
  assert.ok(vad.floorDb > -45, `floor rose to the hum: ${vad.floorDb}`);
});

test("while a reply plays, only clearly louder, longer speech barges in", () => {
  const echo = speech(1500, 0.008);
  const plain = new VoiceActivityDetector();
  assert.ok(types(feed(plain, noise(500), echo)).includes("speech"), "the same level counts as speech when nothing plays");

  const guarded = new VoiceActivityDetector();
  feed(guarded, noise(500));
  guarded.setEchoGuard(true);
  assert.equal(feed(guarded, echo, noise(300)).some(event => event.type === "speech"), false, "speaker echo doesn't interrupt");
  assert.equal(feed(guarded, speech(200), noise(400)).some(event => event.type === "speech"), false, "a short loud sound doesn't interrupt");
  const events = feed(guarded, speech(800));
  const onset = events.find(event => event.type === "onset")!;
  const barge = events.find(event => event.type === "speech") as Extract<VadEvent, { type: "speech" }>;
  assert.ok(barge?.bargeIn, "talking over the reply barges in");
  assert.ok(barge.at - onset.at >= 300, `needed ${barge.at - onset.at} ms`);
  assert.equal(guarded.guarded, false, "the guard ends with the interruption");
});

test("a turn ends at the maximum length even while talking", () => {
  const vad = new VoiceActivityDetector({ maxUtteranceMs: 2000 });
  const end = feed(vad, noise(500), speech(3000)).find(event => event.type === "end") as Extract<VadEvent, { type: "end" }>;
  assert.equal(end?.reason, "max");
});

test("resampling to 16 kHz keeps a tone and its timing, removes what can't be represented, and streams seamlessly", () => {
  for (const rate of [48_000, 44_100]) {
    const input = new Float32Array(rate);
    for (let index = 0; index < input.length; index++) input[index] = 0.5 * Math.sin(2 * Math.PI * 440 * index / rate);
    const output = new Resampler(rate).process(input);
    assert.ok(Math.abs(output.length - 16_000) <= 40, `${rate}: ${output.length} samples`);
    let worst = 0;
    for (let index = 100; index < output.length - 100; index++) worst = Math.max(worst, Math.abs(output[index] - 0.5 * Math.sin(2 * Math.PI * 440 * index / 16_000)));
    assert.ok(worst < 0.02, `${rate}: error ${worst}`);
  }
  const high = new Float32Array(48_000);
  for (let index = 0; index < high.length; index++) high[index] = 0.5 * Math.sin(2 * Math.PI * 12_000 * index / 48_000);
  const aliased = new Resampler(48_000).process(high).subarray(100);
  assert.ok(Math.sqrt(aliased.reduce((sum, value) => sum + value * value, 0) / aliased.length) < 0.01, "12 kHz is filtered, not folded down");

  const whole = new Resampler(48_000).process(high);
  const streamed = new Resampler(48_000);
  const pieces: number[] = [];
  for (let start = 0; start < high.length; start += 997) pieces.push(...streamed.process(high.subarray(start, start + 997)));
  assert.equal(pieces.length, whole.length);
  assert.ok(pieces.every((value, index) => Math.abs(value - whole[index]) < 1e-6));
});

test("PCM16 is clamped, little-endian, and survives the base64 round trip", () => {
  assert.deepEqual([...floatToPcm16([1.5, -1.5, 0, 0.5, Number.NaN])], [32767, -32768, 0, 16384, 0]);
  const bytes = pcm16ToBytes(new Int16Array([0x0102, -2]));
  assert.deepEqual([...bytes], [0x02, 0x01, 0xfe, 0xff]);
  const samples = Float32Array.from({ length: 1000 }, (_, index) => Math.sin(index / 7) * 0.9);
  const back = pcm16Base64ToFloat32(bytesToBase64(pcm16ToBytes(floatToPcm16(samples))));
  assert.equal(back.length, samples.length);
  assert.ok(back.every((value, index) => Math.abs(value - samples[index]) < 1 / 16_000));
  assert.deepEqual([...base64ToBytes(bytesToBase64(new Uint8Array([0, 255, 128])))], [0, 255, 128]);
});

test("upload queue and pre-roll keep sample order", () => {
  const queue = new PcmQueue();
  queue.push(new Int16Array([1, 2, 3]));
  queue.push(new Int16Array([4, 5]));
  assert.deepEqual([...queue.take(4)], [1, 2, 3, 4]);
  assert.deepEqual([...queue.take(9)], [5]);
  assert.equal(queue.length, 0);
  const recent = new RecentAudio(4);
  recent.push(new Int16Array([1, 2, 3]));
  recent.push(new Int16Array([4, 5, 6]));
  assert.deepEqual([...recent.snapshot()], [3, 4, 5, 6]);
});

test("saved preferences are validated", () => {
  assert.deepEqual(readPreferences('{"speed":9,"pause":"forever","web":"yes","voice":"hi-1","captions":false}'),
    { voice: "hi-1", speed: 1.3, pause: "normal", web: VOICE_WEB_DEFAULT, captions: false });
  assert.equal(readPreferences('{"web":false}').web, false, "a switch you turned off stays off");
  assert.equal(readPreferences("not json").pause, "normal");
});

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1";
const IPHONE_CHROME = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";
const IPAD_AS_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";

test("in the background, every iPhone browser pauses voice chat; Android and desktop browsers carry on", () => {
  assert.equal(voiceDevice(IPHONE, "iPhone", 5), "iphone");
  assert.equal(voiceDevice(IPHONE_CHROME, "iPhone", 5), "iphone");
  assert.equal(voiceDevice(IPAD_AS_MAC, "MacIntel", 5), "iphone");
  assert.equal(voiceDevice(IPAD_AS_MAC, "MacIntel", 0), "computer");
  assert.equal(voiceDevice(ANDROID, "Linux armv8l", 5), "android");
  assert.equal(voiceDevice(WINDOWS, "Win32", 0), "computer");
  assert.equal(hiddenPolicy("iphone"), "pause");
  assert.equal(hiddenPolicy("android"), "continue");
  assert.equal(hiddenPolicy("computer"), "continue");
});

test("voice chat says why it can't start and what to do, instead of stopping silently", () => {
  const signIn = voiceFailure({ status: 401, message: "Sign in to continue." }, "iphone");
  assert.equal(signIn.action, "signin");
  assert.match(signIn.text, /sign-in on this phone has expired/i);
  assert.match(voiceFailure({ status: 401 }, "computer").text, /in this browser/);
  assert.match(voiceFailure({ status: 404, message: "This voice session ended." }, "iphone").text, /ended.*Try again/);
  // The tunnel's own errors and unreadable pages: the server isn't answering, whatever text came back.
  for (const failure of [{ status: 502, message: "Bad gateway" }, { status: 530, message: "x" }, { network: true }, { status: 500 }]) {
    const shown = voiceFailure(failure, "iphone");
    assert.equal(shown.action, "retry");
    assert.match(shown.text, /server isn't answering/);
  }
  // Model Chat's own explanation is shown as it is.
  assert.equal(voiceFailure({ status: 503, message: "Voice chat needs its speech engine; run npm run setup:voice on the host." }, "computer").text,
    "Voice chat needs its speech engine; run npm run setup:voice on the host.");
  assert.match(voiceFailure({ timeout: true }, "android").text, /20 seconds/);
  assert.match(voiceFailure({ status: 429, message: "Too many" }, "computer").text, /busy/);
  // A blocked microphone: where to allow it on that device.
  assert.match(voiceFailure({ name: "NotAllowedError" }, "iphone").text, /Settings › Apps › Safari/);
  assert.match(voiceFailure({ name: "NotAllowedError" }, "android").text, /left of the address bar › Permissions/);
  assert.match(voiceFailure({ name: "SecurityError" }, "computer").text, /allow the microphone/);
  assert.match(voiceFailure({ name: "NotFoundError" }, "computer").text, /No microphone/);
  assert.match(voiceFailure({ name: "NotReadableError" }, "iphone").text, /in use by another app/);
  assert.match(voiceFailure({ name: "WeirdError" }, "iphone").text, /\(WeirdError\)\. Tap Try again/);
});

test("a tap on Voice chat that can't start it explains why; while models load it opens", () => {
  const ready = { loading: false, replyRunning: false, modelsLoading: false, models: 3, modelAvailable: true };
  assert.equal(voiceBlocked(ready), null);
  assert.equal(voiceBlocked({ ...ready, modelsLoading: true, models: 0, modelAvailable: false }), null);
  assert.equal(voiceBlocked({ ...ready, loading: true })?.step, "loading");
  assert.equal(voiceBlocked({ ...ready, replyRunning: true })?.step, "reply");
  assert.equal(voiceBlocked({ ...ready, models: 0, modelAvailable: false })?.step, "models");
  assert.equal(voiceBlocked({ ...ready, modelAvailable: false })?.step, "model");
  assert.match(voiceBlocked({ ...ready, replyRunning: true })!.text, /stop it/);
});

test("on return, voice chat shows the answer that went on in the background, and says when the question never reached the host", () => {
  const away = { chatId: "chat-1", messageId: "answer-2" };
  assert.equal(awayCaption(null, { id: "answer-2", text: "Hi.", status: "complete" }), "");
  // The previous answer in the same chat is never shown as this one.
  assert.equal(awayCaption(away, { id: "answer-1", text: "An older answer.", status: "complete" }), "Still answering in the chat\u2026");
  assert.equal(awayCaption(away, null), "Still answering in the chat\u2026");
  assert.equal(awayCaption(away, { id: "answer-2", text: "Paris is", status: "streaming" }), "Still answering in the chat\u2026 Paris is");
  assert.equal(awayCaption(away, { id: "answer-2", text: "Paris is the capital.", status: "complete" }), "Answered while Model Chat was in the background: Paris is the capital.");
  assert.match(awayCaption(away, { id: "answer-2", text: "", status: "error" }), /stopped while Model Chat was in the background/);
  assert.match(awayCaption("lost", { id: "answer-1", text: "An older answer.", status: "complete" }), /may not have been answered.*ask again/);
});

test("dictated words go in at the cursor, with spaces where needed, within the message limit", () => {
  assert.deepEqual(insertDictation("", 0, 0, "  hello   there "), { draft: "hello there", caret: 11, cut: false });
  assert.deepEqual(insertDictation("Before after", 7, 7, "dinosaurs can fly"), { draft: "Before dinosaurs can fly after", caret: 25, cut: false });
  assert.deepEqual(insertDictation("Say hi", 6, 6, "please"), { draft: "Say hi please", caret: 13, cut: false });
  // Replaces a selection; no extra space before punctuation or the Devanagari full stop.
  assert.equal(insertDictation("I like cats.", 7, 11, "dogs").draft, "I like dogs.");
  assert.equal(insertDictation("नमस्ते।", 6, 6, "दोस्त").draft, "नमस्ते दोस्त।");
  // A cursor beyond the text counts as the end; nothing heard changes nothing.
  assert.equal(insertDictation("abc", 99, 99, "d").draft, "abc d");
  assert.deepEqual(insertDictation("abc", 1, 2, "   "), { draft: "abc", caret: 2, cut: false });
  // Within the limit: the words are cut to fit, and the caller says so.
  assert.deepEqual(insertDictation("12345", 5, 5, "six seven", 10), { draft: "12345 six ", caret: 10, cut: true });
});

test("Dictate's failures say what to do in Dictate's own terms", () => {
  assert.match(voiceFailure({ status: 404 }, "iphone", "dictation").text, /^Dictation's session ended.*Tap the microphone/);
  assert.match(voiceFailure({ status: 413, message: "too long" }, "computer", "dictation").text, /at most 115 seconds/);
  assert.match(voiceFailure({ name: "NotAllowedError" }, "iphone", "dictation").text, /Settings › Apps › Safari.*Then tap the microphone again\./);
  assert.match(voiceFailure({ timeout: true }, "android", "dictation").text, /20 seconds.*tap the microphone again/);
  assert.match(voiceFailure({ name: "WeirdError" }, "computer", "dictation").text, /^Dictation stopped \(WeirdError\)\. Tap the microphone again\.$/);
  assert.equal(voiceFailure({ status: 401 }, "iphone", "dictation").action, "signin");
  // Voice chat's wording is unchanged.
  assert.match(voiceFailure({ name: "NotFoundError" }, "computer").text, /then tap Try again\.$/);
});

test("speech played while hidden is the scheduled sentences overlapping the time the audio clock moved", () => {
  const scheduled = [{ start: 10, end: 12 }, { start: 12, end: 15.5 }, { start: 16, end: 18 }];
  assert.equal(overlapSeconds(scheduled, 11, 20), 6.5);
  // The clock stopped at 13 (interrupted): 2 s played of the 6.5 s due.
  assert.equal(overlapSeconds(scheduled, 11, 13), 2);
  assert.equal(overlapSeconds(scheduled, 20, 30), 0);
  assert.equal(overlapSeconds([], 0, 10), 0);
});
