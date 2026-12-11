import { z } from "zod";
import type { AccessContext, AccessService } from "../access";
import type { VoiceStatus } from "../contracts";
import { AppError } from "../errors";
import { readJson } from "../http";
import { THINKING_LEVELS, type ThinkingLevel } from "../thinking";
import { webSearchStatus } from "../web-search";
import { activeVoiceSessions, closeVoiceSession, openVoiceSession, voiceSession, warmInBackground } from "./session";
import { cleanTranscript } from "./speech-text";
import { voiceAvailability } from "./worker";

/**
 * Voice mode's own endpoints: availability and the voice catalogue, opening and closing a voice session, the audio of a turn
 * as it is spoken, a hint at short pauses (early transcription) and at speech onset (start the Copilot session early).
 * The turn itself is POST /api/chats/:chatId/voice. Dictate uses the same session and audio, then .../dictate turns it into text
 * for the message box (no reply). For every account, never while acting as another user.
 */
export const VOICE_ACTING = "Voice mode isn't available while acting as another user.";
export interface VoiceTurnChoice { chatId: string; model: string; thinking?: ThinkingLevel; web: boolean }
export type PrepareVoiceTurn = (vs: ReturnType<typeof voiceSession>, input: VoiceTurnChoice) => Promise<void>;
/** Starts the turn's reply speculatively at a pause (the turn's transcript so far, with these settings); see Speculation. */
export type SpeculateVoiceTurn = (vs: ReturnType<typeof voiceSession>, turn: string, seq: number, input: VoiceTurnChoice) => void;
/**
 * Where opening voice mode got to in the browser (see VoiceEngine.diagnose): names and numbers only, never audio or content.
 * `blocked` is a tap on Voice chat while it couldn't start (step: what it waited for); step `open` is the tap itself (creating sound).
 */
const word = (max: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{1,${max}}$`));
export const DIAGNOSTIC_STEPS = ["open", "session", "permission", "wake", "tap", "capture", "sound", "models", "model", "reply", "loading"] as const;
const diagnosticSchema = z.object({
  outcome: z.enum(["connected", "failed", "abandoned", "blocked"]),
  step: z.enum(DIAGNOSTIC_STEPS),
  error: word(40).nullable(),
  ms: z.number().int().min(0).max(24 * 3_600_000),
  sampleRate: z.number().int().min(0).max(768_000).nullable(),
  audioState: word(20).nullable(),
  capture: z.enum(["audioworklet", "scriptprocessor"]).nullable(),
  fallback: word(40).nullable(),
  frames: z.number().int().min(0).max(1_000_000),
  standalone: z.boolean(),
  device: z.enum(["iphone", "phone", "computer"]),
  /** Safari's navigator.audioSession: whether it exists, the type voice chat set, and its state. */
  audioSession: z.boolean().default(false),
  sessionType: word(20).nullable().default(null),
  sessionState: word(20).nullable().default(null),
}).strict();
/**
 * Coming back to the page after it was in the background during voice chat or Read aloud: how long it was hidden, how much of the
 * scheduled speech played meanwhile (from the AudioContext's clock), and what the browser did. Names and numbers only, never content.
 */
const backgroundSchema = z.object({
  kind: z.enum(["voice", "read"]),
  hiddenMs: z.number().int().min(0).max(24 * 3_600_000),
  /** Seconds of speech played while hidden, and how much was scheduled to play in that time. */
  played: z.number().min(0).max(86_400),
  expected: z.number().min(0).max(86_400),
  /** How far the AudioContext's clock moved while hidden (it stops while the context is interrupted). */
  advanced: z.number().min(-1).max(86_400),
  /** An answer was in progress at hide and was kept speaking. */
  kept: z.boolean(),
  /** The AudioContext's states while hidden, in order (e.g. "running" or "running,interrupted"). */
  states: z.string().regex(/^[a-z]{1,16}(,[a-z]{1,16}){0,9}$/),
  audioState: word(20).nullable(),
  /** The reply's stream dropped, or speech was stopped from the lock screen, while hidden; the inaudible keep-alive ran. */
  dropped: z.boolean(),
  lockPause: z.boolean(),
  keepAlive: z.boolean(),
  audioSession: z.boolean(),
  sessionType: word(20).nullable(),
  sessionHide: word(20).nullable(),
  sessionReturn: word(20).nullable(),
  standalone: z.boolean(),
  device: z.enum(["iphone", "phone", "computer"]),
}).strict();
/** Dictate (the microphone by the message box): how each attempt ended and which engine heard it, never what was said. */
const dictationSchema = z.object({
  outcome: z.enum(["ended", "failed"]),
  /** This PC's speech engine, or the browser's speech service (where the engine isn't set up, or while acting). */
  engine: z.enum(["local", "browser"]).default("browser"),
  error: word(40).nullable(),
  ms: z.number().int().min(0).max(24 * 3_600_000),
  heard: z.boolean(),
  standalone: z.boolean(),
  device: z.enum(["iphone", "phone", "computer"]),
}).strict();
const choiceSchema = z.object({ chatId: z.uuid(), model: z.string().min(1).max(128), thinking: z.enum(THINKING_LEVELS).nullish(), web: z.boolean().default(false) }).strict();

export async function handleVoiceApi(request: Request, s: string[], ctx: AccessContext, guard: AccessService, turns: { prepare: PrepareVoiceTurn; speculate: SpeculateVoiceTurn }): Promise<Response> {
  const method = request.method;
  guard.check(ctx);
  const userId = ctx.subject.id;
  if (s.length === 1 && method === "GET") {
    const availability = ctx.delegationId ? { available: false as const, reason: VOICE_ACTING } : voiceAvailability();
    const status: VoiceStatus = availability.available
      ? { available: true, reason: null, voices: availability.config.tts.voices, defaultVoice: availability.config.tts.defaultVoice ?? availability.config.tts.voices[0].id, webSearch: webSearchStatus(ctx, guard).enabled }
      : { available: false, reason: availability.reason, voices: [], defaultVoice: null, webSearch: false };
    // The app asks this when it opens: the speech engine starts loading then, so the first spoken turn doesn't wait for it.
    if (availability.available) warmInBackground();
    return Response.json(status);
  }
  if (ctx.delegationId) { guard.record(ctx, "voice.request", null, "denied", "acting", true); throw new AppError(403, VOICE_ACTING); }
  if (s.length === 2 && s[1] === "diagnostic" && method === "POST") {
    const d = await readJson(request, diagnosticSchema, 4096);
    const reason = `${d.outcome} step=${d.step} error=${d.error ?? "-"} ms=${d.ms} rate=${d.sampleRate ?? "-"} audio=${d.audioState ?? "-"} capture=${d.capture ?? "-"}`
      + ` fallback=${d.fallback ?? "-"} frames=${d.frames} standalone=${d.standalone ? 1 : 0} device=${d.device}`
      + ` session=${d.audioSession ? 1 : 0} type=${d.sessionType ?? "-"} sstate=${d.sessionState ?? "-"}`;
    guard.record(ctx, "voice.connect", null, d.outcome === "connected" ? "allowed" : d.outcome === "blocked" ? "denied" : "error", reason, true);
    return Response.json({ ok: true });
  }
  if (s.length === 2 && s[1] === "background" && method === "POST") {
    const d = await readJson(request, backgroundSchema, 2048);
    const reason = `${d.kind} hidden=${(d.hiddenMs / 1000).toFixed(1)}s played=${d.played.toFixed(1)}s expected=${d.expected.toFixed(1)}s advanced=${d.advanced.toFixed(1)}s`
      + ` kept=${d.kept ? 1 : 0} states=${d.states} audio=${d.audioState ?? "-"} dropped=${d.dropped ? 1 : 0} lockpause=${d.lockPause ? 1 : 0} keepalive=${d.keepAlive ? 1 : 0}`
      + ` session=${d.audioSession ? 1 : 0} type=${d.sessionType ?? "-"} sstate=${d.sessionHide ?? "-"}>${d.sessionReturn ?? "-"} standalone=${d.standalone ? 1 : 0} device=${d.device}`;
    // Speech that should have played while hidden but didn't is the failure this row exists to catch.
    guard.record(ctx, "voice.background", null, d.expected - d.played > 0.5 ? "error" : "allowed", reason, true);
    return Response.json({ ok: true });
  }
  if (s.length === 2 && s[1] === "dictation" && method === "POST") {
    const d = await readJson(request, dictationSchema, 2048);
    const reason = `${d.outcome} error=${d.error ?? "-"} ms=${d.ms} heard=${d.heard ? 1 : 0} standalone=${d.standalone ? 1 : 0} device=${d.device} engine=${d.engine}`;
    guard.record(ctx, "voice.dictation", null, d.outcome === "ended" && d.heard ? "allowed" : "error", reason, true);
    return Response.json({ ok: true });
  }
  if (s.length === 2 && s[1] === "sessions" && method === "POST") {
    const { purpose } = await readJson(request, z.object({ purpose: z.enum(["chat", "dictation"]).default("chat") }).strict(), 1024);
    const availability = voiceAvailability();
    if (!availability.available) throw new AppError(503, availability.reason);
    const session = openVoiceSession(userId, ctx.sessionId);
    guard.record(ctx, "voice.start", session.id, "allowed", purpose === "dictation" ? "opened dictation" : "opened", true);
    // The speech engine warms up while the user starts talking; a failure shows when the first turn needs it.
    warmInBackground();
    return Response.json({ sessionId: session.id });
  }
  const sessionId = s[2];
  if (s[1] !== "sessions" || !sessionId || !z.uuid().safeParse(sessionId).success) throw new AppError(404, "Endpoint not found.");
  const vs = voiceSession(sessionId, userId, ctx.sessionId);
  // Coming back to a page that was in the background: is this voice session still open? (A 404 means start a new one.)
  if (s.length === 3 && method === "GET") return Response.json({ ok: true });
  if (s.length === 3 && method === "DELETE") {
    closeVoiceSession(vs.id);
    guard.record(ctx, "voice.stop", vs.id, "allowed", "closed", true);
    return Response.json({ ok: true });
  }
  if (s.length === 4 && s[3] === "audio" && method === "POST") {
    const params = new URL(request.url).searchParams;
    const turn = z.uuid().parse(params.get("turn"));
    const seq = z.coerce.number().int().min(0).max(5000).parse(params.get("seq"));
    if (Number(request.headers.get("content-length") || 0) > 64 * 1024) throw new AppError(413, "Audio chunks can be at most 64 KB.");
    const bytes = Buffer.from(await request.arrayBuffer());
    vs.addAudio(turn, seq, bytes);
    return Response.json({ ok: true });
  }
  if (s.length === 4 && s[3] === "pause" && method === "POST") {
    // `speculate` (no camera or screen this turn): also start the reply now with what was said so far.
    const { turn, seq, speculate } = await readJson(request, z.object({ turn: z.uuid(), seq: z.number().int().min(0).max(5000), speculate: choiceSchema.optional() }).strict());
    vs.pause(turn, seq);
    if (speculate) turns.speculate(vs, turn, seq, { chatId: speculate.chatId, model: speculate.model, thinking: speculate.thinking ?? undefined, web: speculate.web });
    return Response.json({ ok: true });
  }
  if (s.length === 4 && s[3] === "stop" && method === "POST") {
    const { turn } = await readJson(request, z.object({ turn: z.uuid() }).strict());
    vs.stopTurn(turn);
    return Response.json({ ok: true });
  }
  // Dictate: the turn's audio (chunks 0..seq, as for a spoken turn) becomes text for the message box. No reply, nothing saved: the
  // audio is dropped once written out. If that fails it's kept for a retry, and closing the session (the client always does) drops it.
  if (s.length === 4 && s[3] === "dictate" && method === "POST") {
    const { turn, seq } = await readJson(request, z.object({ turn: z.uuid(), seq: z.number().int().min(0).max(5000) }).strict());
    const { transcript } = await vs.transcript(turn, seq, request.signal);
    vs.dropTurn(turn);
    return Response.json({ text: cleanTranscript(transcript.text), language: transcript.language, audioMs: transcript.audioMs });
  }
  if (s.length === 4 && s[3] === "onset" && method === "POST") {
    const input = await readJson(request, choiceSchema);
    await turns.prepare(vs, { chatId: input.chatId, model: input.model, thinking: input.thinking ?? undefined, web: input.web });
    return Response.json({ ok: true });
  }
  throw new AppError(404, "Endpoint not found.");
}
