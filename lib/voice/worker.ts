import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { dataDirectory } from "../config";
import { AppError } from "../errors";
import { runtimeEnvironment } from "../runtime-env.mjs";

/**
 * Voice mode's local speech: resident Python workers (scripts/voice-worker.py) that keep Whisper and the voice model loaded,
 * one pool for listening (speech to text) and one for speaking (text to speech), so transcription never waits behind speech,
 * and neither waits behind the upload queue. They start when someone opens voice mode and stop after a while unused.
 */
type Role = "stt" | "tts";
const configSchema = z.object({
  python: z.string(),
  stt: z.object({ modelName: z.string(), workers: z.number().int().min(1).max(4).optional(), threads: z.number().int().min(1).max(32).optional() }).passthrough(),
  tts: z.object({ engine: z.string(), workers: z.number().int().min(1).max(4).optional(), threads: z.number().int().min(1).max(32).optional(),
    voices: z.array(z.object({ id: z.string(), name: z.string(), languages: z.array(z.string()), gender: z.string() })).min(1),
    defaultVoice: z.string().optional() }).passthrough(),
}).passthrough();
export type VoiceConfig = z.infer<typeof configSchema>;
const IDLE_MS = 15 * 60_000;
const READY_MS = 180_000;
const REQUEST_MS = 60_000;
export const voiceConfigPath = () => path.join(dataDirectory, "voice-config.json");

export function readVoiceConfig(): VoiceConfig {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(voiceConfigPath(), "utf8")); }
  catch { throw new AppError(503, "Voice mode isn't set up on this computer. The host owner can run npm run setup:voice."); }
  const result = configSchema.safeParse(raw);
  if (!result.success || !path.isAbsolute(result.data.python) || !existsSync(result.data.python)) {
    throw new AppError(503, "Voice mode's local speech setup is incomplete. The host owner can run npm run setup:voice again.");
  }
  return result.data;
}
export function voiceAvailability() {
  try { const config = readVoiceConfig(); return { available: true as const, config }; }
  catch (error) { return { available: false as const, reason: error instanceof AppError ? error.message : "Voice mode isn't available." }; }
}

interface Pending { id: string; line: string; resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; signal?: AbortSignal; queuedAt: number; startedAt?: number }
class Worker {
  child?: ChildProcessWithoutNullStreams;
  ready?: Promise<void>;
  current?: Pending;
  private buffer = "";
  constructor(readonly role: Role, readonly index: number, private onIdle: () => void) {}
  start(config: VoiceConfig) {
    if (this.ready) return this.ready;
    const threads = (this.role === "stt" ? config.stt.threads : config.tts.threads) ?? (this.role === "stt" ? 8 : 4);
    const child = spawn(config.python, [path.resolve("scripts", "voice-worker.py"), "--role", this.role, "--config", voiceConfigPath(), "--threads", String(threads)], {
      env: { ...runtimeEnvironment(), NODE_ENV: process.env.NODE_ENV || "production", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1", PYTHONIOENCODING: "utf-8" },
      windowsHide: true,
    });
    this.child = child;
    let errors = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { errors = (errors + chunk).slice(-2000); });
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new AppError(503, "The local speech engine took too long to start.")); this.stop(); }, READY_MS);
      child.stdout.setEncoding("utf8").on("data", chunk => {
        this.buffer += chunk;
        let end: number;
        while ((end = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, end).trim(); this.buffer = this.buffer.slice(end + 1);
          if (!line) continue;
          let message: Record<string, unknown>;
          try { message = JSON.parse(line); } catch { continue; }
          if (message.event === "ready") { clearTimeout(timer); resolve(); continue; }
          const pending = this.current;
          if (!pending || message.id !== pending.id) continue;
          this.current = undefined;
          if (message.ok === false) pending.reject(new AppError(502, `Local speech failed: ${String(message.error ?? "unknown error").slice(0, 200)}`));
          else pending.resolve(message);
          this.onIdle();
        }
      });
      child.once("exit", code => {
        clearTimeout(timer);
        const failure = new AppError(503, `The local speech engine stopped${code === null ? "" : ` (code ${code})`}.`);
        reject(failure);
        this.current?.reject(failure); this.current = undefined;
        if (errors.trim()) console.error(`[model-chat] Voice ${this.role} worker: ${errors.trim().split("\n").slice(-3).join(" | ").slice(0, 400)}`);
        this.child = undefined; this.ready = undefined; this.buffer = "";
        this.onIdle();
      });
      child.once("error", () => reject(new AppError(503, "The local speech engine couldn't start. The host owner can run npm run setup:voice.")));
    });
    this.ready.catch(() => undefined);
    return this.ready;
  }
  run(pending: Pending) {
    this.current = pending;
    pending.startedAt = Date.now();
    this.child!.stdin.write(pending.line + "\n");
    const timer = setTimeout(() => { if (this.current === pending) { pending.reject(new AppError(504, "Local speech took too long.")); this.stop(); } }, REQUEST_MS);
    const clear = () => clearTimeout(timer);
    pending.resolve = (resolve => (value: Record<string, unknown>) => { clear(); resolve(value); })(pending.resolve);
    pending.reject = (reject => (error: Error) => { clear(); reject(error); })(pending.reject);
  }
  stop() { if (this.child && !this.child.killed) this.child.kill(); }
}

class Pool {
  workers: Worker[] = [];
  queue: Pending[] = [];
  lastUsed = Date.now();
  stats = { requests: 0, busyMs: 0, waitMs: 0 };
  private config?: VoiceConfig;
  constructor(readonly role: Role) {}
  size(config: VoiceConfig) { return (this.role === "stt" ? config.stt.workers : config.tts.workers) ?? 1; }
  async warm(config: VoiceConfig) {
    this.lastUsed = Date.now();
    this.config = config;
    while (this.workers.length < this.size(config)) this.workers.push(new Worker(this.role, this.workers.length, () => this.pump()));
    await Promise.all(this.workers.map(worker => worker.start(config)));
  }
  request(config: VoiceConfig, payload: Record<string, unknown>, signal?: AbortSignal) {
    this.lastUsed = Date.now();
    void this.warm(config).catch(() => undefined);
    const id = `${this.role}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason ?? new DOMException("Cancelled", "AbortError")); return; }
      const pending: Pending = { id, line: JSON.stringify({ id, ...payload }), queuedAt: Date.now(), signal,
        resolve: value => { this.account(pending); resolve(value); }, reject: error => { this.account(pending); reject(error); } };
      // A request that is still queued when its turn is cancelled is dropped; one already running finishes (it's short).
      signal?.addEventListener("abort", () => {
        const at = this.queue.indexOf(pending);
        if (at >= 0) { this.queue.splice(at, 1); reject(signal.reason ?? new DOMException("Cancelled", "AbortError")); }
      }, { once: true });
      this.queue.push(pending);
      this.pump();
    });
  }
  private account(pending: Pending) {
    this.stats.requests++;
    if (pending.startedAt) { this.stats.waitMs += pending.startedAt - pending.queuedAt; this.stats.busyMs += Date.now() - pending.startedAt; }
  }
  pump() {
    for (const worker of this.workers) {
      if (!this.queue.length) return;
      if (worker.current) continue;
      // A worker that stopped (or crashed) restarts while there is work waiting.
      if (!worker.child && this.config) void worker.start(this.config).catch(() => undefined);
      const ready = worker.ready;
      if (!ready) continue;
      void ready.then(() => {
        if (worker.current || !this.queue.length || !worker.child) return;
        worker.run(this.queue.shift()!);
      }, error => { const next = this.queue.shift(); next?.reject(error instanceof Error ? error : new Error(String(error))); });
    }
  }
  stop() { for (const worker of this.workers) worker.stop(); this.workers = []; }
  get busy() { return this.workers.filter(worker => worker.current).length; }
}

export interface VoiceEngine {
  transcribe(pcm: Buffer, signal?: AbortSignal, prompt?: string, previous?: Transcript["language"]): Promise<Transcript>;
  speak(text: string, voice: string, speed: number, signal?: AbortSignal): Promise<Speech>;
}
const state = globalThis as typeof globalThis & { modelChatVoicePools?: Record<Role, Pool>; modelChatVoiceSweep?: ReturnType<typeof setInterval>; modelChatVoiceUsers?: () => number; modelChatVoiceEngine?: VoiceEngine };
/** For tests: replace the Python workers. */
export function setVoiceEngine(engine: VoiceEngine | null) { state.modelChatVoiceEngine = engine ?? undefined; }
const pools = state.modelChatVoicePools ||= { stt: new Pool("stt"), tts: new Pool("tts") };

/** Starts (or keeps) both workers warm; resolves once they're ready. `activeSessions` lets the idle sweep keep them while voice mode is open. */
export async function warmVoice(activeSessions: () => number) {
  const config = readVoiceConfig();
  state.modelChatVoiceUsers = activeSessions;
  state.modelChatVoiceSweep ||= setInterval(() => {
    const idle = (state.modelChatVoiceUsers?.() ?? 0) === 0;
    for (const pool of Object.values(pools)) if (idle && pool.workers.length && !pool.busy && !pool.queue.length && Date.now() - pool.lastUsed > IDLE_MS) pool.stop();
  }, 60_000);
  state.modelChatVoiceSweep.unref?.();
  await Promise.all([pools.stt.warm(config), pools.tts.warm(config)]);
}
export interface Transcript { text: string; language: "en" | "hi"; audioMs: number; elapsedMs: number }
/**
 * Transcribes 16 kHz mono Int16 PCM in English or Hindi (never another language), in the script that was spoken. `previous` is the
 * language of the conversation's last turn: short or unclear speech is heard in it rather than switching on weak evidence.
 */
export async function transcribe(pcm: Buffer, signal?: AbortSignal, prompt = "", previous?: Transcript["language"]): Promise<Transcript> {
  if (state.modelChatVoiceEngine) return state.modelChatVoiceEngine.transcribe(pcm, signal, prompt, previous);
  const result = await pools.stt.request(readVoiceConfig(), { op: "transcribe", pcm: pcm.toString("base64"), prompt, ...(previous ? { previous } : {}) }, signal);
  return { text: String(result.text ?? "").trim(), language: result.language === "hi" ? "hi" : "en", audioMs: Number(result.audioMs) || 0, elapsedMs: Number(result.elapsedMs) || 0 };
}
export interface Speech { pcm: string; sampleRate: number; audioMs: number; elapsedMs: number }
/** Speaks one piece of text with a voice from the catalogue; returns base64 Int16 mono PCM. */
export async function speak(text: string, voice: string, speed: number, signal?: AbortSignal): Promise<Speech> {
  if (state.modelChatVoiceEngine) return state.modelChatVoiceEngine.speak(text, voice, speed, signal);
  const result = await pools.tts.request(readVoiceConfig(), { op: "speak", text: text.slice(0, 600), voice, speed: Math.min(1.4, Math.max(0.7, speed)) }, signal);
  return { pcm: String(result.pcm ?? ""), sampleRate: Number(result.sampleRate) || 24000, audioMs: Number(result.audioMs) || 0, elapsedMs: Number(result.elapsedMs) || 0 };
}
/** Load figures for the owner's reports: requests served, time spent working and waiting, per pool. */
export function voiceLoad() {
  return Object.fromEntries(Object.entries(pools).map(([role, pool]) => [role, { workers: pool.workers.length, busy: pool.busy, queued: pool.queue.length, ...pool.stats }]));
}
export function stopVoiceWorkers() { for (const pool of Object.values(pools)) pool.stop(); }
