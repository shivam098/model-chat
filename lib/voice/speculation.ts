import type { PreparedSession, ReplyInput, ReplyRunner } from "../copilot";

type Replay = (input: ReplyInput) => void;
/** What a speculative reply fixes itself; everything else (the message ids, the stream's callbacks) comes from the turn that adopts it. */
export type SpeculativeBase = Pick<ReplyInput, "model" | "prompt" | "images" | "authorize">;

/**
 * Voice mode's speculative start: a reply begun at a short pause with what had been said so far, before the turn is over. Its output
 * is held here, neither shown, spoken nor saved, and actions with side effects (saving a generated image, running code) wait too.
 * If the finished turn says exactly the same, the turn's ordinary reply adopts it: the held output first, then the rest as it
 * arrives. Otherwise it is discarded: its request is cancelled and nothing of it reaches the chat.
 */
export class Speculation {
  readonly started = Date.now();
  /** The chat's history when it started (set by the caller); a turn adopts it only if the history is still the same. */
  mark = "";
  prepared?: PreparedSession;
  private readonly controller = new AbortController();
  private held: Replay[] = [];
  private target?: ReplyInput;
  private failed = false;
  readonly done: Promise<void>;

  constructor(base: SpeculativeBase, runner: ReplyRunner, cleanup?: () => void) {
    const emit = (replay: Replay) => {
      if (this.controller.signal.aborted && !this.target) return;
      if (this.target) replay(this.target); else this.held.push(replay);
    };
    const self = this;
    const input: ReplyInput = {
      ...base,
      signal: this.controller.signal,
      get assistantMessageId() { return self.target?.assistantMessageId; },
      onDelta: text => emit(target => target.onDelta(text)),
      onReplace: text => emit(target => target.onReplace(text)),
      onReasoning: (text, replace) => emit(target => target.onReasoning?.(text, replace)),
      onWeb: update => emit(target => target.onWeb?.(update)),
      onProgress: stage => emit(target => target.onProgress?.(stage)),
      onContext: note => emit(target => target.onContext?.(note)),
      onAttachments: () => emit(target => target.onAttachments?.()),
      onCodeEvent: event => emit(target => target.onCodeEvent?.(event)),
      onActivity: () => self.target?.onActivity?.(),
      holdActivity: () => self.target?.holdActivity?.() ?? (() => undefined),
      defer: action => emit(() => action()),
    };
    this.done = Promise.resolve().then(() => runner(input)).catch(error => { this.failed = true; throw error; });
    this.done.catch(() => undefined).finally(() => cleanup?.());
  }
  /** Still worth adopting: not cancelled, and not ended by an error (a fresh reply is tried instead). */
  get usable() { return !this.controller.signal.aborted && !this.failed && !this.target; }
  /** The adopting reply's runner: what was held first, then everything as it arrives; stopping that reply stops this one. */
  adopt(input: ReplyInput): Promise<void> {
    const stop = () => this.controller.abort();
    input.signal.addEventListener("abort", stop, { once: true });
    if (input.signal.aborted) stop();
    this.target = input;
    for (const replay of this.held.splice(0)) replay(input);
    return this.done.finally(() => input.signal.removeEventListener("abort", stop));
  }
  discard() {
    if (this.target) return;
    this.held = [];
    this.controller.abort();
  }
}

/** Waits until a speculative reply is accepted (at once for an ordinary one); rejects if the reply is cancelled first. */
export function accepted(input: Pick<ReplyInput, "defer" | "signal">) {
  if (!input.defer) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cancelled = () => reject(input.signal.reason instanceof Error ? input.signal.reason : new DOMException("Reply cancelled", "AbortError"));
    if (input.signal.aborted) { cancelled(); return; }
    input.signal.addEventListener("abort", cancelled, { once: true });
    input.defer!(() => { input.signal.removeEventListener("abort", cancelled); resolve(); });
  });
}
