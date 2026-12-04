import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PcmQueue, RecentAudio, Resampler, VoiceActivityDetector, base64ToBytes, bytesToBase64, floatToPcm16, pcm16Base64ToFloat32,
  pcm16ToBytes, readPreferences, VOICE_WEB_DEFAULT, type VadEvent,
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
