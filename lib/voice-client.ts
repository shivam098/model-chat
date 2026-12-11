/**
 * Voice mode's browser-side signal helpers, free of DOM and React so they can be unit tested: a voice-activity detector that
 * decides when you start and stop talking (and when you talk over a reply), a streaming resampler to 16 kHz, PCM16 and base64
 * conversions, and small helpers for preferences, camera frames and captions.
 */
import type { VoiceTiming } from "./contracts";

/** What the host's speech recogniser takes: mono 16-bit PCM at 16 kHz, little-endian. */
export const VOICE_SAMPLE_RATE = 16_000;
/** Silence that ends your turn, for each "pause before I answer" choice. */
export const PAUSE_PRESETS = { short: 700, normal: 1000, long: 1500 } as const;
export type PausePreset = keyof typeof PAUSE_PRESETS;
/** Whether spoken replies may search the web until you turn it off (only offered where web search is on for the account). */
export const VOICE_WEB_DEFAULT = true;
export const VOICE_SPEED = { min: 0.8, max: 1.3, step: 0.05, default: 1 } as const;
/** Audio kept from just before speech was detected, so the first syllable isn't cut off. */
export const PRE_ROLL_MS = 300;
/** While you talk, audio goes up about this often. */
export const CHUNK_SAMPLES = VOICE_SAMPLE_RATE / 5;
/** The largest upload the host accepts is 64 KB; 32,000 samples (64,000 bytes) stays under it. */
export const MAX_CHUNK_SAMPLES = 32_000;
/** Camera and screen frames: longest side and JPEG quality. */
export const FRAME_MAX_SIDE = 1280;
export const FRAME_QUALITY = 0.8;
export const VOICE_PREFERENCES_KEY = "modelchat:voice";

/** Loudness of a stretch of samples in dB relative to full scale (about -120 for digital silence, 0 for a full-scale square wave). */
export function levelDb(samples: ArrayLike<number>, start = 0, end = samples.length) {
  let sum = 0;
  for (let index = start; index < end; index++) sum += samples[index] * samples[index];
  return end > start ? 10 * Math.log10(sum / (end - start) + 1e-12) : -120;
}
/** A level in dB as 0..1 for the orb: quiet rooms sit near 0, ordinary speech around 0.6-0.9. */
export function orbLevel(db: number) {
  return Math.max(0, Math.min(1, (db + 62) / 44));
}

export interface VadOptions {
  /** Silence after speech that ends the turn. */
  silenceMs: number;
  /** Speech needed before a sound counts as you talking (coughs and clicks are shorter). */
  minSpeechMs: number;
  /** Silence mid-utterance after which the host may start transcribing early. */
  pauseMs: number;
  maxUtteranceMs: number;
  /** A possible start of speech is forgotten after this much silence before it reached minSpeechMs. */
  candidateGapMs: number;
  frameMs: number;
  /** The first moments after the microphone starts only teach the noise floor. */
  warmupMs: number;
  initialFloorDb: number;
  maxFloorDb: number;
  /** How slowly the noise floor follows a room that gets louder. */
  floorRiseMs: number;
  startMarginDb: number;
  minStartDb: number;
  /** Lower than the start threshold (hysteresis), so the soft ends of words don't count as silence. */
  continueMarginDb: number;
  minContinueDb: number;
  /** While a reply plays, only clearly louder sound held for bargeInMs counts as you talking over it (not the speaker's echo). */
  bargeInMarginDb: number;
  minBargeInDb: number;
  bargeInMs: number;
  bargeInGapMs: number;
  /** Sound whose level hardly varies (a fan, a hum) isn't speech: below this spread in dB it becomes the new noise floor. */
  steadyNoiseDb: number;
}
export const VAD_DEFAULTS: VadOptions = {
  silenceMs: PAUSE_PRESETS.normal,
  minSpeechMs: 300,
  pauseMs: 350,
  maxUtteranceMs: 60_000,
  candidateGapMs: 500,
  frameMs: 20,
  warmupMs: 250,
  initialFloorDb: -65,
  maxFloorDb: -30,
  floorRiseMs: 2000,
  startMarginDb: 12,
  minStartDb: -50,
  continueMarginDb: 6,
  minContinueDb: -56,
  bargeInMarginDb: 20,
  minBargeInDb: -40,
  bargeInMs: 300,
  bargeInGapMs: 150,
  steadyNoiseDb: 1.5,
};
/** Times are in ms of audio processed by the detector (its own clock), so results don't depend on when frames arrive. */
export type VadEvent =
  | { type: "onset"; at: number }
  | { type: "speech"; at: number; bargeIn: boolean }
  | { type: "discard"; at: number; noise: boolean }
  | { type: "pause"; at: number }
  | { type: "resume"; at: number }
  | { type: "end"; at: number; reason: "silence" | "max"; silenceMs: number };
export type VadPhase = "idle" | "candidate" | "speech";

/**
 * Energy-based voice-activity detection on ~20 ms frames with an adaptive noise floor. A frame above the start threshold opens
 * a candidate ("onset"); it becomes speech once minSpeechMs of it is voiced ("speech"), or is dropped ("discard"). In speech,
 * pauseMs of silence emits "pause" (and voice afterwards "resume"), silenceMs ends the turn ("end"), as does maxUtteranceMs.
 * With the echo guard on (a reply is playing), starting needs bargeInMarginDb above the floor for bargeInMs.
 */
export class VoiceActivityDetector {
  readonly options: VadOptions;
  phase: VadPhase = "idle";
  /** Audio processed so far, in ms. */
  time = 0;
  floorDb: number;
  lastDb = -120;
  private echoGuard = false;
  private warmUntil: number;
  private onsetAt = 0;
  private lastVoicedEnd = 0;
  private voicedMs = 0;
  private paused = false;
  private levels: number[] = [];

  constructor(options: Partial<VadOptions> = {}) {
    this.options = { ...VAD_DEFAULTS, ...options };
    this.floorDb = this.options.initialFloorDb;
    this.warmUntil = this.options.warmupMs;
  }
  setSilence(ms: number) { this.options.silenceMs = ms; }
  setEchoGuard(on: boolean) { this.echoGuard = on; }
  get guarded() { return this.echoGuard; }
  /** Forgets the current utterance; the learned noise floor stays. */
  reset() {
    this.phase = "idle";
    this.paused = false;
    this.voicedMs = 0;
    this.levels = [];
  }
  /** After the microphone (re)starts: its first moments only teach the floor. */
  restart() {
    this.reset();
    this.warmUntil = this.time + this.options.warmupMs;
  }
  /** Ends the current utterance now (a tap, mute): what it was and how long it has been silent. */
  cut(): { phase: VadPhase; silenceMs: number } {
    const result = { phase: this.phase, silenceMs: this.phase === "idle" ? 0 : this.time - this.lastVoicedEnd };
    this.reset();
    return result;
  }
  startThreshold() {
    const o = this.options;
    return this.echoGuard ? this.bargeThreshold() : Math.max(this.floorDb + o.startMarginDb, o.minStartDb);
  }
  continueThreshold() { return Math.max(this.floorDb + this.options.continueMarginDb, this.options.minContinueDb); }
  bargeThreshold() { return Math.max(this.floorDb + this.options.bargeInMarginDb, this.options.minBargeInDb); }

  process(samples: ArrayLike<number>, sampleRate: number): VadEvent[] {
    const events: VadEvent[] = [];
    const frame = Math.max(1, Math.round(sampleRate * this.options.frameMs / 1000));
    for (let start = 0; start < samples.length; start += frame) {
      const end = Math.min(samples.length, start + frame);
      this.step(levelDb(samples, start, end), (end - start) / sampleRate * 1000, events);
    }
    return events;
  }

  private step(db: number, ms: number, events: VadEvent[]) {
    const o = this.options;
    const frameStart = this.time;
    this.time += ms;
    this.lastDb = db;
    if (this.time <= this.warmUntil) {
      if (this.phase === "idle") this.adapt(db, ms);
      return;
    }
    if (this.phase === "idle") {
      if (db < this.startThreshold()) { this.adapt(db, ms); return; }
      this.phase = "candidate";
      this.onsetAt = frameStart;
      this.voicedMs = ms;
      this.lastVoicedEnd = this.time;
      this.levels = [db];
      this.paused = false;
      events.push({ type: "onset", at: frameStart });
      this.confirm(events);
      return;
    }
    if (this.phase === "candidate") {
      const guarded = this.echoGuard;
      if (db >= (guarded ? this.bargeThreshold() : this.continueThreshold())) {
        this.voicedMs += ms;
        this.lastVoicedEnd = this.time;
        this.levels.push(db);
      }
      if (this.time - this.lastVoicedEnd >= (guarded ? o.bargeInGapMs : o.candidateGapMs)) {
        this.reset();
        events.push({ type: "discard", at: this.time, noise: false });
        return;
      }
      this.confirm(events);
      return;
    }
    if (db >= this.continueThreshold()) {
      this.voicedMs += ms;
      this.lastVoicedEnd = this.time;
      if (this.paused) { this.paused = false; events.push({ type: "resume", at: frameStart }); }
    }
    const silence = this.time - this.lastVoicedEnd;
    if (!this.paused && silence >= o.pauseMs) { this.paused = true; events.push({ type: "pause", at: this.time }); }
    if (silence >= o.silenceMs) this.finish(events, "silence");
    else if (this.time - this.onsetAt >= o.maxUtteranceMs) this.finish(events, "max");
  }
  private confirm(events: VadEvent[]) {
    const o = this.options;
    const guarded = this.echoGuard;
    if (this.voicedMs < (guarded ? o.bargeInMs : o.minSpeechMs)) return;
    if (spread(this.levels) < o.steadyNoiseDb) {
      this.floorDb = Math.min(o.maxFloorDb, this.levels.reduce((sum, value) => sum + value, 0) / this.levels.length);
      this.reset();
      events.push({ type: "discard", at: this.time, noise: true });
      return;
    }
    this.phase = "speech";
    this.paused = false;
    this.echoGuard = false;
    events.push({ type: "speech", at: this.time, bargeIn: guarded });
  }
  private finish(events: VadEvent[], reason: "silence" | "max") {
    events.push({ type: "end", at: this.time, reason, silenceMs: this.time - this.lastVoicedEnd });
    this.reset();
  }
  private adapt(db: number, ms: number) {
    const o = this.options;
    if (db < this.floorDb) this.floorDb += (db - this.floorDb) * Math.min(1, ms / 100);
    // While a reply plays the floor never rises, so the speaker's own echo can't lower the bar for barging in.
    else if (!this.echoGuard) this.floorDb += (db - this.floorDb) * Math.min(1, ms / o.floorRiseMs);
    this.floorDb = Math.max(-100, Math.min(o.maxFloorDb, this.floorDb));
  }
}
function spread(values: number[]) {
  if (values.length < 2) return Infinity;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
}

/**
 * Streaming sample-rate conversion (usually 48 or 44.1 kHz to 16 kHz): a windowed-sinc low-pass below the new Nyquist rate,
 * then linear interpolation. Its delay is compensated, so output sample n is the input at time n / outputRate.
 */
export class Resampler {
  private readonly step: number;
  private readonly taps: Float32Array | null;
  private history: Float32Array;
  private position: number;
  private tail = 0;
  constructor(readonly inputRate: number, readonly outputRate = VOICE_SAMPLE_RATE) {
    this.step = inputRate / outputRate;
    if (inputRate > outputRate) {
      const half = Math.ceil(8 * this.step);
      const count = 2 * half + 1;
      const cutoff = 0.45 / this.step;
      const taps = new Float32Array(count);
      let sum = 0;
      for (let index = 0; index < count; index++) {
        const n = index - half;
        const sinc = n === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * n) / (Math.PI * n);
        taps[index] = sinc * (0.54 - 0.46 * Math.cos(2 * Math.PI * index / (count - 1)));
        sum += taps[index];
      }
      for (let index = 0; index < count; index++) taps[index] /= sum;
      this.taps = taps;
      this.history = new Float32Array(count - 1);
      this.position = half;
    } else {
      this.taps = null;
      this.history = new Float32Array(0);
      this.position = 0;
    }
  }
  process(input: Float32Array): Float32Array {
    if (this.step === 1) return input.slice();
    if (!input.length) return new Float32Array(0);
    const filtered = this.taps ? this.filter(input) : input;
    const out = new Float32Array(Math.max(0, Math.ceil((filtered.length - this.position) / this.step) + 1));
    let count = 0;
    let position = this.position;
    while (Math.floor(position) + 1 < filtered.length) {
      const index = Math.floor(position);
      const before = index < 0 ? this.tail : filtered[index];
      out[count++] = before + (filtered[index + 1] - before) * (position - index);
      position += this.step;
    }
    this.position = position - filtered.length;
    this.tail = filtered[filtered.length - 1];
    return out.subarray(0, count);
  }
  private filter(input: Float32Array) {
    const taps = this.taps!;
    const kept = this.history.length;
    const joined = new Float32Array(kept + input.length);
    joined.set(this.history);
    joined.set(input, kept);
    const out = new Float32Array(input.length);
    for (let k = 0; k < input.length; k++) {
      let sum = 0;
      for (let j = 0; j < taps.length; j++) sum += taps[j] * joined[kept + k - j];
      out[k] = sum;
    }
    this.history = joined.slice(joined.length - kept);
    return out;
  }
}

export function floatToPcm16(samples: ArrayLike<number>): Int16Array {
  const out = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index++) {
    const value = Math.max(-1, Math.min(1, samples[index] || 0));
    out[index] = value < 0 ? Math.round(value * 32768) : Math.round(value * 32767);
  }
  return out;
}
/** Int16 samples as little-endian bytes, whatever the platform's byte order. */
export function pcm16ToBytes(samples: Int16Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < samples.length; index++) view.setInt16(index * 2, samples[index], true);
  return bytes;
}
export function pcm16BytesToFloat32(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(Math.floor(bytes.byteLength / 2));
  for (let index = 0; index < out.length; index++) out[index] = view.getInt16(index * 2, true) / 32768;
  return out;
}
export function bytesToBase64(bytes: Uint8Array) {
  let text = "";
  for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(text);
}
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index);
  return bytes;
}
/** A speech chunk from the host (base64 Int16 little-endian mono) as samples for an AudioBuffer. */
export function pcm16Base64ToFloat32(base64: string) {
  return pcm16BytesToFloat32(base64ToBytes(base64));
}

/** PCM waiting to be uploaded, taken out in chunks. */
export class PcmQueue {
  private parts: Int16Array[] = [];
  length = 0;
  push(samples: Int16Array) {
    if (!samples.length) return;
    this.parts.push(samples);
    this.length += samples.length;
  }
  take(count: number): Int16Array {
    const out = new Int16Array(Math.min(count, this.length));
    let filled = 0;
    while (filled < out.length) {
      const head = this.parts[0];
      const used = Math.min(head.length, out.length - filled);
      out.set(head.subarray(0, used), filled);
      filled += used;
      if (used === head.length) this.parts.shift();
      else this.parts[0] = head.subarray(used);
    }
    this.length -= out.length;
    return out;
  }
  clear() { this.parts = []; this.length = 0; }
}
/** The most recent audio (the pre-roll), always kept while listening. */
export class RecentAudio {
  private readonly buffer: Int16Array;
  private end = 0;
  private filled = 0;
  constructor(readonly capacity: number) { this.buffer = new Int16Array(capacity); }
  push(samples: Int16Array) {
    const source = samples.length > this.capacity ? samples.subarray(samples.length - this.capacity) : samples;
    for (let index = 0; index < source.length; index++) {
      this.buffer[this.end] = source[index];
      this.end = (this.end + 1) % this.capacity;
    }
    this.filled = Math.min(this.capacity, this.filled + source.length);
  }
  snapshot(): Int16Array {
    const out = new Int16Array(this.filled);
    const start = (this.end - this.filled + this.capacity) % this.capacity;
    for (let index = 0; index < this.filled; index++) out[index] = this.buffer[(start + index) % this.capacity];
    return out;
  }
  clear() { this.end = 0; this.filled = 0; }
}

/** Splits a streamed NDJSON body into complete lines. */
export class LineSplitter {
  private buffer = "";
  push(text: string) {
    this.buffer += text;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    return lines.filter(line => line.trim());
  }
  flush() {
    const rest = this.buffer;
    this.buffer = "";
    return rest.trim() ? [rest] : [];
  }
}

/** Retry delay with jitter: about 250 ms, 500 ms, 1 s… up to 4 s. */
export function backoffMs(attempt: number, random = Math.random()) {
  return Math.round(Math.min(4000, 250 * 2 ** attempt) * (0.75 + random * 0.5));
}
/** Frame size that keeps the picture's shape with its longest side at most `max`. */
export function fitWithin(width: number, height: number, max = FRAME_MAX_SIDE) {
  const scale = Math.min(1, max / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
/** Phones and tablets: a camera with front and back, and no screen sharing. */
export function isPhoneLike(userAgent: string, platform: string, touchPoints: number) {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent) || (platform === "MacIntel" && touchPoints > 1);
}
/** iPhones and iPads (Safari, and Chrome and Edge, which use Safari's engine there), including iPads that report a Mac. */
export function isAppleMobile(userAgent: string, platform: string, touchPoints: number) {
  return /iPhone|iPad|iPod/i.test(userAgent) || (platform === "MacIntel" && touchPoints > 1);
}
export type VoiceDevice = "iphone" | "android" | "computer";
export function voiceDevice(userAgent: string, platform: string, touchPoints: number): VoiceDevice {
  if (isAppleMobile(userAgent, platform, touchPoints)) return "iphone";
  return isPhoneLike(userAgent, platform, touchPoints) ? "android" : "computer";
}
/**
 * What voice mode does while the page isn't on screen. Every iPhone browser mutes the microphone then (WebKit stops page capture in
 * the background; only native apps may record there), so voice mode pauses and picks up again on return. Other browsers keep
 * delivering microphone audio to a page in the background, so voice mode carries on listening, answering and speaking.
 */
export function hiddenPolicy(device: VoiceDevice): "pause" | "continue" {
  return device === "iphone" ? "pause" : "continue";
}
export interface VoiceFailure {
  /** The HTTP status of a failed request to Model Chat. */
  status?: number;
  /** A DOMException's name (microphone, sound) or the error's class. */
  name?: string;
  /** Model Chat's own message for the failure, when it sent one. */
  message?: string;
  /** No answer at all: the network or the tunnel. */
  network?: boolean;
  timeout?: boolean;
}
/**
 * The reason voice mode (or Dictate, `kind` "dictation") can't start or carry on, in plain words with what to do next, and what its
 * button does: try again, or sign in again (an expired sign-in can't be fixed by trying again).
 */
export function voiceFailure(failure: VoiceFailure, device: VoiceDevice, kind: "voice" | "dictation" = "voice"): { text: string; action: "retry" | "signin" } {
  const { status, name } = failure;
  const here = device === "computer" ? "in this browser" : "on this phone";
  const dictation = kind === "dictation";
  const again = dictation ? "tap the microphone again" : "tap Try again";
  if (status === 401) return { text: `Your sign-in ${here} has expired. Sign in again, then ${dictation ? "dictate again" : "open voice chat"}.`, action: "signin" };
  if (status === 404) {
    return { text: dictation ? "Dictation's session ended on Model Chat's side (the server may have restarted). Tap the microphone to dictate again."
      : "This voice chat ended on Model Chat's side (it was idle, or the server restarted). Tap Try again to start a new one.", action: "retry" };
  }
  if (status === 413 && dictation) return { text: `One dictation can be at most ${DICTATION_MAX_MS / 1000} seconds. Tap the microphone to carry on in another one.`, action: "retry" };
  if (status === 429) return { text: "Model Chat is busy with too many requests right now. Try again in a minute.", action: "retry" };
  if (failure.timeout) return { text: `Model Chat didn't answer within 20 seconds. Check your connection, then ${again}.`, action: "retry" };
  // The tunnel's own errors (Cloudflare 502, 504, 520–530) mean Model Chat itself didn't answer, whatever page came back.
  const tunnel = status === 502 || status === 504 || (status !== undefined && status >= 520 && status <= 530);
  if (failure.network || tunnel || (status !== undefined && status >= 500 && !failure.message)) {
    return { text: "Model Chat's server isn't answering: it may be restarting, or its link may have changed. Try again in a minute; if it keeps happening, open Model Chat again from its link.", action: "retry" };
  }
  if (status !== undefined && failure.message) return { text: failure.message, action: "retry" };
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    const how = device === "iphone" ? "On iPhone: Settings › Apps › Safari (or Chrome) › Microphone, or in Safari tap aA › Website Settings › Microphone."
      : device === "android" ? "In Chrome: tap the icon left of the address bar › Permissions › Microphone."
      : "Click the icon at the left of the address bar and allow the microphone.";
    return { text: `The microphone is blocked for Model Chat. ${how} Then ${again}.`, action: "retry" };
  }
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") return { text: `No microphone was found. Connect one, then ${again}.`, action: "retry" };
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") return { text: `The microphone is in use by another app (a call or a recorder). Close it, then ${again}.`, action: "retry" };
  const what = dictation ? "Dictation" : "Voice chat";
  return { text: `${what} stopped${failure.message ? `: ${failure.message}` : name ? ` (${name})` : ""}. ${again[0].toUpperCase()}${again.slice(1)}.`, action: "retry" };
}
/** Dictate with this PC's speech engine: at most this long (the host keeps at most 2 minutes of one turn's audio). */
export const DICTATION_MAX_MS = 115_000;
/** It stops by itself after this much silence following speech. */
export const DICTATION_SILENCE_MS = 1500;
/** No speech at all this long after it started: it stops without transcribing (Whisper can invent words from silence). */
export const DICTATION_QUIET_MS = 8000;
/**
 * Puts dictated words into the message at the cursor (replacing a selection), with a space either side where needed, and within
 * `max` characters. Returns the new text, where the cursor goes, and whether the words were cut to fit.
 */
export function insertDictation(draft: string, start: number, end: number, text: string, max = Number.POSITIVE_INFINITY) {
  const from = Math.max(0, Math.min(start, draft.length));
  const to = Math.max(from, Math.min(end, draft.length));
  const before = draft.slice(0, from);
  const after = draft.slice(to);
  const words = text.replace(/\s+/g, " ").trim();
  if (!words) return { draft, caret: to, cut: false };
  let insert = `${before && !/\s$/.test(before) ? " " : ""}${words}${after && !/^[\s.,!?;:)\]}\u0964]/.test(after) ? " " : ""}`;
  const room = max - before.length - after.length;
  const cut = insert.length > room;
  if (cut) insert = insert.slice(0, Math.max(0, room));
  return { draft: before + insert + after, caret: before.length + insert.length, cut };
}
/**
 * Why the Voice chat button can't start voice chat right now, if it can't; `step` names it for the diagnostic. While the model list
 * is still loading it can: voice chat opens and the list is ready long before the first answer.
 */
export function voiceBlocked(state: { loading: boolean; replyRunning: boolean; modelsLoading: boolean; models: number; modelAvailable: boolean }) {
  if (state.loading) return { step: "loading" as const, text: "Voice chat can start once this chat has finished loading. Tap it again in a moment." };
  if (state.replyRunning) return { step: "reply" as const, text: "A reply is still being written. Wait for it to finish, or stop it, then tap Voice chat." };
  if (state.modelsLoading) return null;
  if (!state.models) return { step: "models" as const, text: "Model Chat can't reach your Copilot models right now, so voice chat couldn't answer. Check Account & connection, then tap Voice chat again." };
  if (!state.modelAvailable) return { step: "model" as const, text: "This chat's model isn't available any more. Choose another model, then tap Voice chat." };
  return null;
}
/**
 * The page went to the background during a reply: the answer that carries on and is saved on the host, or "lost" when the host
 * hadn't started it yet (that turn is dropped).
 */
export type VoiceAway = { chatId: string; messageId: string } | "lost";
/** What voice chat shows on return about that reply, from the chat's latest saved answer. */
export function awayCaption(away: VoiceAway | null, last: { id: string; text: string; status: string } | null | undefined) {
  if (!away) return "";
  if (away === "lost") return "Your last question may not have been answered: Model Chat went to the background before the answer started. Check the chat, or ask again.";
  if (last?.id !== away.messageId) return "Still answering in the chat\u2026";
  if (last.status === "streaming") return `Still answering in the chat\u2026${last.text ? ` ${captionTail(last.text, 280)}` : ""}`;
  if (last.text) return `Answered while Model Chat was in the background: ${captionTail(last.text, 600)}`;
  return "The answer stopped while Model Chat was in the background. What was saved is in the chat.";
}
/**
 * Seconds of the scheduled speech segments (AudioContext time) that fall within [from, to]: what was played while the page was hidden,
 * when `to` is where the context's clock got to (it stops while the context is interrupted).
 */
export function overlapSeconds(segments: readonly { start: number; end: number }[], from: number, to: number) {
  let total = 0;
  for (const { start, end } of segments) total += Math.max(0, Math.min(end, to) - Math.max(start, from));
  return Math.round(total * 10) / 10;
}
/** The tip added when Dictate (the microphone by the attach button) stops or fails, since it's easily mistaken for voice chat. */
export const VOICE_CHAT_HINT = "For a spoken conversation, use Voice chat: the waveform button beside Send.";
/** The end of the reply spoken so far, cut at a word, for the live caption. */
export function captionTail(text: string, max = 280) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(clean.length - max);
  const space = cut.indexOf(" ");
  return `…${space > 0 && space < 40 ? cut.slice(space + 1) : cut}`;
}

export interface VoicePreferences {
  voice: string | null;
  speed: number;
  pause: PausePreset;
  web: boolean;
  captions: boolean;
}
/** Saved voice-mode preferences (UI choices only), with anything missing or invalid replaced by the defaults. */
export function readPreferences(raw: string | null): VoicePreferences {
  let saved: Partial<Record<keyof VoicePreferences, unknown>> = {};
  try { if (raw) saved = JSON.parse(raw) ?? {}; } catch { /* Defaults below. */ }
  const speed = typeof saved.speed === "number" && Number.isFinite(saved.speed) ? saved.speed : VOICE_SPEED.default;
  return {
    voice: typeof saved.voice === "string" && saved.voice ? saved.voice : null,
    speed: Math.round(Math.max(VOICE_SPEED.min, Math.min(VOICE_SPEED.max, speed)) * 100) / 100,
    pause: typeof saved.pause === "string" && saved.pause in PAUSE_PRESETS ? saved.pause as PausePreset : "normal",
    web: typeof saved.web === "boolean" ? saved.web : VOICE_WEB_DEFAULT,
    captions: typeof saved.captions === "boolean" ? saved.captions : true,
  };
}
/** The saved voice if the host still has it, else the host's default, else the first one. */
export function chooseVoice(preferred: string | null, voices: { id: string }[], fallback: string | null) {
  if (preferred && voices.some(voice => voice.id === preferred)) return preferred;
  if (fallback && voices.some(voice => voice.id === fallback)) return fallback;
  return voices[0]?.id ?? fallback ?? null;
}

/** One spoken turn's client timings (performance.now(), ms) for latency tests; read them from window.__modelChatVoice. */
export interface VoiceTurnMetrics {
  turn: string;
  /** Speech first detected (before the pre-roll was added). */
  onset: number;
  /** Long enough to be speech: uploads and the model warm-up start. */
  confirmed?: number;
  /** The last voiced audio. */
  speechEnd?: number;
  /** When the detector decided the turn was over. */
  turnEnd?: number;
  endReason?: "silence" | "max" | "manual" | "mute";
  chunks: number;
  bytes: number;
  frame: boolean;
  finishSent?: number;
  transcript?: number;
  text?: string;
  language?: "en" | "hi";
  firstDelta?: number;
  firstSpeechReceived?: number;
  /** When the first reply audio actually started playing. */
  firstAudioStart?: number;
  done?: number;
  timing?: VoiceTiming;
  /** "background": the page went to the background mid-reply; the reply finished on the host and is in the chat. */
  outcome?: "done" | "empty" | "error" | "cancelled" | "dropped" | "background";
  error?: string;
}
/** Seconds from the end of your speech to the start of the spoken answer, if both are known. */
export function answerDelaySeconds(turn: Pick<VoiceTurnMetrics, "speechEnd" | "firstAudioStart">) {
  return turn.speechEnd !== undefined && turn.firstAudioStart !== undefined ? Math.max(0, (turn.firstAudioStart - turn.speechEnd) / 1000) : null;
}

/** When a camera or screen picture was taken, in this device's own time, for its file name: "2026-12-04 15-23-07". */
export function localStamp(date = new Date()) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}
