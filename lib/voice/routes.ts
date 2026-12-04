import { z } from "zod";
import type { AccessContext, AccessService } from "../access";
import type { VoiceStatus } from "../contracts";
import { AppError } from "../errors";
import { readJson } from "../http";
import { THINKING_LEVELS, type ThinkingLevel } from "../thinking";
import { webSearchStatus } from "../web-search";
import { activeVoiceSessions, closeVoiceSession, openVoiceSession, voiceSession, warmInBackground } from "./session";
import { voiceAvailability } from "./worker";

/**
 * Voice mode's own endpoints: availability and the voice catalogue, opening and closing a voice session, the audio of a turn
 * as it is spoken, a hint at short pauses (early transcription) and at speech onset (start the Copilot session early).
 * The turn itself is POST /api/chats/:chatId/voice. For every account, never while acting as another user.
 */
export const VOICE_ACTING = "Voice mode isn't available while acting as another user.";
export interface VoiceTurnChoice { chatId: string; model: string; thinking?: ThinkingLevel; web: boolean }
export type PrepareVoiceTurn = (vs: ReturnType<typeof voiceSession>, input: VoiceTurnChoice) => Promise<void>;
/** Starts the turn's reply speculatively at a pause (the turn's transcript so far, with these settings); see Speculation. */
export type SpeculateVoiceTurn = (vs: ReturnType<typeof voiceSession>, turn: string, seq: number, input: VoiceTurnChoice) => void;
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
  if (s.length === 2 && s[1] === "sessions" && method === "POST") {
    const availability = voiceAvailability();
    if (!availability.available) throw new AppError(503, availability.reason);
    const session = openVoiceSession(userId, ctx.sessionId);
    guard.record(ctx, "voice.start", session.id, "allowed", "opened", true);
    // The speech engine warms up while the user starts talking; a failure shows when the first turn needs it.
    warmInBackground();
    return Response.json({ sessionId: session.id });
  }
  const sessionId = s[2];
  if (s[1] !== "sessions" || !sessionId || !z.uuid().safeParse(sessionId).success) throw new AppError(404, "Endpoint not found.");
  const vs = voiceSession(sessionId, userId, ctx.sessionId);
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
  if (s.length === 4 && s[3] === "onset" && method === "POST") {
    const input = await readJson(request, choiceSchema);
    await turns.prepare(vs, { chatId: input.chatId, model: input.model, thinking: input.thinking ?? undefined, web: input.web });
    return Response.json({ ok: true });
  }
  throw new AppError(404, "Endpoint not found.");
}
