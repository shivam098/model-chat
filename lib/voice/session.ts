import { randomUUID } from "node:crypto";
import { AppError } from "../errors";
import type { Tool } from "@github/copilot-sdk";
import type { PreparedSession, ReplyInput } from "../copilot";
import type { ImageAccess } from "../image-tool";
import type { ThinkingLevel } from "../thinking";
import { cleanTranscript } from "./speech-text";
import type { Speculation } from "./speculation";
import { transcribe, voiceAvailability, warmVoice, type Transcript } from "./worker";

/**
 * One open voice view: the audio of its current turn (16 kHz mono Int16 PCM, sent in numbered chunks while the user speaks),
 * a transcription started early when the user pauses, the Copilot session started when they begin speaking, and the reply
 * started speculatively at the pause. Audio stays in memory only until the turn is transcribed; nothing is written to disk.
 */
const MAX_TURN_BYTES = 120 * 16_000 * 2;
const MAX_CHUNK_BYTES = 64 * 1024;
const SESSION_IDLE_MS = 10 * 60_000;
/** Below the runtime's 300 s session idle timeout. */
const PREPARED_MS = 4 * 60_000;
const SESSIONS_PER_USER = 3;
const TURNS_KEPT = 3;
/** A speculative reply whose turn never finishes (the user went offline) is cancelled after this long. */
const SPECULATION_MS = 20_000;
/**
 * Hearing short, unclear speech in the previous turn's language. Off pending the user's choice: measured, it fixes short Hindi
 * heard as English (43 of 93 cuts) but turns short English after a Hindi turn into Hindi (80 of 96 sentences).
 */
const BIAS_TO_PREVIOUS_LANGUAGE = false;

interface Turn { chunks: Map<number, Buffer>; bytes: number; waiters: (() => void)[]; early?: { seq: number; promise: Promise<Transcript> }; stop: AbortController; at: number }
/** Audio of a turn that never finished (the user went offline or the page was hidden) is dropped after this long. */
const TURN_MS = 3 * 60_000;
/** Everything that fixes a voice turn's Copilot session, worked out before the turn so a session can be started while the user speaks. */
export interface VoicePlan {
  key: string; web: boolean; imageGeneration?: ImageAccess; tools: Tool[]; toolInstruction?: string; reasoningEffort?: ThinkingLevel;
  /** Points the plan's tools at the reply that runs them (they exist before it does). */
  bind(input: ReplyInput): void;
}
export interface PreparedTurn { plan: VoicePlan; session: PreparedSession }
interface Prepared { key: string; promise: Promise<PreparedTurn | null>; at: number }
interface Speculating {
  turn: string; seq: number; key: string; controller: AbortController; timer: ReturnType<typeof setTimeout>;
  made: Promise<{ speculation: Speculation; content: string } | null>;
}
export type StartSpeculation = (content: string) => Promise<Speculation | null>;
export class VoiceSession {
  readonly id = randomUUID();
  lastUsed = Date.now();
  private turns = new Map<string, Turn>();
  private prepared?: Prepared;
  private restart?: { key: string; start: () => Promise<PreparedTurn> };
  private speculating?: Speculating;
  private attempts = new Map<string, number>();
  /** The language of the last finished turn: short, unclear speech is heard in it. */
  private language?: Transcript["language"];
  closed = false;
  constructor(readonly userId: string, readonly authSessionId: string) {}

  private turn(id: string) {
    let turn = this.turns.get(id);
    if (!turn) {
      for (const [old, item] of this.turns) if (Date.now() - item.at > TURN_MS) this.turns.delete(old);
      turn = { chunks: new Map(), bytes: 0, waiters: [], stop: new AbortController(), at: Date.now() };
      this.turns.set(id, turn);
      while (this.turns.size > TURNS_KEPT) this.turns.delete(this.turns.keys().next().value!);
    }
    return turn;
  }
  addAudio(turnId: string, seq: number, bytes: Buffer) {
    this.lastUsed = Date.now();
    if (bytes.length > MAX_CHUNK_BYTES || bytes.length % 2) throw new AppError(400, "Audio chunks must be 16-bit PCM of at most 64 KB.");
    const turn = this.turn(turnId);
    if (turn.chunks.has(seq)) return;
    if (turn.bytes + bytes.length > MAX_TURN_BYTES) throw new AppError(413, "One spoken turn can be at most 2 minutes long.");
    // Audio after the pause the speculative reply started at: the user kept talking, so that reply is cancelled.
    if (this.speculating?.turn === turnId && seq > this.speculating.seq) this.discardSpeculation();
    turn.chunks.set(seq, bytes);
    turn.bytes += bytes.length;
    for (const wake of turn.waiters.splice(0)) wake();
  }
  /** The audio of chunks 0..seq, waiting briefly for any still on their way. */
  async audio(turnId: string, seq: number, signal: AbortSignal, waitMs = 5000) {
    const turn = this.turn(turnId);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const missing = Array.from({ length: seq + 1 }, (_, index) => index).filter(index => !turn.chunks.has(index));
      if (!missing.length) break;
      if (Date.now() > deadline) throw new AppError(408, "Some of the audio didn't arrive. Please say that again.");
      signal.throwIfAborted();
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, 100); turn.waiters.push(() => { clearTimeout(timer); resolve(); }); });
    }
    return Buffer.concat(Array.from({ length: seq + 1 }, (_, index) => turn.chunks.get(index)!));
  }
  /** At a short pause, transcribes what has arrived so far; the finished turn reuses it if nothing was said after the pause. */
  pause(turnId: string, seq: number) {
    this.lastUsed = Date.now();
    const turn = this.turn(turnId);
    if (turn.early && turn.early.seq >= seq) return;
    const controller = new AbortController();
    const previous = this.previousLanguage();
    const promise = this.audio(turnId, seq, controller.signal, 1500).then(pcm => transcribe(pcm, undefined, "", previous));
    promise.catch(() => undefined);
    turn.early = { seq, promise };
  }
  /** The turn's transcript: the early one when it covered all of the audio, otherwise a fresh transcription. */
  async transcript(turnId: string, seq: number, signal: AbortSignal): Promise<{ transcript: Transcript; reused: boolean; waitMs: number }> {
    const started = Date.now();
    const turn = this.turn(turnId);
    if (turn.early?.seq === seq) {
      try {
        const transcript = await turn.early.promise;
        if (cleanTranscript(transcript.text)) this.language = transcript.language;
        return { transcript, reused: true, waitMs: 0 };
      } catch { /* Fall through to a fresh attempt. */ }
    }
    const pcm = await this.audio(turnId, seq, signal);
    const waitMs = Date.now() - started;
    const transcript = await transcribe(pcm, signal, "", this.previousLanguage());
    if (cleanTranscript(transcript.text)) this.language = transcript.language;
    return { transcript, reused: false, waitMs };
  }
  private previousLanguage() { return BIAS_TO_PREVIOUS_LANGUAGE ? this.language : undefined; }
  dropTurn(turnId: string) { this.turns.delete(turnId); }
  /** Stopped by the user (an interruption): works even before the turn's reply exists, and keeps it from starting. */
  stopTurn(turnId: string) { this.turn(turnId).stop.abort(); this.discardSpeculation(turnId); }
  turnSignal(turnId: string) { return this.turn(turnId).stop.signal; }

  /**
   * At a short pause, starts the reply with the transcript begun there (see Speculation). At most one runs: a later pause replaces
   * it, and more audio for the turn, a stop or the voice view closing cancels it. Nothing of it is seen unless the turn adopts it.
   */
  speculate(turnId: string, seq: number, key: string, start: StartSpeculation) {
    const early = this.turns.get(turnId)?.early;
    if (this.closed || !early || early.seq !== seq) return;
    const current = this.speculating;
    if (current && current.turn === turnId && current.seq === seq && current.key === key) return;
    this.discardSpeculation();
    const controller = new AbortController();
    const made = early.promise.then(async heard => {
      const content = cleanTranscript(heard.text);
      if (!content || controller.signal.aborted) return null;
      const speculation = await start(content);
      if (!speculation) return null;
      if (controller.signal.aborted) { speculation.discard(); this.refill(); return null; }
      this.attempts.set(turnId, (this.attempts.get(turnId) ?? 0) + 1);
      return { speculation, content };
    }).catch(error => {
      console.error("[model-chat] Voice: couldn't start the reply early:", error instanceof Error ? error.message.slice(0, 160) : "Unknown");
      return null;
    });
    const timer = setTimeout(() => { if (this.speculating?.controller === controller) this.discardSpeculation(); }, SPECULATION_MS);
    timer.unref?.();
    this.speculating = { turn: turnId, seq, key, controller, timer, made };
  }
  /** The speculative reply for this finished turn, if it was started with exactly this audio, configuration and transcript; any other is cancelled. */
  async takeSpeculation(turnId: string, seq: number, key: string, content: string) {
    const current = this.speculating;
    if (!current || current.turn !== turnId) return undefined;
    this.speculating = undefined;
    clearTimeout(current.timer);
    const made = await current.made;
    if (made && current.seq === seq && current.key === key && made.content === content && made.speculation.usable && !current.controller.signal.aborted) return made.speculation;
    current.controller.abort();
    made?.speculation.discard();
    this.refill();
    return undefined;
  }
  /** How many speculative replies this turn started (each one cost a Copilot request); forgotten once read. */
  speculations(turnId: string) {
    const count = this.attempts.get(turnId) ?? 0;
    this.attempts.delete(turnId);
    return count;
  }
  discardSpeculation(turnId?: string) {
    const current = this.speculating;
    if (!current || (turnId && current.turn !== turnId)) return;
    this.speculating = undefined;
    clearTimeout(current.timer);
    current.controller.abort();
    void current.made.then(made => made?.speculation.discard());
    // It may have taken the session started at the first sound: another starts now, while the user is still talking.
    this.refill();
  }

  /** Starts a Copilot session for the coming turn (kept for later utterances while its configuration still applies). */
  prepare(key: string, start: () => Promise<PreparedTurn>) {
    this.lastUsed = Date.now();
    this.restart = { key, start };
    const current = this.prepared;
    if (current && current.key === key && Date.now() - current.at < PREPARED_MS) return;
    this.discardPrepared();
    const promise = start().catch(error => {
      console.error("[model-chat] Voice: couldn't start a session early:", error instanceof Error ? error.message.slice(0, 160) : "Unknown");
      return null;
    });
    this.prepared = { key, promise, at: Date.now() };
  }
  /** After a speculative reply took the prepared session: starts another, for the finished turn if it doesn't match, or the next one. */
  refill() {
    if (!this.prepared && this.restart && !this.closed) this.prepare(this.restart.key, this.restart.start);
  }
  /** Hands the prepared session to a turn with this configuration (the turn then owns and closes it). */
  async takePrepared(key: string) {
    const current = this.prepared;
    if (!current || current.key !== key || Date.now() - current.at >= PREPARED_MS) { this.discardPrepared(); return undefined; }
    this.prepared = undefined;
    return (await current.promise) ?? undefined;
  }
  discardPrepared() {
    const current = this.prepared;
    this.prepared = undefined;
    if (current) void current.promise.then(prepared => prepared?.session.close()).catch(() => undefined);
  }
  close() {
    this.closed = true;
    this.discardSpeculation();
    this.discardPrepared();
    this.turns.clear();
  }
}

const state = globalThis as typeof globalThis & { modelChatVoiceSessions?: Map<string, VoiceSession>; modelChatVoiceSessionSweep?: ReturnType<typeof setInterval> };
const sessions = state.modelChatVoiceSessions ||= new Map<string, VoiceSession>();

export function openVoiceSession(userId: string, authSessionId: string) {
  sweepSessions();
  const mine = [...sessions.values()].filter(session => session.userId === userId).sort((a, b) => a.lastUsed - b.lastUsed);
  // Another tab or device of the same account: the oldest voice view beyond the limit is closed.
  while (mine.length >= SESSIONS_PER_USER) closeVoiceSession(mine.shift()!.id);
  const session = new VoiceSession(userId, authSessionId);
  sessions.set(session.id, session);
  state.modelChatVoiceSessionSweep ||= setInterval(sweepSessions, 60_000);
  state.modelChatVoiceSessionSweep.unref?.();
  return session;
}
/** The account's own voice session (from the same sign-in); anything else is "not found". */
export function voiceSession(id: string, userId: string, authSessionId: string) {
  const session = sessions.get(id);
  if (!session || session.closed || session.userId !== userId || session.authSessionId !== authSessionId) throw new AppError(404, "This voice session ended. Close voice mode and open it again.");
  session.lastUsed = Date.now();
  return session;
}
export function closeVoiceSession(id: string) {
  sessions.get(id)?.close();
  sessions.delete(id);
}
export function closeUserVoiceSessions(userId: string) {
  for (const session of sessions.values()) if (session.userId === userId) closeVoiceSession(session.id);
}
export function activeVoiceSessions() { return sessions.size; }
/** Loads the speech workers (if they aren't loaded) without waiting: at server start, when the app opens and when voice mode opens. */
export function warmInBackground() {
  if (!voiceAvailability().available) return;
  void warmVoice(activeVoiceSessions).catch(error => console.error("[model-chat] Voice workers didn't start:", error instanceof Error ? error.message : "Unknown"));
}
function sweepSessions() {
  for (const session of sessions.values()) if (Date.now() - session.lastUsed > SESSION_IDLE_MS) closeVoiceSession(session.id);
}
