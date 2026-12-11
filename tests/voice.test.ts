import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import sharp from "sharp";
import type { ModelInfo, Tool } from "@github/copilot-sdk";
import { Store } from "../lib/store";
import { AccessService } from "../lib/access";
import { UploadStore } from "../lib/upload-store";
import { createChatStream } from "../lib/stream";
import { prepareImageTurn } from "../lib/image-turn";
import { safeSessionConfig, sessionKey, type ReplyRunner } from "../lib/copilot";
import { SpeechSegmenter, speakable, VOICE_STYLE } from "../lib/voice/speech-text";
import { cleanTranscript, voiceTurn } from "../lib/voice/turn";
import { closeVoiceSession, openVoiceSession, voiceSession } from "../lib/voice/session";
import { accepted, Speculation } from "../lib/voice/speculation";
import { setVoiceEngine } from "../lib/voice/worker";
import { handleVoiceApi } from "../lib/voice/routes";
import type { VoiceStreamEvent } from "../lib/contracts";

function fixture() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE user(id TEXT PRIMARY KEY,name TEXT,email TEXT,appRole TEXT DEFAULT 'user');
    CREATE TABLE session(id TEXT PRIMARY KEY,userId TEXT REFERENCES user(id) ON DELETE CASCADE,expiresAt TEXT);
    INSERT INTO user VALUES ('alice','Alice','alice@example.test','user'),('bob','Bob','bob@example.test','user');`);
  for (const user of ["alice", "bob"]) db.prepare("INSERT INTO session VALUES (?,?,?)").run(`${user}-session`, user, new Date(Date.now() + 3600_000).toISOString());
  const store = new Store(db);
  return { db, store, access: new AccessService(store), uploads: new UploadStore(store) };
}
const pieces = (text: string, steps = 1) => {
  const segmenter = new SpeechSegmenter();
  const out: string[] = [];
  for (let at = steps; at <= text.length; at += steps) out.push(...segmenter.next(text.slice(0, at)));
  out.push(...segmenter.next(text, true));
  return out;
};

test("speech: markdown, code, tables and links aren't read out; pieces end at sentences, with the first clause released early", () => {
  assert.equal(speakable("## Plan\n**Bold** and _soft_ text with [a link](https://example.com/x) and `npm test` [2]."), "Plan Bold and soft text with a link and npm test.");
  assert.equal(speakable("| a | b |\n|---|---|\n| 1 | 2 |\nAfter the table."), "After the table.");
  assert.equal(speakable("Visit https://example.com/page now."), "Visit the link now.");
  // Streamed one character at a time: the same pieces as at once.
  const reply = "Sure, here is the short version of what changed today, in brief. Dr. Rao said the 3.5 kg box costs ₹500! Is that okay?\n\n- First item\n- Second item";
  const spoken = pieces(reply);
  // The first piece is cut after six words when no clause has ended; two-word list items are too short to speak alone, so they join.
  assert.deepEqual(spoken, ["Sure, here is the short version", "of what changed today, in brief.", "Dr. Rao said the 3.5 kg box costs ₹500!", "Is that okay?", "First item, Second item"]);
  assert.deepEqual(pieces(reply, 7), spoken);
  // Hindi sentences end at the danda; numbered lists keep their numbers without becoming separate pieces.
  assert.deepEqual(pieces("हाँ, मैं आपकी मदद कर सकता हूँ। आज meeting तीन बजे है।"), ["हाँ, मैं आपकी मदद कर सकता हूँ।", "आज meeting तीन बजे है।"]);
  assert.deepEqual(pieces("Steps:\n1. Open the app.\n2. Tap voice."), ["Steps: 1, Open the app.", "2, Tap voice."]);
  // A code block is skipped once it closes, and nothing inside it is spoken while it is still being written.
  const code = "Here it is:\n```js\nconsole.log('hi. there');\n```\nRun it with node.";
  const segmenter = new SpeechSegmenter();
  assert.deepEqual(segmenter.next(code.slice(0, code.indexOf("there"))), ["Here it is:"]);
  assert.deepEqual(segmenter.next(code, true), ["Run it with node."]);
  // A long piece without punctuation is cut at a space.
  const long = pieces(Array.from({ length: 60 }, (_, i) => `word${i}`).join(" "));
  assert.ok(long.length >= 2 && long.every(piece => piece.length <= 220), long.join(" | "));
  // Emoji aren't read out, and one- or two-word fragments are spoken together with what follows.
  assert.deepEqual(pieces("Yes! 🎉 That works. Great 👍🏽."), ["Yes! That works.", "Great."]);
  assert.deepEqual(pieces("हाँ। मैं आपकी मदद कर सकता हूँ।"), ["हाँ। मैं आपकी मदद कर सकता हूँ।"]);
  assert.match(VOICE_STYLE, /Devanagari/);
  assert.equal(cleanTranscript(" [Music] "), "");
  assert.equal(cleanTranscript("(applause) Hello there ♪"), "Hello there");
});

test("sessions without web search don't start GitHub's MCP server; a session started early serves only a turn with the same configuration", () => {
  const plain = safeSessionConfig("m", "dir-a", "id-a");
  assert.deepEqual(plain.disabledMcpServers, ["github-mcp-server"]);
  const web = safeSessionConfig("m", "dir-a", "id-a", [], undefined, undefined, true);
  assert.equal(web.disabledMcpServers, undefined);
  assert.deepEqual(web.githubMcpToolConfig, { additionalToolsets: ["web_search"] });
  const tool = { name: "run_python", handler: async () => "" } as unknown as Tool;
  const voice = (dir: string, id: string, extra: Partial<{ effort: "low" | "high"; web: boolean; style: string }> = {}) =>
    safeSessionConfig("m", dir, id, [tool], "TOOL TEXT", extra.effort ?? "low", extra.web ?? false, { style: extra.style ?? VOICE_STYLE });
  assert.match(String(voice("d", "i").systemMessage?.content), /voice mode/);
  assert.equal(sessionKey(voice("dir-1", "id-1")), sessionKey(voice("dir-2", "id-2")), "ids and folders don't matter");
  for (const other of [voice("d", "i", { effort: "high" }), voice("d", "i", { web: true }), voice("d", "i", { style: "other" }), safeSessionConfig("m", "d", "i", [], undefined, "low", false, { style: VOICE_STYLE })]) {
    assert.notEqual(sessionKey(other), sessionKey(voice("d", "i")));
  }
});

test("voice turns are saved like typed ones, marked as spoken; a camera frame is an ordinary attachment that reaches the model at once", async () => {
  const { store, access, uploads } = fixture();
  const chat = store.createChat("alice");
  const own = access.resolve("alice", "alice-session");
  const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#d22" } }).jpeg().toBuffer();
  const frame = uploads.storeVoiceFrame(own, chat.id, "Camera 2026-12-04 05-00-00.jpg", jpeg, jpeg, "Camera picture taken during a voice-mode turn.");
  assert.equal(store.attachments("alice", chat.id).find(file => file.id === frame)?.processingStatus, "ready");
  assert.throws(() => uploads.storeVoiceFrame(access.resolve("bob", "bob-session"), chat.id, "x.jpg", jpeg, jpeg, ""), /not found/i);
  const model: ModelInfo = { id: "vision", name: "Vision", capabilities: { supports: { vision: true, reasoningEffort: false },
    limits: { max_context_window_tokens: 128000, vision: { max_prompt_images: 2, max_prompt_image_size: 5 * 1024 * 1024, supported_media_types: ["image/jpeg"] } } } };
  let seen: { images?: number; style?: string } = {};
  const runner: ReplyRunner = async input => { seen = { images: input.images?.length, style: input.style }; input.onDelta("A red square."); };
  const turn = prepareImageTurn(store, "alice", chat.id, "What do you see?", [frame], model, async input => runner({ ...input, style: VOICE_STYLE }));
  const response = createChatStream(store, "alice", chat.id, "What do you see?", model.id, [frame], turn.prompt, turn.runner, new AbortController().signal, undefined, undefined, { voice: true });
  const events = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events[0].user.voice, true);
  assert.equal(seen.images, 1, "the frame went to the model as an image");
  assert.equal(seen.style, VOICE_STYLE);
  const messages = store.messages("alice", chat.id);
  assert.deepEqual(messages.map(message => [message.role, message.voice ?? false]), [["user", true], ["assistant", true]]);
  assert.equal(store.attachments("alice", chat.id).find(file => file.id === frame)?.messageId, messages[0].id);
  // Typed turns aren't marked.
  const typed = createChatStream(store, "alice", chat.id, "Thanks", model.id, [], "Thanks", async input => input.onDelta("You're welcome."), new AbortController().signal);
  await typed.text();
  assert.equal(store.messages("alice", chat.id).at(-1)?.voice, undefined);
});

test("voice sessions: audio arrives in any order, a transcript started at a pause is reused, and sessions belong to one sign-in", async () => {
  const calls: number[] = [];
  setVoiceEngine({
    transcribe: async pcm => { calls.push(pcm.length); return { text: `heard ${pcm.length} bytes`, language: "en", audioMs: pcm.length / 32, elapsedMs: 5 }; },
    speak: async () => ({ pcm: "", sampleRate: 24000, audioMs: 0, elapsedMs: 0 }),
  });
  try {
    const session = openVoiceSession("alice", "alice-session");
    assert.throws(() => voiceSession(session.id, "bob", "bob-session"), /ended/);
    assert.throws(() => voiceSession(session.id, "alice", "other-session"), /ended/);
    assert.equal(voiceSession(session.id, "alice", "alice-session"), session);
    const turn = crypto.randomUUID();
    session.addAudio(turn, 1, Buffer.alloc(320));
    session.addAudio(turn, 0, Buffer.alloc(640));
    assert.throws(() => session.addAudio(turn, 2, Buffer.alloc(65 * 1024)), /64 KB/);
    assert.throws(() => session.addAudio(turn, 2, Buffer.alloc(3)), /16-bit/);
    session.pause(turn, 1);
    const early = await session.transcript(turn, 1, new AbortController().signal);
    assert.equal(early.reused, true);
    assert.equal(early.transcript.text, "heard 960 bytes");
    // More speech after the pause: a fresh transcription of everything, waiting for a late chunk.
    setTimeout(() => session.addAudio(turn, 2, Buffer.alloc(320)), 150);
    const fresh = await session.transcript(turn, 2, new AbortController().signal);
    assert.equal(fresh.reused, false);
    assert.equal(fresh.transcript.text, "heard 1280 bytes");
    assert.deepEqual(calls, [960, 1280]);
    await assert.rejects(session.transcript(crypto.randomUUID(), 0, AbortSignal.timeout(50)), /abort|timed? ?out|didn't arrive/i);
    // At most three voice views per account: opening a fourth closes the oldest.
    const more = [openVoiceSession("alice", "alice-session"), openVoiceSession("alice", "alice-session"), openVoiceSession("alice", "alice-session")];
    assert.throws(() => voiceSession(session.id, "alice", "alice-session"), /ended/);
    for (const item of more) closeVoiceSession(item.id);
  } finally { setVoiceEngine(null); }
});

test("a voice turn streams the transcript, the reply and its speech in order; silence makes no message; stopping cancels the reply", async () => {
  const spoken: string[] = [];
  setVoiceEngine({
    transcribe: async () => ({ text: "unused", language: "en", audioMs: 0, elapsedMs: 0 }),
    speak: async text => { spoken.push(text); await new Promise(resolve => setTimeout(resolve, 5)); return { pcm: Buffer.from(text).toString("base64"), sampleRate: 24000, audioMs: 100, elapsedMs: 5 }; },
  });
  const { store } = fixture();
  const chat = store.createChat("alice");
  const run = (said: string, writer: ReplyRunner, signal = new AbortController().signal) => voiceTurn({
    signal, voice: "female-1", speed: 1,
    transcript: async () => ({ transcript: { text: said, language: "hi", audioMs: 2000, elapsedMs: 300 }, reused: true, waitMs: 0 }),
    frame: async () => [],
    reply: async content => ({ response: createChatStream(store, "alice", chat.id, content, "m", [], content, writer, signal, undefined, undefined, { voice: true }), prewarmed: () => true, release: () => undefined }),
    audit: () => undefined,
  });
  const read = async (response: Response) => (await response.text()).trim().split("\n").map(line => JSON.parse(line) as VoiceStreamEvent);
  try {
    const events = await read(run("आज मौसम कैसा है?", async input => {
      for (const part of ["आज धूप है, ", "और तापमान ", "पच्चीस डिग्री है। ", "बाहर जाने के लिए ", "अच्छा दिन है।"]) { input.onDelta(part); await new Promise(resolve => setTimeout(resolve, 2)); }
    }));
    const types = events.map(event => event.type);
    assert.equal(types[0], "transcript");
    assert.deepEqual(events[0], { type: "transcript", text: "आज मौसम कैसा है?", language: "hi" });
    assert.ok(types.indexOf("start") > 0 && types.indexOf("done") > types.indexOf("start"));
    assert.deepEqual(types.slice(-2), ["timing", "speech-done"]);
    const speech = events.filter(event => event.type === "speech") as Extract<VoiceStreamEvent, { type: "speech" }>[];
    assert.deepEqual(speech.map(event => event.index), [0, 1, 2]);
    assert.deepEqual(speech.map(event => event.text), ["आज धूप है,", "और तापमान पच्चीस डिग्री है।", "बाहर जाने के लिए अच्छा दिन है।"]);
    const timing = (events.at(-2) as Extract<VoiceStreamEvent, { type: "timing" }>).timing;
    assert.equal(timing.reusedTranscript, true);
    assert.equal(timing.prewarmed, true);
    assert.ok(timing.firstToken! >= 0 && timing.firstSpeech! >= timing.firstToken!);
    assert.deepEqual(store.messages("alice", chat.id).map(message => message.voice), [true, true]);

    // Nothing said: no message.
    const before = store.messages("alice", chat.id).length;
    const empty = await read(run("[Music]", async () => assert.fail("no reply for silence")));
    assert.deepEqual(empty.map(event => event.type), ["empty", "timing", "speech-done"]);
    assert.equal(store.messages("alice", chat.id).length, before);

    // Interrupting: the reply stops, keeps its partial text, and nothing more is spoken.
    const stop = new AbortController();
    spoken.length = 0;
    const response = run("Tell me a long story", async input => {
      input.onDelta("Once upon a time, there was a very small robot. ");
      await new Promise(resolve => setTimeout(resolve, 30));
      stop.abort();
      await new Promise((_, reject) => {
        if (input.signal.aborted) reject(new DOMException("Reply cancelled", "AbortError"));
        input.signal.addEventListener("abort", () => reject(new DOMException("Reply cancelled", "AbortError")), { once: true });
      });
    }, stop.signal);
    await response.text().catch(() => "");
    await new Promise(resolve => setTimeout(resolve, 50));
    const last = store.messages("alice", chat.id).at(-1)!;
    assert.equal(last.status, "cancelled");
    assert.match(last.content, /small robot/);
    assert.ok(spoken.length <= 2, spoken.join(" | "));
  } finally { setVoiceEngine(null); }
});

test("a reply started at a pause is shown, spoken and saved only once its turn adopts it; a discarded one leaves nothing and its held actions never run", async () => {
  const { store } = fixture();
  const chat = store.createChat("alice");
  const cancelled = (signal: AbortSignal) => new Promise<never>((_, reject) => {
    if (signal.aborted) reject(new DOMException("Reply cancelled", "AbortError"));
    signal.addEventListener("abort", () => reject(new DOMException("Reply cancelled", "AbortError")), { once: true });
  });
  const tick = () => new Promise(resolve => setTimeout(resolve, 5));
  const actions: string[] = [];
  let release!: () => void;
  const more = new Promise<void>(resolve => { release = resolve; });
  // Adopted: what it wrote before the turn ended arrives first, in order, then the rest; a held action (a tool) runs only after adoption.
  const used = new Speculation({ model: "m", prompt: "p" }, async input => {
    input.onProgress?.("Generating reply");
    input.onDelta("Paris is ");
    input.defer?.(() => actions.push(`saved image for ${input.assistantMessageId}`));
    await accepted(input);
    actions.push("tool ran");
    await more;
    input.onDelta("the capital.");
  });
  await tick();
  assert.equal(actions.length, 0, "nothing with side effects runs before the turn adopts it");
  assert.equal(store.messages("alice", chat.id).length, 0, "nothing is saved before adoption");
  assert.equal(used.usable, true);
  const response = createChatStream(store, "alice", chat.id, "What is the capital of France?", "m", [], "", input => used.adopt(input), new AbortController().signal, undefined, undefined, { voice: true });
  setTimeout(release, 10);
  const events = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.filter(event => event.type === "delta").map(event => event.text), ["Paris is ", "the capital."]);
  const [question, answer] = store.messages("alice", chat.id);
  assert.equal(answer.content, "Paris is the capital.");
  assert.equal(answer.voice, true);
  assert.deepEqual(actions, [`saved image for ${answer.id}`, "tool ran"]);
  assert.equal(question.content, "What is the capital of France?");
  assert.equal(used.usable, false, "a speculation is adopted once");

  // Discarded (the user kept talking): its request is cancelled, nothing is saved and its held actions never run.
  actions.length = 0;
  let stopped = false;
  const dropped = new Speculation({ model: "m", prompt: "p" }, async input => {
    input.onDelta("Something ");
    input.defer?.(() => actions.push("should never run"));
    try { await cancelled(input.signal); } finally { stopped = true; }
  });
  await tick();
  dropped.discard();
  await dropped.done.catch(() => undefined);
  assert.equal(stopped, true);
  assert.equal(dropped.usable, false);
  assert.equal(actions.length, 0);
  assert.equal(store.messages("alice", chat.id).length, 2);
  // Stopping the adopted reply stops the speculative request too.
  const stop = new AbortController();
  let aborted = false;
  const long = new Speculation({ model: "m", prompt: "p" }, async input => { input.onDelta("Once upon a time "); try { await cancelled(input.signal); } finally { aborted = true; } });
  const stream = createChatStream(store, "alice", chat.id, "Tell me a story", "m", [], "", input => long.adopt(input), stop.signal, undefined, undefined, { voice: true });
  setTimeout(() => stop.abort(), 10);
  await stream.text().catch(() => "");
  assert.equal(aborted, true);
  assert.equal(store.messages("alice", chat.id).at(-1)?.status, "cancelled");
});

test("voice sessions start at most one speculative reply per pause; more audio, a stop or a different finish cancels it", async () => {
  setVoiceEngine({
    transcribe: async pcm => ({ text: `heard ${pcm.length}`, language: "en", audioMs: pcm.length / 32, elapsedMs: 1 }),
    speak: async () => ({ pcm: "", sampleRate: 24000, audioMs: 0, elapsedMs: 0 }),
  });
  const session = openVoiceSession("alice", "alice-session");
  try {
    const made: { content: string; speculation: Speculation; stopped: boolean }[] = [];
    const start = async (content: string) => {
      const item = { content, stopped: false } as (typeof made)[number];
      item.speculation = new Speculation({ model: "m", prompt: content }, async input => {
        await new Promise((_, reject) => input.signal.addEventListener("abort", () => { item.stopped = true; reject(new Error("cancelled")); }, { once: true }));
      });
      made.push(item);
      return item.speculation;
    };
    const turn = crypto.randomUUID();
    session.addAudio(turn, 0, Buffer.alloc(640));
    session.pause(turn, 0);
    session.speculate(turn, 0, "key", start);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(made.map(item => item.content), ["heard 640"]);
    // The user kept talking: the first speculation is cancelled; the next pause starts another.
    session.addAudio(turn, 1, Buffer.alloc(320));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(made[0].stopped, true);
    session.pause(turn, 1);
    session.speculate(turn, 1, "key", start);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(made.length, 2);
    // A finish with other settings (or other words, or more audio) gets nothing, and the speculation is cancelled.
    assert.equal(await session.takeSpeculation(turn, 1, "other-key", "heard 960"), undefined);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(made[1].stopped, true);
    assert.equal(session.speculations(turn), 2, "both speculative requests are counted");
    // The same audio, settings and words: the turn gets it.
    const second = crypto.randomUUID();
    session.addAudio(second, 0, Buffer.alloc(640));
    session.pause(second, 0);
    session.speculate(second, 0, "key", start);
    const transcript = await session.transcript(second, 0, new AbortController().signal);
    assert.equal(transcript.reused, true);
    assert.equal(await session.takeSpeculation(second, 0, "key", "heard 640"), made[2].speculation);
    assert.equal(session.speculations(second), 1);
    made[2].speculation.discard();
    // A stop (an interruption) cancels it too.
    const third = crypto.randomUUID();
    session.addAudio(third, 0, Buffer.alloc(640));
    session.pause(third, 0);
    session.speculate(third, 0, "key", start);
    await new Promise(resolve => setTimeout(resolve, 10));
    session.stopTurn(third);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(made[3].stopped, true);
    assert.equal(await session.takeSpeculation(third, 0, "key", "heard 640"), undefined);
  } finally { closeVoiceSession(session.id); setVoiceEngine(null); }
});

test("typing starts one session per sign-in: a send with the same chat, model, thinking and web takes it; anything else closes it", async () => {
  const { prewarm, takePrewarmed, discardSessionPrewarms } = await import("../lib/prewarm");
  const closed: string[] = [];
  const made = (name: string) => async () => ({ plan: { web: false, tools: [], bind: () => undefined }, session: { close: async () => { closed.push(name); }, claimed: () => false } as never });
  assert.equal(prewarm("s1:alice", "chat-a|m", made("first")), true);
  assert.equal(prewarm("s1:alice", "chat-a|m", made("again")), false, "typing on doesn't start another");
  assert.equal(prewarm("s1:alice", "chat-b|m", made("second")), true, "another chat replaces it");
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(closed, ["first"]);
  assert.equal(await takePrewarmed("s1:alice", "chat-b|other-model"), undefined, "a different model doesn't use it");
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(closed, ["first", "second"]);
  prewarm("s1:alice", "chat-c|m", made("third"));
  const taken = await takePrewarmed("s1:alice", "chat-c|m");
  assert.ok(taken, "the matching send takes it");
  assert.equal(await takePrewarmed("s1:alice", "chat-c|m"), undefined, "only once");
  prewarm("s1:bob", "chat-d|m", made("bob"));
  prewarm("s2:alice", "chat-e|m", made("other sign-in"));
  discardSessionPrewarms("s1");
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(closed.slice(2), ["bob"], "sign-out closes only that sign-in's sessions");
  discardSessionPrewarms("s2");
});

test("read aloud speaks a saved reply piece by piece with the chosen voice and speed, skipping code, and stops when cancelled", async () => {
  const { readAloud } = await import("../lib/voice/read-aloud");
  const asked: { text: string; voice: string; speed: number }[] = [];
  setVoiceEngine({
    transcribe: async () => ({ text: "", language: "en", audioMs: 0, elapsedMs: 0 }),
    speak: async (text, voice, speed, signal) => {
      asked.push({ text, voice, speed });
      await new Promise(resolve => setTimeout(resolve, 5));
      signal?.throwIfAborted();
      return { pcm: Buffer.from(text).toString("base64"), sampleRate: 24000, audioMs: 100, elapsedMs: 5 };
    },
  });
  try {
    const reply = "Here is the plan, in short. **First** install it.\n```sh\nnpm install\n```\nThen run it with node.";
    const events = (await readAloud(reply, "male-1", 1.2, new AbortController().signal).text()).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(events.map(event => event.type), ["speech", "speech", "speech", "done"]);
    assert.deepEqual(events.slice(0, 3).map(event => event.text), ["Here is the plan, in short.", "First install it.", "Then run it with node."]);
    assert.ok(asked.every(item => item.voice === "male-1" && item.speed === 1.2));
    assert.deepEqual((await readAloud("```js\nx()\n```", "male-1", 1, new AbortController().signal).text()).trim(), JSON.stringify({ type: "empty" }));
    // Stop: no further pieces are made.
    asked.length = 0;
    const stop = new AbortController();
    const response = readAloud("One two three. Four five six. Seven eight nine. Ten eleven twelve.", "female-1", 1, stop.signal);
    const reader = response.body!.getReader();
    await reader.read();
    stop.abort();
    await reader.cancel().catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(asked.length <= 2, asked.map(item => item.text).join(" | "));
  } finally { setVoiceEngine(null); }
});

test("opening voice mode reports where it got to: names and numbers only, never while acting", async () => {
  const { db, access } = fixture();
  const ctx = access.resolve("alice", "alice-session");
  const turns = { prepare: async () => undefined, speculate: () => undefined };
  const post = (body: unknown, context = ctx) => handleVoiceApi(new Request("http://127.0.0.1/api/voice/diagnostic", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), ["voice", "diagnostic"], context, access, turns);
  const failed = { outcome: "failed", step: "sound", error: "Problem", ms: 20512, sampleRate: 44100, audioState: "interrupted", capture: "audioworklet",
    fallback: null, frames: 0, standalone: true, device: "iphone" };
  assert.equal((await post(failed)).status, 200);
  assert.equal((await post({ ...failed, outcome: "connected", step: "sound", error: null, frames: 40, audioState: "running", standalone: false, device: "computer" })).status, 200);
  const rows = () => db.prepare("SELECT outcome,reason,subjectId FROM app_audit WHERE action='voice.connect' ORDER BY rowid").all();
  assert.deepEqual(rows(), [
    { outcome: "error", subjectId: "alice", reason: "failed step=sound error=Problem ms=20512 rate=44100 audio=interrupted capture=audioworklet fallback=- frames=0 standalone=1 device=iphone session=0 type=- sstate=-" },
    { outcome: "allowed", subjectId: "alice", reason: "connected step=sound error=- ms=20512 rate=44100 audio=running capture=audioworklet fallback=- frames=40 standalone=0 device=computer session=0 type=- sstate=-" },
  ]);
  // No free text or extra fields (nothing said, no transcript), and no unknown steps.
  await assert.rejects(post({ ...failed, error: "Mic said hello" }), /invalid|expected|match/i);
  await assert.rejects(post({ ...failed, transcript: "hello" }), /invalid|unrecognized|expected/i);
  await assert.rejects(post({ ...failed, step: "speaking" }), /invalid|expected/i);
  // Never while acting as another user.
  await assert.rejects(post(failed, { ...ctx, delegationId: "acting-1" }));
  assert.equal(rows().length, 2);
});

test("voice chat leaves evidence before a session exists (a blocked tap, a failed open, how Dictate ended), and a page coming back can check its session", async () => {
  const { db, access } = fixture();
  const ctx = access.resolve("alice", "alice-session");
  const bob = access.resolve("bob", "bob-session");
  const turns = { prepare: async () => undefined, speculate: () => undefined };
  const call = (method: string, segments: string[], body?: unknown, context = ctx) => handleVoiceApi(new Request(`http://127.0.0.1/api/${segments.join("/")}`, {
    method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), segments, context, access, turns);
  const base = { error: null, ms: 0, sampleRate: null, audioState: null, capture: null, fallback: null, frames: 0, standalone: true, device: "iphone" };
  assert.equal((await call("POST", ["voice", "diagnostic"], { ...base, outcome: "blocked", step: "loading" })).status, 200);
  assert.equal((await call("POST", ["voice", "diagnostic"], { ...base, outcome: "failed", step: "open", error: "InvalidStateError", audioState: "closed" })).status, 200);
  assert.equal((await call("POST", ["voice", "diagnostic"], { ...base, outcome: "failed", step: "session", error: "http_503", ms: 20004, standalone: false, device: "phone" })).status, 200);
  assert.deepEqual(db.prepare("SELECT outcome,reason FROM app_audit WHERE action='voice.connect' ORDER BY rowid").all(), [
    { outcome: "denied", reason: "blocked step=loading error=- ms=0 rate=- audio=- capture=- fallback=- frames=0 standalone=1 device=iphone session=0 type=- sstate=-" },
    { outcome: "error", reason: "failed step=open error=InvalidStateError ms=0 rate=- audio=closed capture=- fallback=- frames=0 standalone=1 device=iphone session=0 type=- sstate=-" },
    { outcome: "error", reason: "failed step=session error=http_503 ms=20004 rate=- audio=- capture=- fallback=- frames=0 standalone=0 device=phone session=0 type=- sstate=-" },
  ]);

  const dictation = { outcome: "ended", error: null, ms: 5200, heard: false, standalone: false, device: "iphone" };
  assert.equal((await call("POST", ["voice", "dictation"], dictation)).status, 200);
  assert.equal((await call("POST", ["voice", "dictation"], { ...dictation, heard: true, ms: 9000 })).status, 200);
  assert.equal((await call("POST", ["voice", "dictation"], { ...dictation, outcome: "failed", error: "not-allowed", ms: 40 })).status, 200);
  assert.equal((await call("POST", ["voice", "dictation"], { ...dictation, engine: "local", heard: true, ms: 3100 })).status, 200);
  assert.deepEqual(db.prepare("SELECT outcome,reason FROM app_audit WHERE action='voice.dictation' ORDER BY rowid").all(), [
    { outcome: "error", reason: "ended error=- ms=5200 heard=0 standalone=0 device=iphone engine=browser" },
    { outcome: "allowed", reason: "ended error=- ms=9000 heard=1 standalone=0 device=iphone engine=browser" },
    { outcome: "error", reason: "failed error=not-allowed ms=40 heard=0 standalone=0 device=iphone engine=browser" },
    { outcome: "allowed", reason: "ended error=- ms=3100 heard=1 standalone=0 device=iphone engine=local" },
  ]);
  await assert.rejects(call("POST", ["voice", "dictation"], { ...dictation, engine: "cloud" }), /invalid|expected/i);
  // Never what was said, and nothing beyond these fields.
  await assert.rejects(call("POST", ["voice", "dictation"], { ...dictation, error: "said hello there" }), /invalid|expected|match/i);
  await assert.rejects(call("POST", ["voice", "dictation"], { ...dictation, transcript: "hello" }), /invalid|unrecognized|expected/i);
  await assert.rejects(call("POST", ["voice", "dictation"], dictation, { ...ctx, delegationId: "acting-1" }));

  // Coming back: the session is still open for its own sign-in, not for anyone else's, and 404 once it has ended.
  const session = openVoiceSession("alice", "alice-session");
  assert.deepEqual(await (await call("GET", ["voice", "sessions", session.id])).json(), { ok: true });
  await assert.rejects(call("GET", ["voice", "sessions", session.id], undefined, bob), (error: { status?: number }) => error.status === 404);
  closeVoiceSession(session.id);
  await assert.rejects(call("GET", ["voice", "sessions", session.id]), (error: { status?: number }) => error.status === 404);
});

test("Dictate on this PC: the session's audio is written out for its own sign-in only, cleaned, and dropped afterwards", async () => {
  const { access } = fixture();
  const alice = access.resolve("alice", "alice-session");
  const bob = access.resolve("bob", "bob-session");
  const turns = { prepare: async () => undefined, speculate: () => undefined };
  const heard: number[] = [];
  setVoiceEngine({
    transcribe: async pcm => { heard.push(pcm.length); return { text: " [Music] Many people   don't think about dinosaurs ", language: "en", audioMs: pcm.length / 32, elapsedMs: 5 }; },
    speak: async () => ({ pcm: "", sampleRate: 24000, audioMs: 0, elapsedMs: 0 }),
  });
  const call = (method: string, segments: string[], body?: unknown, context = alice) => handleVoiceApi(new Request(`http://127.0.0.1/api/${segments.join("/")}`, {
    method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), segments, context, access, turns);
  const session = openVoiceSession("alice", "alice-session");
  try {
    const turn = crypto.randomUUID();
    session.addAudio(turn, 0, Buffer.alloc(6400));
    session.addAudio(turn, 1, Buffer.alloc(3200));
    // Someone else's session is "not found", even with its ID.
    await assert.rejects(call("POST", ["voice", "sessions", session.id, "dictate"], { turn, seq: 1 }, bob), (error: { status?: number }) => error.status === 404);
    await assert.rejects(call("POST", ["voice", "sessions", session.id, "dictate"], { turn, seq: 1, model: "x" }), /invalid|unrecognized|expected/i);
    const response = await call("POST", ["voice", "sessions", session.id, "dictate"], { turn, seq: 1 });
    assert.deepEqual(await response.json(), { text: "Many people don't think about dinosaurs", language: "en", audioMs: 300 });
    assert.deepEqual(heard, [9600]);
    // The audio is gone once written out: asking again finds no audio.
    await assert.rejects(session.transcript(turn, 1, AbortSignal.timeout(50)), /abort|timed? ?out|didn't arrive/i);
    // When writing out fails, the audio stays for the retry, which then succeeds.
    let failOnce = true;
    setVoiceEngine({
      transcribe: async pcm => {
        if (failOnce) { failOnce = false; throw Object.assign(new Error("The local speech engine stopped."), { status: 503 }); }
        return { text: `again ${pcm.length}`, language: "en", audioMs: 0, elapsedMs: 1 };
      },
      speak: async () => ({ pcm: "", sampleRate: 24000, audioMs: 0, elapsedMs: 0 }),
    });
    const retried = crypto.randomUUID();
    session.addAudio(retried, 0, Buffer.alloc(3200));
    await assert.rejects(call("POST", ["voice", "sessions", session.id, "dictate"], { turn: retried, seq: 0 }), /engine stopped/);
    assert.equal((await (await call("POST", ["voice", "sessions", session.id, "dictate"], { turn: retried, seq: 0 })).json()).text, "again 3200");
    // Opening a session for dictation: only the known purposes.
    await assert.rejects(call("POST", ["voice", "sessions"], { purpose: "recording" }), /invalid|expected/i);
    await assert.rejects(call("POST", ["voice", "sessions"], { purpose: "dictation", extra: 1 }), /invalid|unrecognized|expected/i);
  } finally { closeVoiceSession(session.id); setVoiceEngine(null); }
});

test("coming back from the background is recorded: speech played against speech due, the context's states and the audio session; never content", async () => {
  const { db, access } = fixture();
  const ctx = access.resolve("alice", "alice-session");
  const turns = { prepare: async () => undefined, speculate: () => undefined };
  const post = (body: unknown, context = ctx) => handleVoiceApi(new Request("http://127.0.0.1/api/voice/background", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), ["voice", "background"], context, access, turns);
  const spoke = { kind: "voice", hiddenMs: 12_400, played: 9.6, expected: 9.8, advanced: 12.3, kept: true, states: "running", audioState: "running", dropped: false,
    lockPause: false, keepAlive: true, audioSession: true, sessionType: "play-and-record", sessionHide: "active", sessionReturn: "active", standalone: false, device: "iphone" };
  assert.equal((await post(spoke)).status, 200);
  assert.equal((await post({ ...spoke, played: 1.2, advanced: 1.2, states: "running,interrupted", audioState: "interrupted" })).status, 200);
  assert.equal((await post({ ...spoke, kind: "read", kept: true, keepAlive: false, sessionType: "playback", lockPause: true, played: 3, expected: 3 })).status, 200);
  assert.deepEqual(db.prepare("SELECT outcome,reason FROM app_audit WHERE action='voice.background' ORDER BY rowid").all(), [
    { outcome: "allowed", reason: "voice hidden=12.4s played=9.6s expected=9.8s advanced=12.3s kept=1 states=running audio=running dropped=0 lockpause=0 keepalive=1 session=1 type=play-and-record sstate=active>active standalone=0 device=iphone" },
    { outcome: "error", reason: "voice hidden=12.4s played=1.2s expected=9.8s advanced=1.2s kept=1 states=running,interrupted audio=interrupted dropped=0 lockpause=0 keepalive=1 session=1 type=play-and-record sstate=active>active standalone=0 device=iphone" },
    { outcome: "allowed", reason: "read hidden=12.4s played=3.0s expected=3.0s advanced=12.3s kept=1 states=running audio=running dropped=0 lockpause=1 keepalive=0 session=1 type=playback sstate=active>active standalone=0 device=iphone" },
  ]);
  await assert.rejects(post({ ...spoke, states: "running; said hello" }), /invalid|expected|match/i);
  await assert.rejects(post({ ...spoke, transcript: "hello" }), /invalid|unrecognized|expected/i);
  await assert.rejects(post(spoke, { ...ctx, delegationId: "acting-1" }));
});
