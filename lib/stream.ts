import type { Store } from "./store";
import { AppError } from "./errors";
import { copilotError, type ReplyRunner } from "./copilot";
import { LIMITS, type StreamEvent, type Message, type MessageStatus, type NativeImage, type WebSource } from "./contracts";
import { finalizeSources } from "./web-search";
import { REPLY_SILENCE_MS, silenceMinutes, silenceWatchdog } from "./reply-watchdog";
import { WAITING_STAGE, reserveMemory, waitForMemory, type MemoryProbe } from "./capacity";
import { leftOutNote, waitForFiles, type LeftOut } from "./file-wait";

/**
 * A message sent while some of its files are still uploading or processing: the reply waits for them on the host (a reload, another
 * device or the page going away doesn't matter), then `build` works out its request from the files that arrived.
 */
export interface FileWait {
  fileIds: string[];
  build(turn: { user: Message; assistant: Message }, ready: string[], left: LeftOut[]): { prompt: string } | Promise<{ prompt: string }>;
  idleMs?: number; pollMs?: number;
}

/** Someone following a reply: the request that started it, or a page that came back to it (see followReply). */
interface Listener { send(event: StreamEvent): void; close(): void }
type ActiveReply = {
  userId: string; actorId: string; sessionId?: string; controller: AbortController; listeners: Set<Listener>;
  /** The turn as it is now, for a page that rejoins it. */
  snapshot(): StreamEvent;
};
export interface StreamSecurity {
  actorId: string;
  sessionId: string;
  check: () => void;
  accepted: (userMessageId: string, assistantMessageId: string) => void;
  finished: (messageId: string, status: MessageStatus, accessLost: boolean) => void;
}
const state = globalThis as typeof globalThis & { modelChatActive?: Map<string, ActiveReply> };
const active = state.modelChatActive ||= new Map();

export function stopReply(store: Store, userId: string, chatId: string) {
  store.chat(userId, chatId);
  const job = active.get(chatId);
  if (job?.userId === userId) job.controller.abort();
}
export function stopUserReplies(userId: string) {
  for (const job of active.values()) if (job.userId === userId) job.controller.abort();
}
export function hasSessionReply(sessionId: string) {
  return [...active.values()].some(job => job.sessionId === sessionId);
}
export function stopSessionReplies(sessionId: string) {
  for (const job of active.values()) if (job.sessionId === sessionId) job.controller.abort();
}
/**
 * Starts a reply and returns the stream that follows it. The reply runs on the server on its own: the browser going away (a phone
 * putting the page in the background, a dropped connection, a closed tab) doesn't stop it, and its text keeps being saved. It ends
 * only when it finishes, fails, falls silent (the watchdog), loses access, or is stopped: Stop in the chat, sign-out, or `stopSignal`
 * (voice mode's interruption). A page that comes back follows it again with followReply.
 */
export function createChatStream(store: Store, userId: string, chatId: string, content: string, model: string, fileIds: string[], prompt: string, runner: ReplyRunner, stopSignal: AbortSignal | undefined, security?: StreamSecurity, images?: NativeImage[], options: { silenceMs?: number; thinking?: string | null; edit?: { editOf: string; keepFileIds?: string[] }; memory?: MemoryProbe; voice?: boolean; waitFor?: FileWait } = {}) {
  const silenceMs = options.silenceMs ?? REPLY_SILENCE_MS;
  // Any number of chats can generate at once; each chat runs one reply at a time (the composer keeps the next message as a draft).
  if (active.has(chatId)) throw new AppError(409, "A reply is already running in this chat.");
  const controller = new AbortController();
  const turn = store.db.transaction(() => {
    security?.check();
    const turn = store.beginTurn(userId, chatId, content, model, fileIds, options.thinking, options.edit, options.voice, Boolean(options.waitFor));
    security?.accepted(turn.user.id, turn.assistant.id);
    return turn;
  })();
  const listeners = new Set<Listener>();
  let text = "";
  let reasoning = "";
  let found: WebSource[] = [];
  let contextNote: string | undefined;
  let filesNote: string | undefined;
  let stage = options.waitFor ? "Waiting for the attached files" : "Generating reply";
  // While it waits for its files the reply can start without the rest (POST .../messages/:id/leave-out); pages show that choice.
  let waiting = Boolean(options.waitFor);
  const sources = () => found.length ? finalizeSources(found, text) : undefined;
  const job: ActiveReply = {
    userId, actorId: security?.actorId ?? userId, sessionId: security?.sessionId, controller, listeners,
    snapshot: () => ({ type: "resume", user: turn.user, stage, ...(waiting ? { waiting } : {}),
      assistant: { ...turn.assistant, content: text, reasoning, ...(sources() ? { sources: sources() } : {}), ...(contextNote ? { contextNote } : {}), ...(filesNote ? { filesNote } : {}) } }),
  };
  active.set(chatId, job);
  const stop = () => controller.abort();
  stopSignal?.addEventListener("abort", stop, { once: true });
  if (stopSignal?.aborted) controller.abort();
  const send = (event: StreamEvent) => { for (const listener of [...listeners]) listener.send(event); };
  // The request that started the reply follows it first; it must be listening before the "start" event below.
  const response = listen(listeners);
  let accessLost = false;
  const checkAccess = () => {
    if (accessLost) return false;
    try { security?.check(); return true; }
    catch {
      accessLost = true;
      controller.abort();
      send({ type: "error", error: "Access to this workspace ended. The reply was stopped and any accepted partial text stays in its original chat." });
      return false;
    }
  };
  send({ type: "start", ...turn });
  void (async () => {
    // A reply that only attached files (for example an image) is complete without text.
    let attached = false;
    let lastSave = 0;
    let status: MessageStatus = "complete";
    let error: string | null = null;
    const persist = () => {
      if (Date.now() - lastSave > 250) {
        store.saveReply(userId, chatId, turn.assistant.id, text, "streaming", null, reasoning, sources());
        lastSave = Date.now();
      }
    };
    const accept = (value: string, replace: boolean) => {
      if (controller.signal.aborted || !checkAccess()) return;
      text = replace ? value : text + value;
      send(replace ? { type: "replace", text } : { type: "delta", text: value });
      persist();
    };
    // Reasoning is display-only: kept with the reply, capped, and never returned to the model as context.
    const acceptReasoning = (value: string, replace: boolean) => {
      if (controller.signal.aborted || !checkAccess()) return;
      const next = replace ? value : reasoning + value;
      if (next.length > LIMITS.reasoningCharacters) {
        if (reasoning.length >= LIMITS.reasoningCharacters) return;
        reasoning = next.slice(0, LIMITS.reasoningCharacters);
        send({ type: "reasoning", text: reasoning, replace: true });
      } else {
        reasoning = next;
        send(replace ? { type: "reasoning", text: reasoning, replace: true } : { type: "reasoning", text: value });
      }
      persist();
    };
    // No fixed deadline: only a request the runtime has gone completely silent on is ended. Heartbeats below don't count.
    const watchdog = silenceWatchdog(silenceMs, () => controller.abort(new Error("silent")));
    // Keeps the browser, the local server's socket timeout and the Cloudflare link alive however long the reply runs.
    const heartbeat = setInterval(() => { if (checkAccess()) send({ type: "progress", stage, ...(waiting ? { waiting } : {}) }); }, 15_000);
    const authorizationTimer = security ? setInterval(checkAccess, 500) : undefined;
    let releaseMemory: (() => void) | undefined;
    let stoppedWaiting = false;
    try {
      if (options.waitFor) {
        const { fileIds, build, idleMs, pollMs } = options.waitFor;
        const resume = watchdog.hold();
        try {
          const arrived = await waitForFiles(fileIds, () => store.fileStates(chatId, fileIds), {
            signal: controller.signal, idleMs, pollMs,
            onStage: value => { if (value === stage) return; stage = value; if (checkAccess()) send({ type: "progress", stage, waiting: true }); },
          });
          waiting = false;
          if (arrived.left.length) {
            filesNote = leftOutNote(arrived.left, fileIds.length);
            store.setFilesNote(userId, chatId, turn.assistant.id, filesNote);
            if (checkAccess()) send({ type: "files", note: filesNote });
          }
          stage = "Preparing attachments"; if (checkAccess()) send({ type: "progress", stage });
          prompt = (await build(turn, arrived.ready, arrived.left)).prompt;
          stage = "Generating reply"; if (checkAccess()) send({ type: "progress", stage });
        } catch (cause) {
          stoppedWaiting = waiting;
          throw cause;
        } finally { waiting = false; resume(); }
        controller.signal.throwIfAborted();
      }
      // Only when this computer is genuinely short of memory does a reply wait to start; Stop works while it waits.
      releaseMemory = reserveMemory(options.memory) ?? undefined;
      if (!releaseMemory) {
        const resume = watchdog.hold();
        try {
          releaseMemory = (await waitForMemory(controller.signal, () => { stage = WAITING_STAGE; if (checkAccess()) send({ type: "progress", stage }); }, options.memory)).release;
          stage = "Generating reply"; if (checkAccess()) send({ type: "progress", stage });
        } finally { resume(); }
        controller.signal.throwIfAborted();
      }
      await runner({ model, prompt, images, authorize: security?.check, signal: controller.signal, assistantMessageId: turn.assistant.id,
        onAttachments: () => { attached = true; if (checkAccess()) send({ type: "attachments" }); },
        onCodeEvent: event => { if (checkAccess()) send({ type: "code", event }); },
        onWeb: update => {
          if (controller.signal.aborted || !checkAccess()) return;
          found = update.sources;
          send({ type: "web", searching: update.searching, searches: update.searches, sources: sources() ?? [] });
          persist();
        },
        onActivity: watchdog.touch, holdActivity: watchdog.hold, onProgress: value => { stage = value; if (checkAccess()) send({ type: "progress", stage }); },
        onContext: note => { contextNote = note; if (checkAccess()) send({ type: "context", note }); },
        onFilesNote: note => {
          if (controller.signal.aborted || !checkAccess()) return;
          filesNote = filesNote ? `${filesNote} ${note}` : note;
          store.setFilesNote(userId, chatId, turn.assistant.id, filesNote);
          send({ type: "files", note: filesNote });
        },
        onDelta: value => accept(value, false), onReplace: value => accept(value, true), onReasoning: acceptReasoning });
      if (controller.signal.aborted) throw new DOMException("Reply cancelled", "AbortError");
      if (!text.trim() && !attached) throw new AppError(503, "Copilot returned no text. The request was saved, but no answer was generated.");
    } catch (cause) {
      status = controller.signal.aborted ? "cancelled" : "error";
      if (controller.signal.reason instanceof Error && controller.signal.reason.message === "silent") {
        status = "error";
        error = `The model stopped responding: nothing arrived for ${silenceMinutes(silenceMs)}, so the reply was ended. ${text.trim() ? "The partial text above is saved." : "No text had arrived yet."}`;
      }
      else if (controller.signal.aborted && stoppedWaiting) error = "Stopped while waiting for the attached files. They stay with your message, and Retry starts the reply again.";
      else if (controller.signal.aborted) error = "Reply stopped. Any partial text is saved.";
      else error = copilotError(cause).message;
    } finally {
      watchdog.stop();
      releaseMemory?.();
      clearInterval(heartbeat);
      clearInterval(authorizationTimer);
      stopSignal?.removeEventListener("abort", stop);
      checkAccess();
      if (accessLost) { status = "cancelled"; error = "Reply stopped because the actor's access ended. Partial text remains in this chat."; }
      try {
        const message = store.saveReply(userId, chatId, turn.assistant.id, text, status, error, reasoning, sources());
        security?.finished(message.id, status, accessLost);
        if (!accessLost) send({ type: "done", message });
      } catch (saveError) {
        try { security?.finished(turn.assistant.id, "error", accessLost); }
        catch (auditError) { console.error("[model-chat] Reply audit failed:", auditError instanceof Error ? auditError.name : "Unknown"); }
        console.error("[model-chat] Could not save final reply:", saveError instanceof Error ? saveError.name : "Unknown");
        send({ type: "error", error: "The reply could not be saved. Reload this chat before continuing." });
      } finally {
        if (active.get(chatId) === job) active.delete(chatId);
        for (const listener of [...listeners]) listener.close();
        listeners.clear();
      }
    }
  })();
  return response;
}

/** The reply running in this chat, for a page that comes back to it: the turn as it is now, then everything after. Null when none runs. */
export function followReply(store: Store, userId: string, chatId: string) {
  store.chat(userId, chatId);
  const job = active.get(chatId);
  if (!job || job.userId !== userId || job.controller.signal.aborted) return null;
  // The snapshot and the subscription happen in one step, so no event is missed or repeated.
  return listen(job.listeners, job.snapshot());
}

/** A stream (NDJSON) that follows a reply until it ends. Closing it (the browser went away) only stops following; the reply goes on. */
function listen(listeners: Set<Listener>, first?: StreamEvent) {
  const encoder = new TextEncoder();
  let listener: Listener | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(sink) {
      let open = true;
      listener = {
        send: event => {
          if (!open) return;
          try { sink.enqueue(encoder.encode(JSON.stringify(event) + "\n")); }
          catch { open = false; listeners.delete(listener!); }
        },
        close: () => { if (!open) return; open = false; try { sink.close(); } catch { /* Already closed. */ } },
      };
      if (first) listener.send(first);
      listeners.add(listener);
    },
    cancel() { if (listener) listeners.delete(listener); },
  });
  return new Response(stream, { headers: {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
  } });
}
