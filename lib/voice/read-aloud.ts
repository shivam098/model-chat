import type { ReadAloudEvent } from "../contracts";
import { AppError } from "../errors";
import { SpeechSegmenter } from "./speech-text";
import { speak } from "./worker";

/**
 * Read aloud with voice mode's local voices: a saved reply as speech, one piece at a time (NDJSON), so playback starts with the first
 * sentence while the rest is still being made. Markdown, code and tables are skipped as in voice mode. Stopping (the client closing
 * the request) stops making speech.
 */
export function readAloud(text: string, voice: string, speed: number, signal: AbortSignal) {
  const pieces = new SpeechSegmenter().next(text, true);
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const encoder = new TextEncoder();
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    start(sink) {
      const send = (event: ReadAloudEvent) => {
        if (!open) return;
        try { sink.enqueue(encoder.encode(JSON.stringify(event) + "\n")); } catch { open = false; stop(); }
      };
      void (async () => {
        try {
          if (!pieces.length) { send({ type: "empty" }); return; }
          for (const [index, piece] of pieces.entries()) {
            controller.signal.throwIfAborted();
            const speech = await speak(piece, voice, speed, controller.signal);
            send({ type: "speech", index, text: piece, pcm: speech.pcm, sampleRate: speech.sampleRate });
          }
          send({ type: "done" });
        } catch (error) {
          if (!controller.signal.aborted) send({ type: "error", error: error instanceof AppError ? error.message : "This reply couldn't be read aloud." });
        } finally {
          signal.removeEventListener("abort", stop);
          if (open) { open = false; try { sink.close(); } catch { /* Already closed. */ } }
        }
      })();
    },
    cancel() { open = false; stop(); },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
}
