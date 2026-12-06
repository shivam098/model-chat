import type { Tool } from "@github/copilot-sdk";
import type { PreparedSession, ReplyInput } from "./copilot";
import type { ImageAccess } from "./image-tool";
import type { SourceLog } from "./reader-tools";
import type { ThinkingLevel } from "./thinking";

/** Everything that fixes a reply's Copilot session, worked out before the reply so that its session can start early (voice mode, typing). */
export interface ReplyPlan {
  web: boolean; imageGeneration?: ImageAccess; tools: Tool[]; toolInstruction?: string; reasoningEffort?: ThinkingLevel;
  /** Extra system instruction (voice mode's spoken style). */
  style?: string;
  /** Sources the plan's reader tools read, listed with the reply's web sources (web-enabled plans). */
  sources?: SourceLog;
  /** Points the plan's tools at the reply that runs them (they exist before it does). */
  bind(input: ReplyInput): void;
}
export interface PreparedReply { plan: ReplyPlan; session: PreparedSession }
/** A session started early is kept this long: below the runtime's 300 s session idle timeout. */
export const PREPARED_MS = 4 * 60_000;

interface Slot { key: string; promise: Promise<PreparedReply | null>; timer: ReturnType<typeof setTimeout>; at: number }
const state = globalThis as typeof globalThis & { modelChatPrewarm?: Map<string, Slot> };
const slots = state.modelChatPrewarm ||= new Map<string, Slot>();

/**
 * Text chat's pre-warm: when someone starts typing, a Copilot session for exactly that chat, model, thinking level and web setting
 * starts (nothing is sent, so no model request and no cost), and sending the message uses it if all of these still match. One per
 * sign-in and account; discarded when its key changes, after PREPARED_MS unused, or at sign-out. Returns whether one started.
 */
export function prewarm(owner: string, key: string, start: () => Promise<PreparedReply>) {
  const current = slots.get(owner);
  if (current && current.key === key && Date.now() - current.at < PREPARED_MS) return false;
  discardPrewarm(owner);
  const promise = start().catch(error => {
    console.error("[model-chat] Couldn't start a session early:", error instanceof Error ? error.message.slice(0, 160) : "Unknown");
    return null;
  });
  const timer = setTimeout(() => { if (slots.get(owner)?.promise === promise) discardPrewarm(owner); }, PREPARED_MS);
  timer.unref?.();
  slots.set(owner, { key, promise, timer, at: Date.now() });
  return true;
}
/** The session started early for this key (the reply then owns and closes it); any other is closed. Waits if it's still starting. */
export async function takePrewarmed(owner: string, key: string) {
  const current = slots.get(owner);
  if (!current) return undefined;
  slots.delete(owner);
  clearTimeout(current.timer);
  if (current.key !== key || Date.now() - current.at >= PREPARED_MS) { close(current); return undefined; }
  return (await current.promise) ?? undefined;
}
export function discardPrewarm(owner: string) {
  const current = slots.get(owner);
  if (!current) return;
  slots.delete(owner);
  clearTimeout(current.timer);
  close(current);
}
/** At sign-out: every session started early for this sign-in. */
export function discardSessionPrewarms(sessionId: string) {
  for (const owner of [...slots.keys()]) if (owner.startsWith(`${sessionId}:`)) discardPrewarm(owner);
}
function close(slot: Slot) { void slot.promise.then(prepared => prepared?.session.close()).catch(() => undefined); }
