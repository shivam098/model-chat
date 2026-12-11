"use client";

import { useEffect, useRef, useState } from "react";
import { Camera, CameraOff, Captions, CaptionsOff, LoaderCircle, Mic, MicOff, PhoneOff, RefreshCw, ScreenShare, Settings2, SwitchCamera, Volume2, X } from "lucide-react";
import type { Model, VoiceStatus, VoiceStreamEvent } from "@/lib/contracts";
import { modelLabel } from "@/lib/model-label";
import {
  CHUNK_SAMPLES, FRAME_QUALITY, LineSplitter, MAX_CHUNK_SAMPLES, PAUSE_PRESETS, PRE_ROLL_MS, PcmQueue, RecentAudio, Resampler, VOICE_PREFERENCES_KEY,
  VOICE_SAMPLE_RATE, VOICE_SPEED, VoiceActivityDetector, localStamp, answerDelaySeconds, backoffMs, captionTail, chooseVoice, fitWithin, floatToPcm16,
  awayCaption, hiddenPolicy, isPhoneLike, overlapSeconds, levelDb, orbLevel, pcm16Base64ToFloat32, pcm16ToBytes, readPreferences, voiceDevice, voiceFailure, type PausePreset, type VadEvent,
  type VoiceAway, type VoiceDevice, type VoicePreferences, type VoiceTurnMetrics,
} from "@/lib/voice-client";

export type Api = <T>(url: string, init?: RequestInit) => Promise<T>;
export type VoicePhase = "connecting" | "listening" | "thinking" | "speaking" | "paused" | "reconnecting" | "error";
type Visual = "off" | "camera" | "screen";
type Facing = "user" | "environment";
export interface VoiceModeProps {
  /** Created and resumed inside the tap that opened voice mode (see unlockVoiceAudio); the opener closes it afterwards. */
  audio: AudioContext;
  status: VoiceStatus;
  api: Api;
  /** POSTs and returns the reply stream; a failure before the stream starts throws like `api`. */
  openStream: (url: string, init: RequestInit) => Promise<Response>;
  ensureChat: () => Promise<{ id: string }>;
  refreshChat: (chatId: string) => Promise<void>;
  models: Model[];
  model: string;
  thinking: string | null;
  onModel: (id: string) => void;
  onClose: () => void;
  /** Sign-in and workspace problems, which the chat app handles. */
  onError: (error: unknown) => void;
  /** The open chat's latest answer: a reply that went on while the page was in the background is shown from here on return. */
  lastAnswer?: { id: string; chatId: string; text: string; status: string } | null;
  /** iPhone: the tap set Safari's audio session to "play-and-record", so answers keep speaking in the background (the opener resets it). */
  speakHidden?: boolean;
}
/** What the problem block offers: Try again, Sign in again (an expired sign-in), or only closing voice chat. */
export interface VoiceProblem { text: string; action: "retry" | "signin" | "none" }
type DiagnosticStep = "open" | "session" | "permission" | "wake" | "tap" | "capture" | "sound" | "models" | "model" | "reply" | "loading";
const clean = (text: string | null | undefined, max: number) => (text ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, max) || null;
function standaloneApp() {
  return Boolean(window.matchMedia?.("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone);
}
export function thisDevice(): VoiceDevice { return voiceDevice(navigator.userAgent, navigator.platform, navigator.maxTouchPoints); }
type AudioSessionType = "auto" | "playback" | "play-and-record";
interface DomAudioSession { type: string; state?: string }
function domAudioSession(): DomAudioSession | null {
  if (typeof navigator === "undefined") return null;
  const session = (navigator as Navigator & { audioSession?: DomAudioSession }).audioSession;
  return session && typeof session === "object" && "type" in session ? session : null;
}
/**
 * Safari's audio session type (navigator.audioSession). With "play-and-record" (voice chat) or "playback" (Read aloud), WebKit lets an
 * AudioContext started by a tap keep playing while the page is in the background or the phone is locked (WebKit bug 261554, in
 * iOS 17.5 and later); with the default ("auto") iOS interrupts it as the page leaves the screen. "play-and-record" is the same audio
 * category and mode WebKit already uses while the microphone is open (PlayAndRecord, VideoChat; the loudspeaker unless the input
 * prefers the receiver), so answers sound the same. Set it in the tap, before the AudioContext and the microphone exist, and back to
 * "auto" once both have stopped: never while capturing. Only on iPhones and iPads, where the background stops a page's audio.
 */
export function setAudioSessionType(type: AudioSessionType) {
  const session = domAudioSession();
  if (!session) return false;
  try { session.type = type; return session.type === type; } catch { return false; }
}
export function audioSessionInfo() {
  const session = domAudioSession();
  return { exists: Boolean(session), type: session?.type ?? null, state: session?.state ?? null };
}
/** An inaudible signal (-90 dBFS) that keeps a page counting as "playing audio" between sentences while it is in the background. */
const KEEP_ALIVE_LEVEL = 10 ** (-90 / 20);
interface HiddenState {
  at: number; ctx: number; states: string[]; kept: boolean; dropped: boolean; lockPause: boolean; keepAlive: boolean;
  /** When speech was stopped on purpose while hidden (wall clock, and where the audio clock was then): nothing after it was due. */
  stoppedWall: number | null; stoppedCtx: number | null;
  sessionHide: string | null;
}
/**
 * What speech did while the page was in the background, reported on return as voice.background (names and numbers only): how much of
 * the scheduled speech played, by the AudioContext's own clock, against what was due in that time. Also runs the keep-alive.
 */
export class BackgroundMonitor {
  private hidden: HiddenState | null = null;
  private readonly scheduled: { start: number; end: number }[] = [];
  private keeper: ConstantSourceNode | null = null;
  constructor(private readonly kind: "voice" | "read", private readonly audio: AudioContext, private readonly api: Api) {}
  /** A sentence scheduled to play over [start, end] (AudioContext time). */
  schedule(start: number, end: number) {
    this.scheduled.push({ start, end });
    if (this.scheduled.length > 400) this.scheduled.splice(0, 200);
  }
  hide(kept: boolean) {
    this.hidden = { at: performance.now(), ctx: this.audio.currentTime, states: [String(this.audio.state)], kept, dropped: false, lockPause: false,
      keepAlive: false, stoppedWall: null, stoppedCtx: null, sessionHide: audioSessionInfo().state };
  }
  /**
   * Speech was stopped on purpose (the lock screen's Pause, leaving the answer, the end of Read aloud): while hidden, nothing after this
   * moment was due (by the wall clock, so speech an interruption silenced before it still counts as missing). On screen, sentences that
   * were cancelled are dropped from the schedule.
   */
  stop() {
    if (this.hidden) {
      if (this.hidden.stoppedWall === null) { this.hidden.stoppedWall = performance.now(); this.hidden.stoppedCtx = this.audio.currentTime; }
      return;
    }
    const now = this.audio.currentTime;
    for (let index = this.scheduled.length - 1; index >= 0; index--) {
      const segment = this.scheduled[index];
      if (segment.start >= now) this.scheduled.splice(index, 1);
      else if (segment.end > now) segment.end = now;
    }
  }
  get isHidden() { return Boolean(this.hidden); }
  /** The AudioContext changed state (Safari's "interrupted" stops its clock). */
  state() {
    const states = this.hidden?.states;
    const now = String(this.audio.state);
    if (states && states.at(-1) !== now && states.length < 10) states.push(now);
  }
  dropped() { if (this.hidden) this.hidden.dropped = true; }
  /** Pause or Stop on the lock screen. */
  lockPause() {
    if (!this.hidden) return;
    this.hidden.lockPause = true;
    this.stop();
  }
  keepAlive(on: boolean) {
    if (on && !this.keeper && this.audio.state !== "closed") {
      try {
        const node = this.audio.createConstantSource();
        node.offset.value = KEEP_ALIVE_LEVEL;
        node.connect(this.audio.destination);
        node.start();
        this.keeper = node;
        if (this.hidden) this.hidden.keepAlive = true;
      } catch { /* No ConstantSourceNode: speech still plays; only a long gap between sentences may let the page sleep. */ }
    } else if (!on && this.keeper) {
      const node = this.keeper;
      this.keeper = null;
      try { node.stop(); } catch { /* Already stopped. */ }
      node.disconnect();
    }
  }
  /** Back on screen: report what happened while hidden (if it was hidden for at least 2 s). */
  show() {
    const hidden = this.hidden;
    this.hidden = null;
    this.keepAlive(false);
    if (!hidden) return;
    const hiddenMs = performance.now() - hidden.at;
    if (hiddenMs < 2000) return;
    const states = [...hidden.states];
    if (states.at(-1) !== String(this.audio.state) && states.length < 10) states.push(String(this.audio.state));
    const due = hidden.ctx + ((hidden.stoppedWall ?? performance.now()) - hidden.at) / 1000;
    const reached = Math.min(this.audio.currentTime, hidden.stoppedCtx ?? Number.POSITIVE_INFINITY);
    const session = audioSessionInfo();
    const body = {
      kind: this.kind, hiddenMs: Math.min(Math.round(hiddenMs), 24 * 3_600_000), played: overlapSeconds(this.scheduled, hidden.ctx, reached),
      expected: overlapSeconds(this.scheduled, hidden.ctx, due), advanced: Math.max(-1, Math.round((this.audio.currentTime - hidden.ctx) * 10) / 10),
      kept: hidden.kept, states: states.map(state => state.replace(/[^a-z]/g, "").slice(0, 16) || "unknown").join(","), audioState: clean(String(this.audio.state), 20),
      dropped: hidden.dropped, lockPause: hidden.lockPause, keepAlive: hidden.keepAlive, audioSession: session.exists, sessionType: clean(session.type, 20),
      sessionHide: clean(hidden.sessionHide, 20), sessionReturn: clean(session.state, 20), standalone: standaloneApp(), device: AUDIT_DEVICE[thisDevice()],
    };
    void this.api("/api/voice/background", { method: "POST", body: JSON.stringify(body) }).catch(() => undefined);
  }
  dispose() { this.keepAlive(false); this.hidden = null; }
}
const AUDIT_DEVICE = { iphone: "iphone", android: "phone", computer: "computer" } as const;
/** An error's name for the audit: the HTTP status for a request Model Chat refused, otherwise the browser's own name. */
export function failureName(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  return typeof status === "number" ? `http_${status}` : (error as { name?: string } | null)?.name || "Error";
}
/**
 * Records in the host's audit (voice.connect) where starting voice chat got to: the step, the error's name, how long it took and how
 * this browser plays and captures sound. Never audio or content. Sent even before a voice session exists (a tap the app couldn't act
 * on is "blocked"); when the sign-in itself has expired the host refuses it, and the voice view still says what's wrong.
 */
export function voiceDiagnostic(api: Api, d: { outcome: "connected" | "failed" | "abandoned" | "blocked"; step: DiagnosticStep; error?: string | null; ms?: number;
  sampleRate?: number | null; audioState?: string | null; capture?: Capture["kind"] | null; fallback?: string | null; frames?: number }) {
  const body = {
    outcome: d.outcome, step: d.step, error: clean(d.error, 40), ms: Math.min(Math.max(0, Math.round(d.ms ?? 0)), 24 * 3_600_000),
    sampleRate: d.sampleRate ? Math.round(d.sampleRate) : null, audioState: clean(d.audioState, 20), capture: d.capture ?? null, fallback: clean(d.fallback, 40),
    frames: Math.min(d.frames ?? 0, 1_000_000), standalone: standaloneApp(), device: AUDIT_DEVICE[thisDevice()],
    ...((session => ({ audioSession: session.exists, sessionType: clean(session.type, 20), sessionState: clean(session.state, 20) }))(audioSessionInfo())),
  };
  // keepalive only when voice chat is closing (the page may be going too): an ordinary request otherwise, the same as every other one.
  return api("/api/voice/diagnostic", { method: "POST", body: JSON.stringify(body), keepalive: d.outcome === "abandoned" }).then(() => undefined, () => undefined);
}
/** How a Dictate attempt ended and which engine heard it (this PC's or the browser's), for the audit (voice.dictation); never what was said. */
export function dictationDiagnostic(api: Api, d: { outcome: "ended" | "failed"; engine: "local" | "browser"; error?: string | null; ms: number; heard: boolean }) {
  const body = { outcome: d.outcome, engine: d.engine, error: clean(d.error, 40), ms: Math.min(Math.max(0, Math.round(d.ms)), 24 * 3_600_000), heard: d.heard, standalone: standaloneApp(), device: AUDIT_DEVICE[thisDevice()] };
  return api("/api/voice/dictation", { method: "POST", body: JSON.stringify(body) }).then(() => undefined, () => undefined);
}

/** Turns spoken while voice mode is open, for latency tests: `window.__modelChatVoice`. */
type VoiceMetrics = { state: VoicePhase | "closed"; turns: VoiceTurnMetrics[] };
function metrics(): VoiceMetrics {
  const host = window as Window & { __modelChatVoice?: VoiceMetrics };
  return (host.__modelChatVoice ??= { state: "closed", turns: [] });
}
function record(turn: VoiceTurnMetrics) {
  const store = metrics();
  store.turns.push(turn);
  if (store.turns.length > 50) store.turns.splice(0, store.turns.length - 50);
}

/**
 * Call synchronously inside the tap that opens voice mode: iPhones (and some desktop browsers) only let a page play sound from
 * an AudioContext started by a tap, so it is created and resumed here, with a one-sample silent buffer to unlock it.
 */
let unlockError: string | null = null;
/** Why the last unlockVoiceAudio returned null, for the diagnostic. */
export function voiceUnlockError() { return unlockError; }
export function unlockVoiceAudio(): AudioContext | null {
  const Context = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  unlockError = Context ? null : "NoAudioContext";
  if (!Context) return null;
  try {
    const context = new Context({ latencyHint: "interactive" });
    void context.resume().catch(() => undefined);
    const silence = context.createBufferSource();
    silence.buffer = context.createBuffer(1, 1, context.sampleRate);
    silence.connect(context.destination);
    silence.start(0);
    return context;
  } catch (error) { unlockError = (error as { name?: string } | null)?.name || "Error"; return null; }
}

/** The microphone tap: an AudioWorklet (or, where that's missing, a ScriptProcessor), one per AudioContext. */
export interface Capture { node: AudioNode; listener: ((samples: Float32Array) => void) | null; kind: "audioworklet" | "scriptprocessor"; fallback?: string }
/** Loading the worklet normally takes milliseconds; on an iPhone whose audio was interrupted it can never finish. */
const WORKLET_MS = 4000;
const captures = new WeakMap<AudioContext, Promise<Capture>>();
/** Contexts whose worklet loaded but never delivered sound: they use the ScriptProcessor from then on. */
const silentWorklets = new WeakSet<AudioContext>();
/** The microphone tap for this AudioContext (shared by voice chat and Dictate): created once, reused after. */
export function captureFor(context: AudioContext) {
  let made = captures.get(context);
  if (!made) {
    made = createCapture(context);
    captures.set(context, made);
    made.catch(() => captures.delete(context));
  }
  return made;
}
/** The worklet loaded but delivers no sound: this context uses the ScriptProcessor from now on (a new capture). */
export function scriptProcessorCapture(context: AudioContext) {
  silentWorklets.add(context);
  captures.delete(context);
  return captureFor(context);
}
async function createCapture(context: AudioContext): Promise<Capture> {
  const capture: Capture = { node: context.destination, listener: null, kind: "scriptprocessor" };
  // Capture nodes only run when connected onwards; a muted gain keeps the microphone out of the speakers.
  const sink = context.createGain();
  sink.gain.value = 0;
  sink.connect(context.destination);
  if (silentWorklets.has(context)) capture.fallback = "silent";
  else if (context.audioWorklet && typeof AudioWorkletNode === "function") {
    try {
      await Promise.race([context.audioWorklet.addModule("/voice-capture-worklet.js"),
        new Promise((_, reject) => setTimeout(() => reject(new DOMException("The audio worklet didn't load.", "TimeoutError")), WORKLET_MS))]);
      const node = new AudioWorkletNode(context, "voice-capture", {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit", channelInterpretation: "speakers",
        processorOptions: { frameMs: 20 },
      });
      node.port.onmessage = (event: MessageEvent<Float32Array>) => capture.listener?.(event.data);
      node.connect(sink);
      capture.node = node;
      capture.kind = "audioworklet";
      return capture;
    } catch (error) { capture.fallback = errorName(error) || "Error"; }
  }
  const processor = context.createScriptProcessor(2048, 1, 1);
  processor.onaudioprocess = event => capture.listener?.(new Float32Array(event.inputBuffer.getChannelData(0)));
  processor.connect(sink);
  capture.node = processor;
  return capture;
}

/** What voice mode is doing while it connects, shown with the seconds it has taken (see VoiceEngine.step). */
const STEPS = {
  session: "Starting voice chat",
  permission: "Waiting for the microphone. Allow it if your browser asks.",
  wake: "Turning on sound",
  tap: "The browser paused sound. Tapping the circle turns it on.",
  capture: "Starting audio processing",
  sound: "Waiting for sound from the microphone",
} as const;
type Step = keyof typeof STEPS;
/** No sound from the microphone this long after it opened: the audio is asleep (an iPhone after an interruption), so ask for a tap. */
const SOUND_MS = 2500;
/** Still no sound after this long (even after asking for a tap): stop, say so, and offer Try again. */
const GIVE_UP_MS = 20000;
/** Starting a voice session normally takes well under a second; past this the server or the link isn't answering. */
const SESSION_MS = 20000;

class Problem extends Error {
  constructor(message: string, readonly retry = true) { super(message); }
}
class Dropped extends Error {}
const LIVE: VoicePhase[] = ["listening", "thinking", "speaking"];
const ECHO_TAIL_MS = 300;
/** A possible start of speech that turned out to be noise already warmed the host up this recently: don't ask again. */
const WARM_REUSE_MS = 5000;
/** The warm-up normally finished long before you stop talking; a slow one never holds the answer back longer than this. */
const WARM_WAIT_MS = 1500;
const errorName = (error: unknown) => (error as { name?: string } | null)?.name ?? "";
const isAbort = (error: unknown) => errorName(error) === "AbortError";
const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;
const errorText = (error: unknown) => error instanceof Error ? error.message : "Something went wrong.";
export function withTimeout<T>(promise: Promise<T>, ms: number) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DOMException("Model Chat didn't answer in time.", "TimeoutError")), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
function retryable(error: unknown) {
  // Network failures, and proxy error pages that aren't JSON (the tunnel's 502s), are worth another try.
  if (error instanceof TypeError || error instanceof SyntaxError || errorName(error) === "TimeoutError") return true;
  const status = statusOf(error);
  return status === 408 || status === 429 || (status !== undefined && status >= 500);
}
function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException("Stopped.", "AbortError")); return; }
    const stop = () => { clearTimeout(timer); reject(new DOMException("Stopped.", "AbortError")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}
function whenOnline(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (navigator.onLine) { resolve(); return; }
    const online = () => { window.removeEventListener("online", online); signal.removeEventListener("abort", stop); resolve(); };
    const stop = () => { window.removeEventListener("online", online); reject(new DOMException("Stopped.", "AbortError")); };
    window.addEventListener("online", online);
    signal.addEventListener("abort", stop, { once: true });
  });
}
export async function retry<T>(run: () => Promise<T>, signal: AbortSignal, attempts = 5): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await run(); }
    catch (error) {
      if (signal.aborted || attempt >= attempts - 1 || !retryable(error)) throw error;
      await wait(backoffMs(attempt), signal);
      await whenOnline(signal);
    }
  }
}
export function uuid() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export function stopStream(stream: MediaStream) {
  for (const track of stream.getTracks()) { track.onended = null; track.onmute = null; track.stop(); }
}
/** The audio inputs, to tell a real device change (a headset plugged in) from the list merely refreshing. */
async function audioInputs() {
  try {
    return (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === "audioinput")
      .map(device => `${device.deviceId}:${device.groupId}`).sort().join("|");
  } catch { return ""; }
}
const MIC_ERRORS = ["NotAllowedError", "SecurityError", "PermissionDeniedError", "NotFoundError", "OverconstrainedError", "DevicesNotFoundError", "NotReadableError", "AbortError", "TrackStartError"];
function micProblem(error: unknown, device: VoiceDevice) {
  const name = errorName(error);
  if (MIC_ERRORS.includes(name)) return new Problem(voiceFailure({ name }, device).text);
  return new Problem(`The microphone couldn't start${name ? ` (${name})` : ""}. Tap Try again.`);
}
function visualProblem(error: unknown, kind: Visual) {
  const name = errorName(error);
  if (kind === "screen") return `Screen sharing didn't start${name && name !== "Error" ? ` (${name})` : ""}.`;
  if (["NotAllowedError", "SecurityError"].includes(name)) return "Camera access is blocked. Allow the camera for this site in your browser's settings, then try again.";
  if (["NotFoundError", "OverconstrainedError"].includes(name)) return "No camera was found.";
  if (name === "NotReadableError") return "The camera is busy; another app may be using it.";
  return `The camera couldn't start${name ? ` (${name})` : ""}.`;
}
/** What the voice view says when voice chat can't start or carry on, and what its button does. */
function problemFor(error: unknown, device: VoiceDevice): VoiceProblem {
  if (error instanceof Problem) return { text: error.message, action: error.retry ? "retry" : "none" };
  const name = errorName(error);
  return voiceFailure({ status: statusOf(error), name, message: error instanceof Error ? error.message : undefined,
    network: error instanceof TypeError || error instanceof SyntaxError, timeout: name === "TimeoutError" }, device);
}
const LANGUAGES: Record<string, string> = { en: "English", hi: "Hindi" };
export function voiceLabel(voice: VoiceStatus["voices"][number]) {
  const languages = voice.languages.map(code => LANGUAGES[code] || code.toUpperCase()).join(" + ");
  return [voice.name, languages, voice.gender].filter(Boolean).join(" · ");
}

/** The model warm-up sent when speech starts. The finish request repeats exactly these values: the host reuses the warm session only when all match. */
interface WarmParams { chatId: string; model: string; thinking: string | null; web: boolean }
interface Warmup { key: string; params: Promise<WarmParams>; sent: Promise<void> }
interface Utterance {
  turn: string;
  queue: PcmQueue;
  confirmed: boolean;
  /** After a pause, audio waits here: it goes up only if you speak again, so the host can keep its early transcript. */
  held: boolean;
  /** The last chunk number sent (-1: none yet). */
  seq: number;
  controller: AbortController;
  warmup: Warmup | null;
  failed: boolean;
  metrics: VoiceTurnMetrics;
}
interface Reply {
  turn: Utterance;
  chatId: string | null;
  /** The saved answer's message, once the host has started it (its start event). */
  messageId: string | null;
  /** The voice session the finish request named, so an interruption can stop exactly this turn. */
  session: string | null;
  controller: AbortController;
  sent: boolean;
  done: boolean;
  empty: boolean;
  interrupted: boolean;
  lastIndex: number;
}
interface EngineView {
  phase(phase: VoicePhase): void;
  /** The connecting step and when connecting began (null once connected); `tap` when it needs a tap on the circle. */
  connecting(state: { step: string; tap: boolean; since: number } | null): void;
  problem(problem: VoiceProblem | null): void;
  /**
   * The page went to the background during a reply: the answer that carries on and is saved on the host, or "lost" when the host
   * hadn't started it yet (the turn is dropped then); null clears it.
   */
  away(state: VoiceAway | null): void;
  notice(text: string): void;
  stage(text: string): void;
  heard(text: string): void;
  spoken(text: string, append: boolean): void;
  talking(on: boolean): void;
  sound(blocked: boolean): void;
  visual(kind: Visual, facing: Facing): void;
  delay(seconds: number): void;
  level(value: number): void;
}

/**
 * Everything voice mode does outside React: microphone capture and turn-taking, uploads, the reply stream, gapless playback,
 * interruptions, camera/screen frames, and recovery from backgrounding, device changes and network drops.
 */
class VoiceEngine {
  private readonly life = new AbortController();
  private closed = false;
  private phase: VoicePhase = "connecting";
  private muted = false;
  private sessionId: string | null = null;
  private sessionStart: Promise<string> | null = null;
  private chatId: string | null = null;
  private mic: MediaStream | null = null;
  private micStarting: Promise<void> | null = null;
  private micStartedAt = 0;
  private source: MediaStreamAudioSourceNode | null = null;
  private capture: Capture | null = null;
  private readonly listen = (samples: Float32Array) => this.onFrame(samples);
  private readonly vad = new VoiceActivityDetector();
  private resampler: Resampler;
  private readonly recent = new RecentAudio(Math.round(VOICE_SAMPLE_RATE * PRE_ROLL_MS / 1000));
  private utterance: Utterance | null = null;
  private reply: Reply | null = null;
  private readonly output: GainNode;
  private readonly analyser: AnalyserNode;
  private readonly wave: Float32Array<ArrayBuffer>;
  private readonly sources = new Set<AudioBufferSourceNode>();
  private playEnd = 0;
  private readonly speechTimers = new Set<ReturnType<typeof setTimeout>>();
  private visualStream: MediaStream | null = null;
  private visualKind: Visual = "off";
  private facing: Facing = "user";
  private resumeCamera = false;
  private canvas: HTMLCanvasElement | null = null;
  private raf = 0;
  private shown = 0;
  private inputs = "";
  private deviceTimer: ReturnType<typeof setTimeout> | undefined;
  private recovering = false;
  private lastWarm: { id: string; at: number; used: boolean } | null = null;
  /** Microphone audio blocks received (counted even before listening starts), to tell a silent capture from a working one. */
  private frames = 0;
  private connectSince = 0;
  private connectStep: Step = "session";
  private sessionReady = false;
  /** The browser's own error name behind a connect failure (a Problem's message is ours), for the diagnostic. */
  private connectError: string | null = null;
  private readonly device = thisDevice();
  /** Why voice mode is paused: the page went to the background or its microphone was muted there (both resume on return), sound was interrupted, or you paused it. */
  private pausedFor: "hidden" | "muted" | "interrupted" | "user" | null = null;
  /** The chat of a reply left running in the background, refreshed on return so its answer shows. */
  private awayChat: string | null = null;
  /**
   * An answer keeps speaking while the page is hidden (iPhone, with the audio session set in the tap): the microphone stops, and
   * listening comes back with the page. `micSuspended` marks that state; the monitor reports what played meanwhile.
   */
  private readonly speakHidden: boolean;
  private micSuspended = false;
  private readonly background: BackgroundMonitor;
  /** The lock screen's controls appear once speech has started (iOS ignores them otherwise). */
  private mediaShown = false;
  /** The error behind the problem shown, for Sign in again, and what the problem offers (the circle does the same). */
  private failure: unknown = null;
  private problemAction: VoiceProblem["action"] = "retry";

  constructor(private readonly audio: AudioContext, private readonly props: () => VoiceModeProps, private readonly view: EngineView,
    private readonly video: () => HTMLVideoElement | null, private prefs: VoicePreferences) {
    this.resampler = new Resampler(audio.sampleRate);
    this.vad.setSilence(PAUSE_PRESETS[prefs.pause]);
    this.speakHidden = this.device === "iphone" && Boolean(props().speakHidden);
    this.background = new BackgroundMonitor("voice", audio, props().api);
    this.output = audio.createGain();
    this.analyser = audio.createAnalyser();
    this.analyser.fftSize = 1024;
    this.wave = new Float32Array(this.analyser.fftSize);
    this.output.connect(this.analyser);
    this.analyser.connect(audio.destination);
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener("online", this.onOnline);
    window.addEventListener("offline", this.onOffline);
    window.addEventListener("pagehide", this.onPageHide);
    window.addEventListener("pageshow", this.onPageShow);
    navigator.mediaDevices?.addEventListener?.("devicechange", this.onDeviceChange);
    audio.addEventListener("statechange", this.onAudioState);
    this.raf = requestAnimationFrame(this.tick);
  }

  async start() {
    if (this.closed) return;
    this.view.problem(null);
    this.connectSince = performance.now();
    this.sessionReady = false;
    this.connectError = null;
    this.pausedFor = null;
    this.step("session");
    this.setPhase("connecting");
    if (this.audio.state === "closed") {
      const problem = new Problem("Voice chat's sound was closed by the browser. Close voice chat and tap the waveform again.", false);
      this.connectError = "AudioContextClosed";
      this.diagnose("failed", problem, "open");
      this.fail(problem);
      return;
    }
    void this.audio.resume().catch(() => undefined);
    let sessionFailed = false;
    try {
      await Promise.all([
        this.verifiedSession().then(id => { this.sessionReady = true; this.step(this.connectStep); return id; }, error => { sessionFailed = true; throw error; }),
        this.startMic(),
      ]);
      if (this.closed || this.phase !== "connecting") return;
      this.diagnose("connected");
      this.view.connecting(null);
      this.setPhase("listening");
      this.checkSound();
    } catch (error) {
      if (this.phase === "paused") return;
      if (!this.closed && !isAbort(error)) {
        if (sessionFailed) this.connectError = failureName(error);
        this.diagnose("failed", error, sessionFailed ? "session" : undefined);
      }
      this.fail(error);
    }
  }
  /** The voice session, checked first if it may have ended while the page was away; the check and the start together within SESSION_MS. */
  private verifiedSession() {
    const check = async () => {
      const id = this.sessionId;
      if (id) {
        try { await retry(() => this.props().api(`/api/voice/sessions/${id}`), this.life.signal, 3); }
        catch (error) { if (statusOf(error) !== 404) throw error; if (this.sessionId === id) this.sessionId = null; }
      }
      return this.session();
    };
    return withTimeout(check(), SESSION_MS);
  }
  /** Shows what connecting is waiting for. The microphone's steps take precedence; the session shows until it's ready. */
  private step(step: Step) {
    this.connectStep = step;
    if (this.closed || this.phase !== "connecting") return;
    const shown: Step = step === "session" || (!this.sessionReady && step === "sound") ? "session" : step;
    this.view.connecting({ step: STEPS[shown], tap: step === "tap", since: this.connectSince });
  }
  /**
   * Where connecting got to, for the host's audit (voice.connect): the step, the error's name, how long it took and how this browser
   * plays and captures sound. No audio or content. Reported on success too, so a slow iPhone shows up as well as a failed one.
   */
  private diagnose(outcome: "connected" | "failed" | "abandoned", error?: unknown, step?: DiagnosticStep) {
    void voiceDiagnostic(this.props().api, {
      outcome, step: step ?? this.connectStep, error: error ? this.connectError ?? (error instanceof Problem ? "Problem" : failureName(error)) : null,
      ms: performance.now() - this.connectSince, sampleRate: this.audio.sampleRate, audioState: String(this.audio.state), capture: this.capture?.kind ?? null,
      fallback: this.capture?.fallback, frames: this.frames,
    });
  }
  close() {
    if (this.closed) return;
    if (this.phase === "connecting") this.diagnose("abandoned");
    const chatId = this.chatId;
    this.dropUtterance();
    this.interrupt(false);
    this.stopVisual();
    this.closed = true;
    this.life.abort();
    cancelAnimationFrame(this.raf);
    clearTimeout(this.deviceTimer);
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener("online", this.onOnline);
    window.removeEventListener("offline", this.onOffline);
    window.removeEventListener("pagehide", this.onPageHide);
    window.removeEventListener("pageshow", this.onPageShow);
    navigator.mediaDevices?.removeEventListener?.("devicechange", this.onDeviceChange);
    this.audio.removeEventListener("statechange", this.onAudioState);
    this.media("none");
    this.stopMic();
    this.stopPlayback();
    this.background.dispose();
    if (this.capture?.listener === this.listen) this.capture.listener = null;
    this.output.disconnect();
    this.analyser.disconnect();
    if (this.sessionId) this.deleteSession(this.sessionId);
    this.sessionId = null;
    if (chatId) this.afterTurn(chatId);
    metrics().state = "closed";
  }
  /** The orb: continue after a pause, retry, interrupt the answer, or send what you've said now. */
  tapOrb() {
    this.enableSound();
    if (this.phase === "paused") void this.resume();
    else if (this.phase === "error") { if (this.problemAction === "signin") this.signInAgain(); else if (this.problemAction === "retry") void this.start(); }
    else if (this.phase === "reconnecting") void this.recover();
    else if (this.phase === "thinking" || this.phase === "speaking") this.interrupt(true);
    else if (this.phase === "listening" && this.utterance?.confirmed) this.endNow("manual");
  }
  /** The problem's Sign in again: the chat app signs out to its sign-in page, as for any expired sign-in. */
  signInAgain() {
    this.props().onError(this.failure);
  }
  setMuted(on: boolean) {
    if (this.muted === on) return;
    if (on) this.endNow("mute");
    this.muted = on;
    for (const track of this.mic?.getAudioTracks() ?? []) track.enabled = !on;
    if (!on) this.vad.restart();
  }
  setPrefs(prefs: VoicePreferences) {
    this.prefs = prefs;
    this.vad.setSilence(PAUSE_PRESETS[prefs.pause]);
  }
  /** Model, thinking or web changed: if you're mid-utterance, warm up again with the new values. */
  rewarm() {
    if (this.utterance && !this.closed) this.warm(this.utterance);
  }
  enableSound() {
    void this.audio.resume().then(() => this.checkSound(), () => undefined);
  }
  async setVisual(kind: Visual) {
    if (this.closed) return;
    this.stopVisual();
    if (kind === "off") return;
    try {
      // Asked for before any await, so the tap still counts as the user's gesture (screen sharing requires one).
      const stream = await (kind === "camera"
        ? navigator.mediaDevices.getUserMedia({ video: { facingMode: this.facing, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false })
        : navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }));
      if (this.closed || this.phase === "paused") { stopStream(stream); return; }
      this.stopVisual();
      this.visualStream = stream;
      this.visualKind = kind;
      const track = stream.getVideoTracks()[0];
      if (track) track.onended = () => { if (this.visualStream === stream) this.stopVisual(); };
      const video = this.video();
      if (video) { video.srcObject = stream; void video.play().catch(() => undefined); }
      this.view.visual(kind, this.facing);
    } catch (error) {
      this.view.visual("off", this.facing);
      // Closing the screen picker without choosing is not an error.
      if (!(kind === "screen" && errorName(error) === "NotAllowedError")) this.view.notice(visualProblem(error, kind));
    }
  }
  switchCamera() {
    this.facing = this.facing === "user" ? "environment" : "user";
    if (this.visualKind === "camera") void this.setVisual("camera");
    else this.view.visual(this.visualKind, this.facing);
  }

  private setPhase(phase: VoicePhase) {
    if (this.closed) return;
    this.phase = phase;
    metrics().state = phase;
    this.view.phase(phase);
    this.checkSound();
    if (phase === "speaking" || hiddenPolicy(this.device) === "continue") this.mediaShown = true;
    if (this.mediaShown) this.media(phase === "paused" || phase === "error" ? "paused" : "playing");
  }
  /**
   * Shows voice chat as playing media (the lock screen and notification controls, play and pause from a headset). Browsers other
   * than the iPhone's keep a page that captures and plays audio running in the background; this makes that visible and controllable.
   */
  private media(state: "playing" | "paused" | "none") {
    const session = typeof navigator === "undefined" ? undefined : navigator.mediaSession;
    if (!session) return;
    try {
      if (state === "none") {
        session.metadata = null;
        session.playbackState = "none";
        for (const action of ["play", "pause"] as const) session.setActionHandler(action, null);
        return;
      }
      if (!session.metadata && typeof MediaMetadata === "function") session.metadata = new MediaMetadata({ title: "Voice chat", artist: "Model Chat" });
      session.playbackState = state;
      // iPhone: Pause on the lock screen stops the speaking (the answer still finishes and is saved), and listening resumes with the
      // page. Elsewhere voice chat keeps going in the background, so Play and Pause continue and pause it as before.
      const appleMobile = hiddenPolicy(this.device) === "pause";
      session.setActionHandler("play", () => { if (this.phase === "paused" && (!appleMobile || document.visibilityState === "visible")) void this.resume(); });
      session.setActionHandler("pause", () => { if (appleMobile) this.stopSpeaking(); else this.pause("user"); });
    } catch { /* Media controls aren't supported here. */ }
  }
  private fail(error: unknown) {
    if (this.closed || isAbort(error)) return;
    // An expired sign-in is shown here with Sign in again, rather than leaving voice chat without a word.
    if (statusOf(error) !== 401) this.reportAccount(error);
    this.dropUtterance();
    this.interrupt(false);
    this.stopMic();
    this.failure = error;
    this.pausedFor = null;
    const problem = problemFor(error, this.device);
    this.problemAction = problem.action;
    this.view.problem(problem);
    this.setPhase("error");
  }
  /** Sign-in and workspace changes go to the chat app, which signs out or switches back as it does everywhere else. */
  private reportAccount(error: unknown) {
    const { status, code } = (error ?? {}) as { status?: number; code?: string };
    if (status === 401 || code === "workspace-changed") this.props().onError(error);
  }
  private checkSound() {
    this.view.sound(!this.closed && this.audio.state !== "running" && LIVE.includes(this.phase));
  }
  private web() { return this.prefs.web && this.props().status.webSearch; }
  private vision() {
    const props = this.props();
    return Boolean(props.models.find(model => model.id === props.model)?.vision);
  }
  private session(): Promise<string> {
    if (this.sessionId) return Promise.resolve(this.sessionId);
    this.sessionStart ??= retry(() => this.props().api<{ sessionId: string }>("/api/voice/sessions", { method: "POST", body: "{}" }), this.life.signal, 3)
      .then(({ sessionId }) => {
        if (this.closed) { this.deleteSession(sessionId); throw new DOMException("Voice mode closed.", "AbortError"); }
        this.sessionId = sessionId;
        return sessionId;
      })
      .finally(() => { this.sessionStart = null; });
    return this.sessionStart;
  }
  private deleteSession(id: string) {
    void this.props().api(`/api/voice/sessions/${id}`, { method: "DELETE", keepalive: true }).catch(() => undefined);
  }
  private chat(): Promise<string> {
    if (this.chatId) return Promise.resolve(this.chatId);
    const pending = this.props().ensureChat().then(chat => (this.chatId = chat.id));
    pending.catch(() => undefined);
    return pending;
  }
  private afterTurn(chatId: string) {
    void this.props().refreshChat(chatId).catch(error => this.reportAccount(error));
  }

  // Microphone
  private startMic(): Promise<void> {
    this.micStarting ??= this.openMic().finally(() => { this.micStarting = null; });
    return this.micStarting;
  }
  private async openMic() {
    const devices = navigator.mediaDevices;
    if (!devices?.getUserMedia) {
      throw new Problem(window.isSecureContext ? "This browser can't use a microphone here. Try Safari, Chrome, Edge or Brave." : "Voice mode needs Model Chat's secure (https) address.", false);
    }
    this.stopMic();
    let stream: MediaStream;
    this.step("permission");
    try { stream = await devices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
    catch (error) { this.connectError = errorName(error) || "Error"; throw micProblem(error, this.device); }
    // Opening the microphone can interrupt an iPhone's sound (a route change, Bluetooth switching profile): wake it, or ask for a tap.
    try { await this.awake(); } catch (error) { stopStream(stream); throw error; }
    let capture: Capture;
    this.step("capture");
    try { capture = await captureFor(this.audio); }
    catch (error) { this.connectError = errorName(error) || "Error"; stopStream(stream); throw new Problem(`This browser couldn't process microphone audio (${errorText(error)}).`, false); }
    // Paused meanwhile, hidden again (iPhone), or the session failed while the microphone was opening: don't leave it on.
    if (this.closed || this.phase === "paused" || this.phase === "error" || this.micSuspended) { stopStream(stream); return; }
    this.capture = capture;
    capture.listener = this.listen;
    this.mic = stream;
    this.micStartedAt = performance.now();
    this.source = this.audio.createMediaStreamSource(stream);
    this.source.connect(capture.node);
    this.resampler = new Resampler(this.audio.sampleRate);
    this.recent.clear();
    this.vad.restart();
    for (const track of stream.getAudioTracks()) {
      track.enabled = !this.muted;
      track.onended = () => { if (this.mic === stream) this.micLost(); };
      // A browser that stops the microphone while the page is in the background (Android when the screen locks): pause, and resume on return.
      track.onmute = () => { if (this.mic === stream && document.visibilityState === "hidden") this.pause("muted"); };
    }
    this.inputs = await audioInputs();
    // Starting the microphone can pause playback on iPhones; it was unlocked by the opening tap, so this resumes it.
    void this.audio.resume().then(() => this.checkSound(), () => undefined);
    await this.heard();
  }
  /** The sound system is running; if it doesn't start by itself, a tap on the circle (tapOrb resumes it) is asked for. */
  private async awake() {
    const state = () => String(this.audio.state);
    if (state() === "running") return;
    this.step("wake");
    void this.audio.resume().catch(() => undefined);
    const since = performance.now();
    while (this.opening() && state() !== "running") {
      const waited = performance.now() - since;
      if (state() === "closed") throw new Problem("Voice mode was closed. Open it again from the message box.", false);
      if (waited > GIVE_UP_MS) throw new Problem("This browser didn't turn on sound for voice chat. Tap Try again; if it keeps happening, close other apps using sound and reload.", true);
      if (waited > 1500 && this.connectStep !== "tap") this.step("tap");
      await wait(100, this.life.signal);
    }
  }
  private async swapCapture() {
    const old = this.capture;
    silentWorklets.add(this.audio);
    captures.delete(this.audio);
    const capture = await captureFor(this.audio);
    if (!this.source || this.capture !== old || this.closed) return;
    if (old) { old.listener = null; this.source.disconnect(); }
    capture.listener = this.listen;
    this.capture = capture;
    this.source.connect(capture.node);
  }
  private opening() { return !this.closed && this.phase !== "paused" && this.phase !== "error" && !this.micSuspended; }
  /** Microphone audio is arriving. If it doesn't, the sound is asleep: wake it, and failing that ask for a tap. */
  private async heard() {
    const before = this.frames;
    this.step("sound");
    const since = performance.now();
    let nudged = false;
    while (this.opening() && this.frames === before) {
      const waited = performance.now() - since;
      if (waited > GIVE_UP_MS) throw new Problem("No sound is reaching voice chat from your microphone. Check it isn't in use by another app, then tap Try again.", true);
      if (waited > SOUND_MS / 2 && !nudged) { nudged = true; void this.audio.resume().catch(() => undefined); }
      // Sound is running but the worklet delivers nothing: switch this page to the ScriptProcessor.
      if (waited > SOUND_MS * 2 && String(this.audio.state) === "running" && this.capture?.kind === "audioworklet") await this.swapCapture();
      if (waited > SOUND_MS && this.connectStep !== "tap") this.step("tap");
      await wait(50, this.life.signal);
    }
  }
  private stopMic() {
    this.source?.disconnect();
    this.source = null;
    if (this.mic) stopStream(this.mic);
    this.mic = null;
  }
  private micLost() {
    if (this.closed || !LIVE.includes(this.phase)) return;
    this.dropUtterance();
    if (performance.now() - this.micStartedAt < 2000) { this.fail(new Problem("The microphone keeps stopping. Check it, then tap Try again.")); return; }
    void this.startMic().catch(error => this.fail(error));
  }
  private readonly onDeviceChange = () => {
    clearTimeout(this.deviceTimer);
    this.deviceTimer = setTimeout(() => void this.deviceChanged(), 700);
  };
  // A headset connected or disconnected: listen on the (new) default microphone.
  private async deviceChanged() {
    if (this.closed || !this.mic || !LIVE.includes(this.phase)) return;
    const inputs = await audioInputs();
    if (inputs === this.inputs || this.closed) return;
    this.inputs = inputs;
    this.dropUtterance();
    try { await this.startMic(); } catch (error) { this.fail(error); }
  }

  // Turn-taking
  private onFrame(samples: Float32Array) {
    this.frames++;
    if (this.closed || this.muted || !LIVE.includes(this.phase)) return;
    const now = performance.now();
    const pcm = floatToPcm16(this.resampler.process(samples));
    this.recent.push(pcm);
    this.utterance?.queue.push(pcm);
    const events = this.vad.process(samples, this.audio.sampleRate);
    for (const event of events) this.onVoice(event, now - (this.vad.time - event.at));
    if (this.utterance) this.pump(this.utterance, false);
  }
  private onVoice(event: VadEvent, at: number) {
    if (event.type === "onset") {
      this.utterance?.controller.abort();
      const turn = uuid();
      const queue = new PcmQueue();
      queue.push(this.recent.snapshot());
      this.utterance = { turn, queue, confirmed: false, held: false, seq: -1, controller: new AbortController(), warmup: null, failed: false,
        metrics: { turn, onset: at, chunks: 0, bytes: 0, frame: false } };
      // At the very first sound of speech, not when it's confirmed 300 ms later: the warm-up hides seconds of host start-up.
      this.warm(this.utterance);
    } else if (event.type === "discard") this.dropUtterance();
    else if (event.type === "speech") this.confirm(at);
    else if (event.type === "pause") this.hold();
    else if (event.type === "resume") { if (this.utterance) this.utterance.held = false; }
    else this.endUtterance(event.reason, at - event.silenceMs, at);
  }
  /** It's speech: interrupt any answer and start uploading (the model warm-up already started at the first sound). */
  private confirm(at: number) {
    const utterance = this.utterance;
    if (!utterance) return;
    if (this.reply) this.interrupt(true);
    utterance.confirmed = true;
    utterance.metrics.confirmed = at;
    record(utterance.metrics);
    this.view.talking(true);
    this.view.heard("");
    this.view.spoken("", false);
    this.view.stage("");
    this.view.away(null);
    this.awayChat = null;
  }
  /**
   * Warms up the host's model session for this utterance. The values are fixed here and the finish request repeats them exactly
   * (chat, model, thinking and web must all match for the host to reuse the session); a change mid-utterance warms up again.
   * Not tied to the utterance's own abort signal, so noise that is dropped never cancels a warm-up already on its way.
   */
  private warm(utterance: Utterance): Warmup {
    const props = this.props();
    const choice = { model: props.model, thinking: props.thinking ?? null, web: this.web() };
    const key = JSON.stringify(choice);
    if (utterance.warmup?.key === key) return utterance.warmup;
    const signal = this.life.signal;
    const params = this.chat().then((chatId): WarmParams => ({ chatId, ...choice }));
    params.catch(() => undefined);
    const sent = Promise.all([params, this.session()]).then(async ([warm, session]) => {
      const id = `${session}:${JSON.stringify(warm)}`;
      const now = performance.now();
      if (this.lastWarm?.id === id && !this.lastWarm.used && now - this.lastWarm.at < WARM_REUSE_MS) return;
      this.lastWarm = { id, at: now, used: false };
      try {
        await retry(() => this.props().api(`/api/voice/sessions/${session}/onset`, { method: "POST", signal, body: JSON.stringify(warm) }), signal, 4);
      } catch (error) {
        if (this.lastWarm?.id === id) this.lastWarm = null;
        throw error;
      }
    }).catch(error => { if (!isAbort(error)) this.reportAccount(error); });
    utterance.warmup = { key, params, sent };
    return utterance.warmup;
  }
  private hold() {
    const utterance = this.utterance;
    if (!utterance?.confirmed) return;
    this.pump(utterance, true);
    utterance.held = true;
    const seq = utterance.seq;
    if (seq < 0 || utterance.failed) return;
    const signal = utterance.controller.signal;
    // Without a camera or screen picture, the host also starts the reply now (with the warm-up's settings); it's seen only if the turn ends here.
    const speculate = this.framesOn() ? null : utterance.warmup?.params.catch(() => null) ?? null;
    void Promise.all([this.session(), speculate])
      .then(([session, params]) => retry(() => this.props().api(`/api/voice/sessions/${session}/pause`, { method: "POST", signal,
        body: JSON.stringify({ turn: utterance.turn, seq, ...(params ? { speculate: params } : {}) }) }), signal, 3))
      .catch(error => { if (!isAbort(error)) this.reportAccount(error); });
  }
  private pump(utterance: Utterance, all: boolean) {
    if (!utterance.confirmed || utterance.held || utterance.failed) return;
    while (utterance.queue.length && (all || utterance.queue.length >= CHUNK_SAMPLES)) this.sendChunk(utterance, utterance.queue.take(MAX_CHUNK_SAMPLES));
  }
  private sendChunk(utterance: Utterance, samples: Int16Array) {
    const seq = ++utterance.seq;
    const body = pcm16ToBytes(samples);
    utterance.metrics.chunks++;
    utterance.metrics.bytes += body.byteLength;
    const signal = utterance.controller.signal;
    void this.session()
      .then(session => retry(() => this.props().api(`/api/voice/sessions/${session}/audio?turn=${utterance.turn}&seq=${seq}`, {
        method: "POST", signal, body, headers: { "Content-Type": "application/octet-stream" },
      }), signal, 6))
      .catch(error => { if (!isAbort(error) && !signal.aborted) this.uploadFailed(utterance, error); });
  }
  private uploadFailed(utterance: Utterance, error: unknown) {
    if (utterance.failed || this.closed) return;
    utterance.failed = true;
    utterance.controller.abort();
    utterance.metrics.outcome = "error";
    utterance.metrics.error = errorText(error);
    // The host no longer knows this session (it restarted): the next turn starts a new one.
    if (statusOf(error) === 404 || statusOf(error) === 410) this.sessionId = null;
    this.reportAccount(error);
    if (this.utterance === utterance) this.dropUtterance();
    if (error instanceof TypeError) { this.lostConnection(); return; }
    this.view.notice("Your voice couldn't be sent to the host. Please say that again.");
  }
  private dropUtterance() {
    const utterance = this.utterance;
    this.utterance = null;
    utterance?.controller.abort();
    this.vad.reset();
    this.view.talking(false);
  }
  private endNow(reason: "manual" | "mute") {
    const utterance = this.utterance;
    if (!utterance) return;
    const { silenceMs } = this.vad.cut();
    if (!utterance.confirmed) { this.dropUtterance(); return; }
    const now = performance.now();
    this.endUtterance(reason, now - silenceMs, now);
  }
  private endUtterance(reason: NonNullable<VoiceTurnMetrics["endReason"]>, speechEnd: number, at: number) {
    const utterance = this.utterance;
    if (!utterance) return;
    this.utterance = null;
    this.view.talking(false);
    if (!utterance.confirmed || utterance.failed) { utterance.controller.abort(); return; }
    // Audio after a pause is only silence, so it stays here and the host can use the transcript it started at the pause.
    if (!utterance.held) this.pump(utterance, true);
    utterance.queue.clear();
    Object.assign(utterance.metrics, { speechEnd, turnEnd: at, endReason: reason });
    const picture = this.frame();
    const frame = picture ? { data: picture, taken: localStamp() } : null;
    utterance.metrics.frame = Boolean(frame);
    void this.runReply(utterance, frame);
  }

  // The reply
  private async runReply(utterance: Utterance, frame: { data: string; taken: string } | null) {
    const reply: Reply = { turn: utterance, chatId: null, messageId: null, session: null, controller: new AbortController(), sent: false, done: false, empty: false, interrupted: false, lastIndex: -1 };
    const turn = utterance.metrics;
    this.reply = reply;
    this.setPhase("thinking");
    let failure: unknown = null;
    try {
      // Picks up a change of model, thinking or web since the first sound; otherwise these are the values the warm-up used.
      const warmup = this.warm(utterance);
      const [params, session] = await Promise.all([warmup.params, this.session()]);
      reply.chatId = params.chatId;
      reply.session = session;
      await Promise.race([warmup.sent, wait(WARM_WAIT_MS)]);
      if (reply.interrupted || this.closed) return;
      const props = this.props();
      reply.sent = true;
      turn.finishSent = performance.now();
      if (this.lastWarm?.id === `${session}:${JSON.stringify(params)}`) this.lastWarm.used = true;
      const response = await props.openStream(`/api/chats/${params.chatId}/voice`, {
        method: "POST", signal: reply.controller.signal,
        body: JSON.stringify({
          session, turn: utterance.turn, seq: utterance.seq, model: params.model, thinking: params.thinking, web: params.web,
          voice: chooseVoice(this.prefs.voice, props.status.voices, props.status.defaultVoice) ?? "", speed: this.prefs.speed, ...(frame ? { frame: frame.data, frameTaken: frame.taken } : {}),
        }),
      });
      if (!response.body) throw new Problem("This browser couldn't open the reply stream.", false);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const lines = new LineSplitter();
      try {
        for (;;) {
          const chunk = await reader.read();
          for (const line of lines.push(decoder.decode(chunk.value, { stream: !chunk.done }))) this.onReplyEvent(reply, JSON.parse(line) as VoiceStreamEvent);
          if (chunk.done) break;
        }
        for (const line of lines.flush()) this.onReplyEvent(reply, JSON.parse(line) as VoiceStreamEvent);
      } finally {
        try { reader.releaseLock(); } catch { /* Still reading after an abort. */ }
      }
      if (!reply.done && !reply.empty) throw new Dropped("The reply stream ended early.");
    } catch (error) { failure = error; }
    if (reply.interrupted || this.closed || this.reply !== reply) return;
    if (failure) {
      if (isAbort(failure)) return;
      if (failure instanceof Dropped || failure instanceof TypeError) { turn.outcome = "dropped"; this.lostConnection(); return; }
      turn.outcome = "error";
      turn.error = errorText(failure);
      this.reportAccount(failure);
      this.stopPlayback();
      this.view.notice(`Couldn't answer: ${errorText(failure)}`);
    } else {
      turn.outcome = reply.empty ? "empty" : "done";
      // Wait until the last sentence has been spoken (or you interrupt).
      while (!this.closed && this.reply === reply && (this.sources.size > 0 || this.speechTimers.size > 0)) await wait(60);
      if (reply.interrupted || this.closed || this.reply !== reply) return;
    }
    this.reply = null;
    if (reply.chatId) this.afterTurn(reply.chatId);
    // The room's echo of the last words fades before ordinary listening thresholds apply again.
    setTimeout(() => { if (!this.reply) this.vad.setEchoGuard(false); }, ECHO_TAIL_MS);
    if (this.phase === "thinking" || this.phase === "speaking") this.afterSpeech();
  }
  /** The answer's speech is done: listen again, or (still in the background) wait for the page, letting it sleep. */
  private afterSpeech() {
    this.background.keepAlive(false);
    if (this.micSuspended) {
      this.micSuspended = false;
      this.pausedFor = "hidden";
      this.setPhase("paused");
      return;
    }
    this.setPhase("listening");
  }
  private onReplyEvent(reply: Reply, item: VoiceStreamEvent) {
    if (reply.interrupted || this.closed) return;
    const turn = reply.turn.metrics;
    const now = performance.now();
    switch (item.type) {
      case "transcript": turn.transcript = now; turn.text = item.text; turn.language = item.language; this.view.heard(item.text); break;
      case "start": reply.messageId = item.assistant.id; break;
      case "empty": reply.empty = true; turn.transcript ??= now; this.view.notice("Didn't catch that. Still listening."); break;
      case "delta": case "replace": turn.firstDelta ??= now; break;
      case "progress": this.view.stage(item.stage); break;
      case "web": if (item.searching) this.view.stage("Searching the web"); break;
      case "speech":
        if (item.index <= reply.lastIndex) break;
        reply.lastIndex = item.index;
        turn.firstSpeechReceived ??= now;
        this.play(reply, item);
        break;
      case "notice": this.view.notice(item.text); break;
      case "timing": turn.timing = { ...turn.timing, ...item.timing }; break;
      case "done": reply.done = true; turn.done = now; break;
      case "error": throw new Problem(item.error);
      default: break;
    }
  }
  /** Queues a sentence right after the previous one, so speech is gapless and starts as soon as the first sentence arrives. */
  private play(reply: Reply, item: { text: string; pcm: string; sampleRate: number }) {
    const samples = pcm16Base64ToFloat32(item.pcm);
    if (!samples.length) return;
    if (this.audio.state !== "running") this.enableSound();
    let source: AudioBufferSourceNode;
    let duration: number;
    try {
      const buffer = this.audio.createBuffer(1, samples.length, item.sampleRate);
      buffer.getChannelData(0).set(samples);
      source = this.audio.createBufferSource();
      source.buffer = buffer;
      duration = buffer.duration;
    } catch (error) { this.view.notice(`This browser couldn't play the answer (${errorText(error)}).`); return; }
    source.connect(this.output);
    const startAt = Math.max(this.audio.currentTime + 0.02, this.playEnd);
    source.start(startAt);
    this.playEnd = startAt + duration;
    this.background.schedule(startAt, startAt + duration);
    this.sources.add(source);
    source.onended = () => { this.sources.delete(source); source.disconnect(); };
    this.vad.setEchoGuard(true);
    const turn = reply.turn.metrics;
    const timer = setTimeout(() => {
      this.speechTimers.delete(timer);
      if (this.reply !== reply || reply.interrupted) return;
      if (this.phase === "thinking") this.setPhase("speaking");
      this.view.spoken(item.text, true);
      if (turn.firstAudioStart === undefined && this.audio.state === "running") {
        turn.firstAudioStart = this.performanceTime(startAt);
        const delay = answerDelaySeconds(turn);
        if (delay !== null) this.view.delay(delay);
      }
    }, Math.max(0, (startAt - this.audio.currentTime) * 1000));
    this.speechTimers.add(timer);
  }
  /** When audio scheduled at `contextTime` reaches the speakers, on the performance.now() clock. */
  private performanceTime(contextTime: number) {
    const stamp = typeof this.audio.getOutputTimestamp === "function" ? this.audio.getOutputTimestamp() : null;
    if (stamp?.contextTime !== undefined && stamp.performanceTime) return stamp.performanceTime + (contextTime - stamp.contextTime) * 1000;
    return performance.now() + (contextTime - this.audio.currentTime + (this.audio.outputLatency || this.audio.baseLatency || 0)) * 1000;
  }
  private stopPlayback() {
    this.background.stop();
    for (const source of this.sources) {
      source.onended = null;
      try { source.stop(); } catch { /* Already finished. */ }
      source.disconnect();
    }
    this.sources.clear();
    this.playEnd = 0;
    for (const timer of this.speechTimers) clearTimeout(timer);
    this.speechTimers.clear();
  }
  /**
   * Barge-in or a tap: silence at once, cancel the reply (the host keeps its partial text, as with Stop), and listen. The voice
   * session's stop cancels this turn even if its reply hasn't started yet; the chat's stop covers a reply already running.
   */
  /** The page went to the background: playback stops, but the reply goes on and is saved on the host, where the chat shows it. */
  private leaveReply() {
    this.stopPlayback();
    this.vad.setEchoGuard(false);
    const reply = this.reply;
    this.reply = null;
    if (!reply) return;
    reply.interrupted = true;
    reply.controller.abort();
    reply.turn.metrics.outcome = reply.done ? reply.turn.metrics.outcome ?? "done" : "background";
    if (reply.chatId) this.afterTurn(reply.chatId);
  }
  private interrupt(listen: boolean) {
    this.stopPlayback();
    this.vad.setEchoGuard(false);
    const reply = this.reply;
    this.reply = null;
    if (!reply) return;
    reply.interrupted = true;
    reply.controller.abort();
    reply.turn.metrics.outcome = "cancelled";
    const { chatId, session } = reply;
    if (chatId && reply.sent) {
      const stops = reply.done ? [] : [
        ...(session ? [retry(() => this.props().api(`/api/voice/sessions/${session}/stop`, { method: "POST", body: JSON.stringify({ turn: reply.turn.turn }) }), this.life.signal, 3)] : []),
        retry(() => this.props().api(`/api/chats/${chatId}/stop`, { method: "POST" }), this.life.signal, 3),
      ];
      void Promise.allSettled(stops).then(results => {
        for (const result of results) if (result.status === "rejected") this.reportAccount(result.reason);
        this.afterTurn(chatId);
      });
    }
    if (listen && (this.phase === "thinking" || this.phase === "speaking")) this.setPhase("listening");
  }

  // Camera and screen
  private stopVisual() {
    if (this.visualStream) stopStream(this.visualStream);
    this.visualStream = null;
    this.visualKind = "off";
    const video = this.video();
    if (video) video.srcObject = null;
    this.view.visual("off", this.facing);
  }
  /** Whether finishing a turn now would send a camera or screen picture with it. */
  private framesOn() { return this.visualKind !== "off" && this.vision(); }
  /** The camera or screen as it is when you finish speaking: JPEG, longest side 1280 px, base64 without a data: prefix. */
  private frame(): string | null {
    if (!this.framesOn()) return null;
    const video = this.video();
    if (!video || video.readyState < 2 || !video.videoWidth) return null;
    try {
      const size = fitWithin(video.videoWidth, video.videoHeight);
      const canvas = (this.canvas ??= document.createElement("canvas"));
      canvas.width = size.width;
      canvas.height = size.height;
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(video, 0, 0, size.width, size.height);
      const prefix = "data:image/jpeg;base64,";
      const url = canvas.toDataURL("image/jpeg", FRAME_QUALITY);
      return url.startsWith(prefix) ? url.slice(prefix.length) : null;
    } catch { return null; }
  }

  // Backgrounding, network and sound
  /**
   * In the background, iPhones (every browser there uses Safari's engine) stop a page's microphone, so listening pauses and picks up
   * again on return. An answer already in progress keeps speaking (the audio session set in the tap allows it) and is saved on the host;
   * without that audio session the answer stops being spoken there, and is still saved. Other browsers keep delivering microphone audio,
   * so voice mode carries on listening, answering and speaking; if one mutes the microphone after all, it pauses the same way.
   * The voice session stays open throughout (the host closes it after 10 idle minutes).
   */
  private readonly onVisibility = () => {
    if (document.visibilityState === "hidden") {
      if (this.closed) return;
      const keep = Boolean(this.reply) && this.speakHidden && this.audio.state === "running" && hiddenPolicy(this.device) === "pause";
      this.background.hide(keep || (Boolean(this.reply) && hiddenPolicy(this.device) === "continue"));
      // While sharing the screen you're probably showing another tab or window, so that keeps going.
      if (this.visualKind === "screen") return;
      if (this.phase === "paused") { if (this.pausedFor !== "user") this.pausedFor = "hidden"; return; }
      if (hiddenPolicy(this.device) === "pause") { if (keep) this.suspendListening(); else this.pause("hidden"); return; }
      // A camera stops in the background: it comes back with the page.
      if (this.visualKind === "camera") { this.resumeCamera = true; this.stopVisual(); }
      return;
    }
    this.background.show();
    if (this.awayChat) { const chatId = this.awayChat; void this.props().refreshChat(chatId).catch(error => this.reportAccount(error)); }
    if (this.micSuspended) void this.resumeListening();
    else if (this.phase === "paused" && (this.pausedFor === "hidden" || this.pausedFor === "muted")) void this.resume();
    else if (this.resumeCamera && LIVE.includes(this.phase)) { this.resumeCamera = false; void this.setVisual("camera"); }
  };
  /** Hidden during an answer (iPhone): the microphone and camera stop, the answer keeps speaking, and an inaudible signal fills gaps. */
  private suspendListening() {
    this.dropUtterance();
    this.stopMic();
    this.resumeCamera = this.visualKind === "camera" || this.resumeCamera;
    if (this.visualKind === "camera") this.stopVisual();
    this.micSuspended = true;
    this.background.keepAlive(true);
  }
  /** Back while the answer is still speaking: the microphone opens again, so talking over it interrupts as usual. */
  private async resumeListening() {
    this.micSuspended = false;
    this.background.keepAlive(false);
    this.enableSound();
    try {
      await this.startMic();
      if (this.resumeCamera && !this.closed && !this.micSuspended && document.visibilityState === "visible") { this.resumeCamera = false; void this.setVisual("camera"); }
    } catch (error) { if (!this.micSuspended) this.fail(error); }
  }
  /** Pause or Stop on the lock screen (or in Control Center): stop speaking; the answer still finishes and is saved in the chat. */
  private stopSpeaking() {
    if (this.closed) return;
    if (!this.reply) { if (this.phase !== "paused" && document.visibilityState === "visible") this.pause("user"); return; }
    this.background.lockPause();
    this.pause(this.micSuspended || document.visibilityState === "hidden" ? "hidden" : "user");
  }
  private pause(reason: "hidden" | "muted" | "interrupted" | "user") {
    if (this.closed || this.phase === "paused" || this.phase === "error") return;
    this.micSuspended = false;
    this.background.keepAlive(false);
    const reply = this.reply;
    const away: VoiceAway | null = !reply || reason === "user" ? null
      : reply.messageId && reply.chatId ? { chatId: reply.chatId, messageId: reply.messageId } : "lost";
    this.dropUtterance();
    this.leaveReply();
    this.stopMic();
    this.resumeCamera = this.visualKind === "camera" || this.resumeCamera;
    if (this.visualKind === "camera") this.stopVisual();
    this.pausedFor = reason;
    if (away) { this.awayChat = reply?.chatId ?? null; this.view.away(away); }
    this.setPhase("paused");
  }
  async resume() {
    if (this.closed || this.phase !== "paused") return;
    this.pausedFor = null;
    this.enableSound();
    this.connectSince = performance.now();
    this.connectError = null;
    this.sessionReady = false;
    this.setPhase("connecting");
    this.step("session");
    let sessionFailed = false;
    try {
      await Promise.all([
        this.verifiedSession().then(id => { this.sessionReady = true; this.step(this.connectStep); return id; }, error => { sessionFailed = true; throw error; }),
        this.startMic(),
      ]);
      if (this.closed || (this.phase as VoicePhase) !== "connecting") return;
      this.view.connecting(null);
      if (this.resumeCamera) { this.resumeCamera = false; void this.setVisual("camera"); }
      this.setPhase("listening");
    } catch (error) {
      if (this.phase === "paused") return;
      if (!this.closed && !isAbort(error)) {
        if (sessionFailed) this.connectError = failureName(error);
        this.diagnose("failed", error, sessionFailed ? "session" : undefined);
      }
      this.fail(error);
    }
  }
  // The voice session is kept: a page going into the back-forward cache is paused, and resumes when it's shown again.
  private readonly onPageHide = (event: PageTransitionEvent) => { if (event.persisted) this.pause("hidden"); };
  private readonly onPageShow = (event: PageTransitionEvent) => { if (event.persisted) this.onVisibility(); };
  private readonly onAudioState = () => {
    this.background.state();
    // Safari's "interrupted": a phone call or another app took the audio. In the background, it resumes with the page.
    if (String(this.audio.state) === "interrupted" && LIVE.includes(this.phase)) this.pause(document.visibilityState === "hidden" ? "hidden" : "interrupted");
    else this.checkSound();
  };
  private readonly onOffline = () => { if (LIVE.includes(this.phase)) this.lostConnection(); };
  private readonly onOnline = () => { if (this.phase === "reconnecting") void this.recover(); };
  /** The network dropped: stop, and when it's back, show the saved chat and listen again. The host finishes and saves the answer. */
  private lostConnection() {
    if (this.closed || this.phase === "paused" || this.phase === "error") return;
    // In the background (iPhone) the microphone can't reopen: wait for the page, which shows the saved answer and listens again.
    if (this.micSuspended || (document.visibilityState === "hidden" && hiddenPolicy(this.device) === "pause")) {
      this.background.dropped();
      this.pause("hidden");
      return;
    }
    const reply = this.reply;
    this.reply = null;
    if (reply) {
      reply.interrupted = true;
      reply.controller.abort();
      reply.turn.metrics.outcome = "dropped";
    }
    this.stopPlayback();
    this.vad.setEchoGuard(false);
    this.dropUtterance();
    this.setPhase("reconnecting");
    void this.recover();
  }
  private async recover() {
    if (this.recovering || this.closed) return;
    this.recovering = true;
    try {
      for (let attempt = 0; !this.closed && this.phase === "reconnecting"; attempt++) {
        await whenOnline(this.life.signal);
        try {
          await this.verifiedSession();
          if (this.chatId) await this.props().refreshChat(this.chatId);
          else await this.props().api("/api/voice");
          if (this.closed || this.phase !== "reconnecting") return;
          if (!this.mic) await this.startMic();
          this.vad.restart();
          this.setPhase("listening");
          return;
        } catch (error) {
          if (isAbort(error)) return;
          if (!retryable(error)) { this.fail(error); return; }
          await wait(Math.min(8000, backoffMs(attempt + 1)), this.life.signal);
        }
      }
    } catch { /* Voice mode closed while waiting. */ }
    finally { this.recovering = false; }
  }
  private readonly tick = () => {
    this.raf = requestAnimationFrame(this.tick);
    let target = 0;
    if (this.sources.size && (this.phase === "speaking" || this.phase === "thinking")) {
      this.analyser.getFloatTimeDomainData(this.wave);
      target = orbLevel(levelDb(this.wave));
    } else if (this.phase === "listening" && !this.muted) target = orbLevel(this.vad.lastDb);
    this.shown += (target - this.shown) * (target > this.shown ? 0.45 : 0.12);
    this.view.level(this.shown);
  };
}

const PAUSE_LABELS: Record<PausePreset, string> = { short: "Short", normal: "Normal", long: "Long" };
export function readSavedPreferences() {
  try { return readPreferences(window.localStorage.getItem(VOICE_PREFERENCES_KEY)); } catch { return readPreferences(null); }
}
/** Saves only the choices you make, so settings you never touched keep following the defaults (which may change). */
export function savePreferences(change: Partial<VoicePreferences>) {
  try {
    let saved: unknown = null;
    try { saved = JSON.parse(window.localStorage.getItem(VOICE_PREFERENCES_KEY) || "null"); } catch { /* Unreadable: replaced below. */ }
    window.localStorage.setItem(VOICE_PREFERENCES_KEY, JSON.stringify({ ...(saved && typeof saved === "object" ? saved : {}), ...change }));
  } catch { /* Storage blocked: the choice lasts for this visit. */ }
}

/**
 * Full-screen voice chat, like ChatGPT's and Gemini's: talk, pause, and the chat's model answers out loud, sentence by sentence.
 * Talk (or tap the circle) to interrupt. Turns are saved in the chat like typed ones.
 */
export function VoiceMode(props: VoiceModeProps) {
  const { status, models, model, thinking, onModel, onClose } = props;
  const latest = useRef(props);
  latest.current = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const orb = useRef<HTMLButtonElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const engine = useRef<VoiceEngine | null>(null);
  const [phase, setPhase] = useState<VoicePhase>("connecting");
  const [connecting, setConnecting] = useState<{ step: string; tap: boolean; since: number } | null>(null);
  const [waited, setWaited] = useState({ since: 0, seconds: 0 });
  const [problem, setProblem] = useState<VoiceProblem | null>(null);
  const [away, setAway] = useState<VoiceAway | null>(null);
  const [notice, setNotice] = useState("");
  const [stage, setStage] = useState("");
  const [heard, setHeard] = useState("");
  const [spoken, setSpoken] = useState("");
  const [talking, setTalking] = useState(false);
  const [soundBlocked, setSoundBlocked] = useState(false);
  const [visual, setVisual] = useState<Visual>("off");
  const [facing, setFacing] = useState<Facing>("user");
  const [delay, setDelay] = useState<number | null>(null);
  const [muted, setMuted] = useState(false);
  const [settings, setSettings] = useState(false);
  const [prefs, setPrefs] = useState<VoicePreferences>(readSavedPreferences);
  const prefsRef = useRef(prefs);
  const [device] = useState(() => ({
    kind: thisDevice(),
    speakHidden: thisDevice() === "iphone" && Boolean(props.speakHidden),
    phone: isPhoneLike(navigator.userAgent, navigator.platform, navigator.maxTouchPoints),
    camera: typeof navigator.mediaDevices?.getUserMedia === "function",
    screen: typeof navigator.mediaDevices?.getDisplayMedia === "function",
  }));

  useEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
    orb.current?.focus();
    const view: EngineView = {
      phase: setPhase, connecting: setConnecting, problem: setProblem, away: setAway, notice: setNotice, stage: setStage, heard: setHeard, talking: setTalking, sound: setSoundBlocked, delay: setDelay,
      spoken: (text, append) => setSpoken(previous => append ? captionTail(`${previous} ${text}`, 1200) : text),
      visual: (kind, side) => { setVisual(kind); setFacing(side); },
      level: value => orb.current?.style.setProperty("--level", value.toFixed(3)),
    };
    let instance: VoiceEngine;
    try { instance = new VoiceEngine(latest.current.audio, () => latest.current, view, () => video.current, prefsRef.current); }
    catch (error) {
      // The browser refused to set up sound for voice chat (a closed or broken AudioContext): say so, and record where it stopped.
      const name = errorName(error) || "Error";
      setPhase("error");
      setProblem({ text: `This browser couldn't set up sound for voice chat (${name}). Close voice chat and tap the waveform again; if it keeps happening, reload Model Chat.`, action: "none" });
      void voiceDiagnostic(latest.current.api, { outcome: "failed", step: "open", error: name, audioState: String(latest.current.audio.state) });
      return;
    }
    engine.current = instance;
    void instance.start();
    return () => { instance.close(); if (engine.current === instance) engine.current = null; };
  }, []);
  useEffect(() => {
    if (phase !== "connecting" || !connecting) return;
    const since = connecting.since;
    const timer = setInterval(() => setWaited({ since, seconds: Math.floor((performance.now() - since) / 1000) }), 500);
    return () => clearInterval(timer);
  }, [phase, connecting]);
  useEffect(() => {
    prefsRef.current = prefs;
    engine.current?.setPrefs(prefs);
  }, [prefs]);
  useEffect(() => { engine.current?.rewarm(); }, [model, thinking, prefs.web, status.webSearch]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 7000);
    return () => clearTimeout(timer);
  }, [notice]);

  const current = models.find(item => item.id === model);
  const seeing = models.find(item => item.vision);
  // The reply that went on while the page was in the background, from the saved chat (shown until you speak again).
  const answered = awayCaption(away, props.lastAnswer);
  const voice = chooseVoice(prefs.voice, status.voices, status.defaultVoice);
  const look = phase === "listening" && muted ? "muted" : phase;
  const tapToStart = phase === "connecting" && Boolean(connecting?.tap);
  const seconds = connecting && waited.since === connecting.since ? waited.seconds : 0;
  const statusText = phase === "connecting" ? tapToStart ? "Tap to start listening" : "Connecting…"
    : phase === "listening" ? muted ? "Muted" : talking ? "Listening…" : "Listening"
    : phase === "thinking" ? `${stage.replace(/[.…\s]+$/, "") || "Thinking"}…`
    : phase === "speaking" ? "Speaking"
    : phase === "paused" ? "Paused — tap to continue"
    : phase === "reconnecting" ? "Reconnecting…"
    : "Voice chat stopped";
  const hint = phase === "listening" ? muted ? "Unmute to talk." : talking ? "Pause when you're done, or tap the circle to send now." : "Talk naturally, in English, Hindi or both."
    : phase === "speaking" ? "Talk or tap the circle to interrupt."
    : phase === "thinking" ? "Tap the circle to cancel."
    : phase === "paused" && away && away !== "lost" ? "The answer carries on and is saved in the chat while Model Chat is in the background."
    : phase === "reconnecting" ? "Waiting for the connection to Model Chat. Your answer is saved in the chat."
    : phase === "connecting" && connecting ? `${connecting.step}${seconds ? ` ·\u00a0${seconds}\u00a0s` : ""}` : "";
  const orbLabel = tapToStart ? "Start listening" : phase === "paused" ? "Continue voice chat"
    : phase === "error" ? problem?.action === "signin" ? "Sign in again" : problem?.action === "none" ? "Voice chat stopped" : "Try again"
    : phase === "reconnecting" ? "Reconnect now"
    : phase === "thinking" || phase === "speaking" ? "Interrupt the answer" : talking ? "Send what I said now" : "Voice chat";
  const orbIcon = look === "muted" ? <MicOff size={28} /> : look === "paused" || tapToStart ? <Mic size={28} /> : look === "error" ? <RefreshCw size={28} />
    : look === "connecting" || look === "reconnecting" ? <LoaderCircle className="spin" size={28} /> : null;
  const update = (change: Partial<VoicePreferences>) => {
    setPrefs(previous => ({ ...previous, ...change }));
    savePreferences(change);
  };

  return <dialog ref={dialog} className="voice-mode" aria-label="Voice chat" data-phase={phase} onCancel={event => { event.preventDefault(); onClose(); }}>
    <header className="voice-top">
      <div className="voice-title"><strong>Voice chat</strong><small>{current?.name || modelLabel(model)}</small></div>
      <button type="button" className="voice-icon" aria-label="Voice settings" title="Voice settings" aria-expanded={settings} aria-controls="voice-settings" onClick={() => setSettings(value => !value)}><Settings2 size={20} /></button>
    </header>
    <video ref={video} className={`voice-preview ${visual === "camera" && facing === "user" ? "mirrored" : ""}`} hidden={visual === "off"} playsInline muted autoPlay
      aria-label={visual === "screen" ? "Your shared screen" : "Your camera"} />
    <div className="voice-stage">
      <button ref={orb} type="button" className="voice-orb" data-look={look} aria-label={orbLabel} title={orbLabel} onClick={() => engine.current?.tapOrb()}>
        <span className="voice-orb-ring" aria-hidden="true" /><span className="voice-orb-core" aria-hidden="true" />
        {orbIcon && <span className="voice-orb-icon" aria-hidden="true">{orbIcon}</span>}
      </button>
      <p className="voice-status" role="status">{statusText}</p>
      {hint && <p className="voice-hint">{hint}</p>}
      {problem && <div className="voice-problem" role="alert"><p>{problem.text}</p>
        {problem.action === "retry" && <button type="button" className="primary-button" onClick={() => void engine.current?.start()}><RefreshCw size={16} aria-hidden="true" />Try again</button>}
        {problem.action === "signin" && <button type="button" className="primary-button" onClick={() => engine.current?.signInAgain()}>Sign in again</button>}
        {problem.action === "none" && <button type="button" className="secondary-button" onClick={onClose}>Close voice chat</button>}</div>}
      {soundBlocked && !problem && <button type="button" className="voice-pill" onClick={() => engine.current?.enableSound()}><Volume2 size={16} aria-hidden="true" />Tap to turn on sound</button>}
      {visual !== "off" && !current?.vision && <div className="voice-pill warn" role="status">
        <span>{current?.name || "This model"} can&apos;t see images, so your {visual === "camera" ? "camera" : "screen"} isn&apos;t sent.{seeing ? "" : " None of your models can."}</span>
        {seeing && <button type="button" className="text-button" onClick={() => onModel(seeing.id)}>Use {seeing.name}</button>}
      </div>}
      {notice && <p className="voice-notice" role="status">{notice}</p>}
      {answered && <div className="voice-captions voice-away" role="status"><p className="voice-caption-reply">{answered}</p></div>}
      {device.kind === "iphone" && phase !== "error" && <p className="voice-note voice-away-note">{device.speakHidden
        ? "On iPhone, answers keep speaking while Model Chat is in the background or the phone is locked. Listening pauses and picks up again when you come back."
        : "On iPhone, listening pauses while Model Chat isn't on screen and picks up again when you come back."}</p>}
      {prefs.captions && (heard || spoken) && <div className="voice-captions">
        {heard && <p className="voice-caption-you"><span className="sr-only">You said: </span>{heard}</p>}
        {spoken && <p className="voice-caption-reply"><span className="sr-only">Answer: </span>{captionTail(spoken)}</p>}
      </div>}
    </div>
    {settings && <section id="voice-settings" className="voice-settings" aria-label="Voice settings">
      <div className="voice-settings-head"><h2>Voice settings</h2>
        <button type="button" className="voice-icon" aria-label="Close voice settings" onClick={() => setSettings(false)}><X size={16} /></button></div>
      {status.voices.length > 0 && <label className="voice-field"><span>Voice</span>
        <select value={voice ?? ""} onChange={event => update({ voice: event.target.value })}>
          {status.voices.map(item => <option key={item.id} value={item.id}>{voiceLabel(item)}</option>)}
        </select></label>}
      <label className="voice-field"><span>Speed <output>{prefs.speed.toFixed(2)}×</output></span>
        <input type="range" min={VOICE_SPEED.min} max={VOICE_SPEED.max} step={VOICE_SPEED.step} value={prefs.speed} onChange={event => update({ speed: Number(event.target.value) })} /></label>
      <div className="voice-field"><span id="voice-pause-label">Pause before I answer</span>
        <div className="voice-segments" role="group" aria-labelledby="voice-pause-label">
          {(Object.keys(PAUSE_PRESETS) as PausePreset[]).map(option => <button key={option} type="button" aria-pressed={prefs.pause === option} onClick={() => update({ pause: option })}>
            {PAUSE_LABELS[option]}<small>{(PAUSE_PRESETS[option] / 1000).toFixed(1)} s</small></button>)}
        </div></div>
      {status.webSearch && <label className="voice-switch"><input type="checkbox" role="switch" checked={prefs.web} onChange={event => update({ web: event.target.checked })} />
        <span>Search the web</span></label>}
      <p className="voice-latency">{delay !== null ? `Answer started ${delay.toFixed(1)} s after you stopped.` : "How long answers take to start shows here after the first one."}</p>
      <p className="voice-note">Your speech becomes text on the host computer; only that text (and a camera or screen picture, when one is on) goes to Copilot. Answers are spoken by voices on the host. No audio is kept; the conversation is saved in this chat.</p>
    </section>}
    <footer className="voice-controls">
      {device.camera && <button type="button" className="voice-control" aria-label="Camera" aria-pressed={visual === "camera"} title={visual === "camera" ? "Turn the camera off" : "Show the model what your camera sees"}
        onClick={() => void engine.current?.setVisual(visual === "camera" ? "off" : "camera")}>{visual === "camera" ? <Camera size={22} /> : <CameraOff size={22} />}</button>}
      {device.camera && device.phone && visual === "camera" && <button type="button" className="voice-control" aria-label={facing === "user" ? "Use the back camera" : "Use the front camera"}
        title="Switch camera" onClick={() => engine.current?.switchCamera()}><SwitchCamera size={22} /></button>}
      {device.screen && !device.phone && <button type="button" className="voice-control" aria-label="Share screen" aria-pressed={visual === "screen"} title={visual === "screen" ? "Stop sharing your screen" : "Show the model your screen"}
        onClick={() => void engine.current?.setVisual(visual === "screen" ? "off" : "screen")}><ScreenShare size={22} /></button>}
      <button type="button" className="voice-control" aria-label="Captions" aria-pressed={prefs.captions} title={prefs.captions ? "Hide captions" : "Show captions"}
        onClick={() => update({ captions: !prefs.captions })}>{prefs.captions ? <Captions size={22} /> : <CaptionsOff size={22} />}</button>
      <button type="button" className="voice-control mute" aria-label="Mute" aria-pressed={muted} title={muted ? "Unmute the microphone" : "Mute the microphone"}
        onClick={() => { const next = !muted; setMuted(next); engine.current?.setMuted(next); }}>{muted ? <MicOff size={22} /> : <Mic size={22} />}</button>
      <button type="button" className="voice-control end" aria-label="End voice chat" title="End voice chat (Esc)" onClick={onClose}><PhoneOff size={22} /></button>
    </footer>
  </dialog>;
}
