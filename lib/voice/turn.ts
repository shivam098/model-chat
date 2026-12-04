import { AppError } from "../errors";
import type { StreamEvent, VoiceStreamEvent, VoiceTiming } from "../contracts";
import { SpeechSegmenter, cleanTranscript } from "./speech-text";
import { speak, type Transcript } from "./worker";

export { cleanTranscript };

export interface VoiceTurnInput {
  signal: AbortSignal;
  voice: string;
  speed: number;
  transcript: (signal: AbortSignal) => Promise<{ transcript: Transcript; reused: boolean; waitMs: number }>;
  /** Saves the camera or screen frame (if any) and returns the file ids to attach. */
  frame: (send: (event: VoiceStreamEvent) => void) => Promise<string[]>;
  /**
   * Starts the reply (the ordinary chat stream, or one adopting the reply started speculatively at the pause); `release` closes a
   * session started early that the reply didn't use; `speculations` counts the speculative replies this turn started.
   */
  reply: (content: string, fileIds: string[]) => Promise<{ response: Response; prewarmed: () => boolean; release: () => void; speculative?: boolean; speculations?: number }>;
  audit: (outcome: "allowed" | "denied" | "error", reason: string) => void;
}

/**
 * One spoken turn as a stream (NDJSON): the transcript, then the reply's own events, with the reply spoken piece by piece as it is
 * written (speech events in order), then server timings. Stopping (the client aborting) cancels the reply, which keeps its partial text.
 */
export function voiceTurn(input: VoiceTurnInput) {
  const started = Date.now();
  const controller = new AbortController();
  const abort = () => controller.abort();
  input.signal.addEventListener("abort", abort, { once: true });
  if (input.signal.aborted) controller.abort();
  const encoder = new TextEncoder();
  let open = true;
  let inner: ReadableStreamDefaultReader<Uint8Array> | undefined;
  // Stopping cancels the reply's own stream too, which stops the reply and keeps its partial text.
  controller.signal.addEventListener("abort", () => { void inner?.cancel().catch(() => undefined); }, { once: true });
  const stream = new ReadableStream<Uint8Array>({
    start(sink) {
      const write = (line: string) => {
        if (!open) return;
        try { sink.enqueue(encoder.encode(line + "\n")); } catch { open = false; controller.abort(); }
      };
      const send = (event: VoiceStreamEvent) => write(JSON.stringify(event));
      const timing: VoiceTiming = {};
      void (async () => {
        let release: (() => void) | undefined;
        try {
          const heard = await input.transcript(controller.signal);
          timing.audioWait = heard.waitMs; timing.transcribe = Date.now() - started; timing.reusedTranscript = heard.reused;
          const text = cleanTranscript(heard.transcript.text);
          if (!text) { send({ type: "empty" }); input.audit("allowed", "nothing said"); return; }
          send({ type: "transcript", text, language: heard.transcript.language });
          const fileIds = await input.frame(send);
          controller.signal.throwIfAborted();
          const reply = await input.reply(text, fileIds);
          release = reply.release;
          timing.speculative = Boolean(reply.speculative);
          timing.speculations = reply.speculations ?? 0;
          inner = reply.response.body!.getReader();
          if (controller.signal.aborted) void inner.cancel().catch(() => undefined);
          const decoder = new TextDecoder();
          const segmenter = new SpeechSegmenter();
          let buffer = "", written = "", index = 0, voiceFailed = false;
          let speaking = Promise.resolve();
          // Pieces are synthesised one after another and sent in order; the reply keeps streaming meanwhile.
          const say = (pieces: string[]) => {
            for (const piece of pieces) {
              const at = index++;
              speaking = speaking.then(async () => {
                if (voiceFailed || controller.signal.aborted) return;
                try {
                  const speech = await speak(piece, input.voice, input.speed, controller.signal);
                  timing.firstSpeech ??= Date.now() - started;
                  send({ type: "speech", index: at, text: piece, pcm: speech.pcm, sampleRate: speech.sampleRate });
                } catch (error) {
                  if (controller.signal.aborted) return;
                  voiceFailed = true;
                  console.error("[model-chat] Voice: speech failed:", error instanceof Error ? error.message.slice(0, 160) : "Unknown");
                  send({ type: "notice", text: "The voice couldn't read this reply aloud, so it's shown as text." });
                }
              });
            }
          };
          for (;;) {
            const { done, value } = await inner.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let end: number;
            while ((end = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
              if (!line.trim()) continue;
              write(line);
              let event: StreamEvent;
              try { event = JSON.parse(line) as StreamEvent; } catch { continue; }
              if (event.type === "delta") { timing.firstToken ??= Date.now() - started; written += event.text; say(segmenter.next(written)); }
              else if (event.type === "replace") { written = event.text; say(segmenter.next(written)); }
              else if (event.type === "done" && event.message.status === "complete") say(segmenter.next(event.message.content || written, true));
            }
          }
          await speaking;
          timing.prewarmed = reply.prewarmed();
          input.audit("allowed", `${heard.transcript.language} · ${(heard.transcript.audioMs / 1000).toFixed(1)} s spoken · transcribed in ${heard.transcript.elapsedMs} ms${timing.prewarmed ? " · session started early" : ""}${timing.speculations ? ` · ${timing.speculations} early start${timing.speculations === 1 ? "" : "s"}, ${timing.speculative ? "one used" : "none used"}` : ""}`);
        } catch (error) {
          if (!controller.signal.aborted) send({ type: "error", error: error instanceof AppError ? error.message : "This voice turn failed. Please try again." });
          input.audit(controller.signal.aborted ? "denied" : "error", controller.signal.aborted ? "cancelled" : error instanceof AppError ? `http_${error.status}` : "failed");
        } finally {
          release?.();
          send({ type: "timing", timing });
          send({ type: "speech-done" });
          input.signal.removeEventListener("abort", abort);
          if (open) { open = false; try { sink.close(); } catch { /* Already closed. */ } }
        }
      })();
    },
    cancel() { open = false; controller.abort(); void inner?.cancel().catch(() => undefined); },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
}
