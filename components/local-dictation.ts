"use client";

import {
  CHUNK_SAMPLES, DICTATION_MAX_MS, DICTATION_QUIET_MS, DICTATION_SILENCE_MS, MAX_CHUNK_SAMPLES, PcmQueue, Resampler, VoiceActivityDetector,
  floatToPcm16, hiddenPolicy, orbLevel, pcm16ToBytes,
} from "@/lib/voice-client";
import { captureFor, retry, scriptProcessorCapture, stopStream, thisDevice, uuid, withTimeout, type Api, type Capture } from "./voice-mode";

export type DictationPhase = "starting" | "recording" | "transcribing";
/** Why recording ended: Stop, silence after speech, the time limit, or nothing heard at all (not transcribed). */
export type DictationStop = "user" | "silence" | "limit" | "quiet";
export interface DictationResult { text: string; language: "en" | "hi" | null; reason: DictationStop; ms: number }
/** A failure described in our own words; others (HTTP, microphone) are described by voiceFailure. */
export class DictationProblem extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}
export interface DictationView {
  phase(phase: DictationPhase): void;
  /** The microphone level, 0 to 1, for the meter (about 50 times a second while recording). */
  level(value: number): void;
}
/** Starting a session normally takes well under a second; past this the server or the link isn't answering. */
const SESSION_MS = 20_000;
/** Writing out up to two minutes of speech takes seconds; past this something is stuck. */
const TRANSCRIBE_MS = 90_000;
/** No microphone sound this long after it opened: the sound is asleep or the microphone is in use. */
const NO_SOUND_MS = 6000;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const isAbort = (error: unknown) => (error as { name?: string } | null)?.name === "AbortError";

/**
 * Dictate with this PC's speech engine, the same one voice chat listens with: the microphone is captured as in voice chat (16 kHz),
 * sent in chunks to a voice session while you speak, and written out there when you tap Stop, after DICTATION_SILENCE_MS of silence,
 * or at DICTATION_MAX_MS. The audio stays only in the host's memory until it's written out; nothing is saved and no model is asked.
 */
export class LocalDictation {
  private readonly life = new AbortController();
  private readonly turn = uuid();
  private readonly queue = new PcmQueue();
  private readonly vad = new VoiceActivityDetector({ silenceMs: DICTATION_SILENCE_MS, maxUtteranceMs: DICTATION_MAX_MS + 10_000 });
  private readonly listen = (samples: Float32Array) => this.onFrame(samples);
  private readonly uploads: Promise<unknown>[] = [];
  private resampler: Resampler;
  private session: Promise<string> = Promise.reject(new DOMException("Not started.", "AbortError"));
  private mic: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private capture: Capture | null = null;
  private seq = -1;
  private frames = 0;
  private heardSpeech = false;
  private ended: DictationStop | null = null;
  private finish: ((reason: DictationStop) => void) | null = null;
  private failure: unknown = null;
  private cancelled = false;
  /**
   * An iPhone stops the microphone while the page is in the background (as for voice chat), and other browsers may mute it there:
   * dictation then stops and writes out what was said so far, instead of waiting for a silence that never comes.
   */
  private readonly onHidden = () => {
    if (document.visibilityState === "hidden" && hiddenPolicy(thisDevice()) === "pause") this.stop("user");
  };

  constructor(private readonly audio: AudioContext, private readonly api: Api, private readonly view: DictationView) {
    this.resampler = new Resampler(audio.sampleRate);
    this.session.catch(() => undefined);
  }

  /** Records until it stops, then returns what was said (empty when nothing was heard). Rejects on a failure or cancel(). */
  async run(): Promise<DictationResult> {
    const signal = this.life.signal;
    this.view.phase("starting");
    document.addEventListener("visibilitychange", this.onHidden);
    this.session = retry(() => this.api<{ sessionId: string }>("/api/voice/sessions", { method: "POST", body: JSON.stringify({ purpose: "dictation" }), signal }), signal, 3)
      .then(({ sessionId }) => sessionId);
    this.session.catch(error => this.fail(error));
    try {
      await this.open();
      this.view.phase("recording");
      void this.watchSound();
      const reason = await new Promise<DictationStop>(resolve => { this.finish = resolve; if (this.ended) resolve(this.ended); });
      this.detach();
      this.check();
      const ms = this.vad.time;
      if (reason === "quiet") return { text: "", language: null, reason, ms };
      this.view.phase("transcribing");
      while (this.queue.length) this.send(this.queue.take(MAX_CHUNK_SAMPLES));
      const id = await withTimeout(this.session, SESSION_MS);
      await Promise.all(this.uploads);
      this.check();
      if (this.seq < 0) return { text: "", language: null, reason, ms };
      // Aborted at the time limit as well as on cancel, so the host stops writing it out (and frees the speech worker).
      const request = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; request.abort(); }, TRANSCRIBE_MS);
      const onCancel = () => request.abort();
      signal.addEventListener("abort", onCancel, { once: true });
      let result: { text: string; language: "en" | "hi" };
      try {
        result = await retry(() => this.api<{ text: string; language: "en" | "hi" }>(`/api/voice/sessions/${id}/dictate`, {
          method: "POST", body: JSON.stringify({ turn: this.turn, seq: this.seq }), signal: request.signal,
        }), request.signal, 2);
      } catch (error) {
        if (timedOut) throw new DictationProblem("Writing out what you said took too long. Tap the microphone to try again.", "TranscribeTimeout");
        throw error;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onCancel);
      }
      this.check();
      return { text: result.text, language: result.language, reason, ms };
    } finally {
      this.close();
    }
  }
  /** Stop recording and write out what was said (Stop, or the reasons it stops by itself). */
  stop(reason: DictationStop = "user") {
    if (this.ended) return;
    this.ended = reason;
    this.finish?.(reason);
  }
  /** Stop and discard: nothing is written out. */
  cancel() {
    this.cancelled = true;
    this.life.abort();
    this.stop("user");
  }
  private fail(error: unknown) {
    if (isAbort(error) && this.cancelled) return;
    this.failure ??= error;
    this.stop("user");
  }
  private check() {
    if (this.cancelled) throw new DOMException("Dictation cancelled.", "AbortError");
    if (this.failure) throw this.failure;
  }

  private async open() {
    const devices = navigator.mediaDevices;
    if (!devices?.getUserMedia) {
      throw new DictationProblem(window.isSecureContext ? "This browser can't use a microphone here. Try Safari, Chrome, Edge or Brave, or type instead."
        : "Dictate needs Model Chat's secure (https) address.", "NoMicrophoneApi");
    }
    void this.audio.resume().catch(() => undefined);
    const stream = await devices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (this.ended) { stopStream(stream); return; }
    this.mic = stream;
    for (const track of stream.getAudioTracks()) {
      track.onended = () => this.stop("user");
      track.onmute = () => { if (document.visibilityState === "hidden") this.stop("user"); };
    }
    let capture: Capture;
    try { capture = await captureFor(this.audio); }
    catch (error) { throw new DictationProblem(`This browser couldn't process microphone audio (${(error as { name?: string } | null)?.name || "Error"}). Type instead.`, "NoCapture"); }
    if (this.ended) return;
    this.attach(capture);
    // Opening the microphone can pause an iPhone's sound; the tap that started dictation unlocked it, so this resumes it.
    void this.audio.resume().catch(() => undefined);
  }
  private attach(capture: Capture) {
    if (!this.mic) return;
    if (this.capture) { this.capture.listener = null; this.source?.disconnect(); }
    this.capture = capture;
    capture.listener = this.listen;
    this.source ??= this.audio.createMediaStreamSource(this.mic);
    this.source.connect(capture.node);
  }
  /** No sound from the microphone: wake the sound, swap a silent worklet for the ScriptProcessor, and in the end say so. */
  private async watchSound() {
    const since = performance.now();
    let swapped = false;
    while (!this.ended && this.frames === 0) {
      const waited = performance.now() - since;
      if (waited > NO_SOUND_MS) {
        this.fail(new DictationProblem("No sound is reaching Dictate from your microphone. Check another app isn't using it, then tap the microphone again.", "NoSound"));
        return;
      }
      if (waited > 1000) void this.audio.resume().catch(() => undefined);
      if (!swapped && waited > 2500 && String(this.audio.state) === "running" && this.capture?.kind === "audioworklet") {
        swapped = true;
        try { this.attach(await scriptProcessorCapture(this.audio)); } catch { /* Reported as no sound. */ }
      }
      await sleep(100);
    }
  }
  private onFrame(samples: Float32Array) {
    if (this.ended) return;
    this.frames++;
    this.queue.push(floatToPcm16(this.resampler.process(samples)));
    for (const event of this.vad.process(samples, this.audio.sampleRate)) {
      if (event.type === "speech") this.heardSpeech = true;
      else if (event.type === "end") this.stop(event.reason === "max" ? "limit" : "silence");
    }
    this.view.level(orbLevel(this.vad.lastDb));
    while (this.queue.length >= CHUNK_SAMPLES) this.send(this.queue.take(MAX_CHUNK_SAMPLES));
    if (!this.heardSpeech && this.vad.time >= DICTATION_QUIET_MS) this.stop("quiet");
    else if (this.vad.time >= DICTATION_MAX_MS) this.stop("limit");
  }
  private send(samples: Int16Array) {
    const seq = ++this.seq;
    const body = pcm16ToBytes(samples);
    const signal = this.life.signal;
    const upload = this.session.then(id => retry(() => this.api(`/api/voice/sessions/${id}/audio?turn=${this.turn}&seq=${seq}`, {
      method: "POST", signal, body, headers: { "Content-Type": "application/octet-stream" },
    }), signal, 6));
    upload.catch(error => this.fail(error));
    this.uploads.push(upload);
  }
  private detach() {
    if (this.capture?.listener === this.listen) this.capture.listener = null;
    this.source?.disconnect();
    this.source = null;
    if (this.mic) stopStream(this.mic);
    this.mic = null;
    this.view.level(0);
  }
  private close() {
    document.removeEventListener("visibilitychange", this.onHidden);
    this.detach();
    // The host drops the audio when it's written out; closing the session ends anything left (and is audited).
    void this.session.then(id => this.api(`/api/voice/sessions/${id}`, { method: "DELETE" })).catch(() => undefined);
  }
}
