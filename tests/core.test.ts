import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { Store } from "../lib/store";
import { buildPrompt } from "../lib/context";
import { createChatStream, followReply, stopReply } from "../lib/stream";
import { modelPromptTokens, replyReasoningEffort, safeSessionConfig } from "../lib/copilot";
import type { ModelInfo } from "@github/copilot-sdk";
import { assertLocalRequest, clientKind, readBytes, routePattern } from "../lib/http";
import { runtimeEnvironment } from "../lib/runtime-env.mjs";
import { dictationConstructor, voiceError } from "../lib/voice";
import { LIMITS } from "../lib/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkLineBreaks } from "../lib/markdown-breaks";
import { modelLabel } from "../lib/model-label";

function fixture(file = ":memory:") {
  const db = new Database(file);
  db.exec("CREATE TABLE IF NOT EXISTS user(id TEXT PRIMARY KEY); INSERT OR IGNORE INTO user VALUES ('alice'), ('bob')");
  const store = new Store(db);
  const chat = store.createChat("alice");
  return { db, store, chat };
}
test("ownership is checked across chats, messages, mutations, downloads and context", () => {
  const { db, store, chat } = fixture();
  try {
    const file = store.addFile("alice", chat.id, "note.txt", Buffer.from("secret"), "secret", "text");
    assert.equal(store.listChats("bob").length, 0);
    for (const read of [
      () => store.chat("bob", chat.id), () => store.messages("bob", chat.id),
      () => store.renameChat("bob", chat.id, "stolen"), () => store.deleteChat("bob", chat.id),
      () => store.file("bob", chat.id, file.id), () => store.deleteFile("bob", chat.id, file.id),
      () => store.contextFiles("bob", chat.id, [file.id]),
      () => store.addFile("bob", chat.id, "bad.txt", Buffer.from("x"), "x", ""),
      () => store.beginTurn("bob", chat.id, "steal", "model", []),
    ]) assert.throws(read, /not found/);
    const bobChat = store.createChat("bob");
    assert.throws(() => store.contextFiles("bob", bobChat.id, [file.id]), /not found/);
  } finally { db.close(); }
});
test("reopen and model switch retain exact owned context and sent files", () => {
  const directory = mkdtempSync(path.resolve(".local", "persistence-test-"));
  const filePath = path.join(directory, "test.db");
  const { db, store, chat } = fixture(filePath);
  const file = store.addFile("alice", chat.id, "numbers.txt", Buffer.from("Revenue=42"), "Revenue=42", "");
  const turn = store.beginTurn("alice", chat.id, "Remember my project: Birch.", "first-model", [file.id]);
  store.saveReply("alice", chat.id, turn.assistant.id, "I will remember Birch.", "complete");
  assert.throws(() => store.deleteFile("alice", chat.id, file.id), /already sent/);
  db.close();
  const reopened = new Database(filePath);
  try {
    const restored = new Store(reopened);
    const prompt = buildPrompt(restored.messages("alice", chat.id), restored.contextFiles("alice", chat.id, []), "What project?");
    assert.match(prompt, /Birch/); assert.match(prompt, /Revenue=42/);
    const second = restored.beginTurn("alice", chat.id, "What project?", "second-model", []);
    restored.saveReply("alice", chat.id, second.assistant.id, "Bir", "streaming");
    restored.recoverInterrupted();
    assert.equal(restored.messages("alice", chat.id).at(-1)?.status, "error");
    assert.equal(restored.messages("alice", chat.id).at(-1)?.content, "Bir");
    assert.equal(restored.chat("alice", chat.id).model, "second-model");
    restored.deleteChat("alice", chat.id);
    assert.equal((reopened.prepare("SELECT count(*) n FROM app_file").get() as { n: number }).n, 0);
  } finally { reopened.close(); rmSync(directory, { recursive: true, force: true }); }
});
test("model context stays bounded while stored file contents are not capped or discarded", () => {
  assert.throws(() => buildPrompt([], [{ id: "x", name: "huge", text: "x".repeat(400_000) }], "question"), /doesn't fit the model's context window/);
  assert.throws(() => buildPrompt([], [], "hi", 100), /doesn't fit the model's context window/);
  const { db, store, chat } = fixture();
  try {
    store.addFile("alice", chat.id, "one.txt", Buffer.from("1"), "x".repeat(30_000), "");
    store.addFile("alice", chat.id, "two.txt", Buffer.from("2"), "x".repeat(30_000), "");
    const third = store.addFile("alice", chat.id, "three.txt", Buffer.from("3"), "x".repeat(90_000), "");
    assert.equal(store.file("alice", chat.id, third.id).text.length, 90_000);
    assert.match(store.contextFiles("alice", chat.id, [third.id])[0].text, /Selected excerpts/);
    assert.ok(store.contextFiles("alice", chat.id, [third.id])[0].text.length <= LIMITS.chatFileCharacters);
    const turn = store.beginTurn("alice", chat.id, "hello", "m", []);
    assert.throws(() => store.beginTurn("alice", chat.id, "race", "m", []), /in progress/);
    assert.throws(() => store.deleteChat("alice", chat.id), /in progress/);
    store.saveReply("alice", chat.id, turn.assistant.id, "", "cancelled");
  } finally { db.close(); }
});
test("stream saves ordered turns, handles full-message replacement and error", async () => {
  const { db, store, chat } = fixture();
  try {
    const response = createChatStream(store, "alice", chat.id, "Hello", "m", [], "prompt", async input => {
      input.onDelta("Hel"); input.onDelta("lo"); input.onReplace("Hello.");
    }, new AbortController().signal);
    const events = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events[0].type, "start"); assert.equal(events.at(-1).type, "done");
    assert.equal(events.at(-1).message.content, "Hello.");
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "complete");
    await createChatStream(store, "alice", chat.id, "Again", "m", [], "", async input => {
      input.onDelta("partial"); throw new Error("quota reached");
    }, new AbortController().signal).text();
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "error");
    assert.equal(store.messages("alice", chat.id).at(-1)?.content, "partial");
  } finally { db.close(); }
});
test("cancellation is owned, persists partial output, and releases generation lock", async () => {
  const { db, store, chat } = fixture();
  try {
    const response = createChatStream(store, "alice", chat.id, "Hello", "m", [], "", async input => {
      input.onDelta("partial");
      await new Promise<void>((_, reject) => {
        input.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }, new AbortController().signal);
    assert.throws(() => stopReply(store, "bob", chat.id), /not found/);
    assert.throws(() => createChatStream(store, "alice", chat.id, "duplicate", "m", [], "", async () => {}, new AbortController().signal), /already running/);
    stopReply(store, "alice", chat.id);
    await response.text();
    const last = store.messages("alice", chat.id).at(-1)!;
    assert.equal(last.status, "cancelled"); assert.equal(last.content, "partial");
    const next = createChatStream(store, "alice", chat.id, "Next", "m", [], "", async input => input.onDelta("ok"), new AbortController().signal);
    await next.text();
    assert.equal(store.messages("alice", chat.id).at(-1)?.content, "ok");
  } finally { db.close(); }
});
test("replies have no app length limit; empty replies are an explicit saved state", async () => {
  const { db, store, chat } = fixture();
  try {
    await createChatStream(store, "alice", chat.id, "Big", "m", [], "", async input => { for (let part = 0; part < 4; part++) input.onDelta("a".repeat(40_000)); }, undefined).text();
    const last = store.messages("alice", chat.id).at(-1)!;
    assert.equal(last.content.length, 160_000); assert.equal(last.status, "complete"); assert.equal(last.error, null);
    await createChatStream(store, "alice", chat.id, "Empty", "m", [], "", async () => {}, undefined).text();
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "error");
  } finally { db.close(); }
});
test("a reply goes on when its browser goes away; a page that comes back rejoins it, and only Stop or the owner ends it", async () => {
  const { db, store, chat } = fixture();
  try {
    let release!: () => void;
    const more = new Promise<void>(resolve => { release = resolve; });
    let aborted = false;
    const response = createChatStream(store, "alice", chat.id, "Long answer", "m", [], "", async input => {
      input.signal.addEventListener("abort", () => { aborted = true; }, { once: true });
      input.onDelta("First part. ");
      await more;
      input.onDelta("Second part.");
    }, undefined);
    // The phone puts the page in the background: the connection is closed.
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(aborted, false, "closing the connection doesn't stop the reply");
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "streaming");
    // Another account can't follow it; the page that comes back gets the text so far, then the rest, once.
    assert.throws(() => followReply(store, "bob", chat.id), /not found/);
    const rejoined = followReply(store, "alice", chat.id)!;
    release();
    const events = (await rejoined.text()).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events[0].type, "resume");
    assert.equal(events[0].assistant.content, "First part. ");
    assert.deepEqual(events.filter(event => event.type === "delta").map(event => event.text), ["Second part."]);
    assert.equal(events.at(-1).type, "done");
    assert.equal(store.messages("alice", chat.id).at(-1)?.content, "First part. Second part.");
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "complete");
    assert.equal(followReply(store, "alice", chat.id), null, "nothing to follow once it ended");
    // Stop still works for a reply nobody is watching, and a stop signal (voice mode's interruption) ends it too.
    const unwatched = createChatStream(store, "alice", chat.id, "Again", "m", [], "", async input => {
      input.onDelta("partial");
      await new Promise((_, reject) => input.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    }, undefined);
    await unwatched.body!.cancel();
    stopReply(store, "alice", chat.id);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "cancelled");
    const interruption = new AbortController();
    const spoken = createChatStream(store, "alice", chat.id, "Spoken", "m", [], "", async input => {
      input.onDelta("partial");
      await new Promise((_, reject) => input.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    }, interruption.signal);
    interruption.abort();
    await spoken.text();
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "cancelled");
  } finally { db.close(); }
});
test("model context metadata uses positive reported limits, never a zero placeholder or an invented capacity", () => {
  assert.equal(modelPromptTokens({ max_context_window_tokens: 0 }), undefined);
  assert.equal(modelPromptTokens({ max_context_window_tokens: 128000, max_prompt_tokens: 0 }), 128000);
  assert.equal(modelPromptTokens({ max_context_window_tokens: 128000, max_prompt_tokens: 100000 }), 100000);
  assert.equal(modelPromptTokens({ max_context_window_tokens: 128000, max_prompt_tokens: NaN }), 128000);
});
test("runtime config explicitly disables tools, discovery, skills and cross-session state", async () => {
  const config = safeSessionConfig("live-model-id", path.resolve(".local", "test"), "test");
  assert.deepEqual(config.availableTools, []);
  assert.deepEqual(config.excludedTools, ["builtin:*", "mcp:*", "custom:*"]);
  for (const value of [config.enableConfigDiscovery, config.enableSessionStore, config.enableSkills, config.enableFileHooks, config.enableHostGitOperations]) assert.equal(value, false);
  assert.equal(config.skipCustomInstructions, true);
  assert.deepEqual(config.memory, { enabled: false });
  const handler = config.onPermissionRequest!;
  const result = await handler({ kind: "read", intention: "test", path: "test" }, { sessionId: "test" });
  assert.equal(result.kind, "reject");
  assert.equal(runtimeEnvironment().COPILOT_GITHUB_TOKEN, undefined);
  assert.equal(runtimeEnvironment().GITHUB_TOKEN, undefined);
});
test("thinking is requested only from models that support it, at medium unless the model names its own default", () => {
  const model = (supports: boolean, extra: Partial<ModelInfo> = {}) => ({ id: "m", name: "M", capabilities: { supports: { vision: false, reasoningEffort: supports }, limits: { max_context_window_tokens: 100_000 } }, ...extra }) as ModelInfo;
  assert.equal(replyReasoningEffort(model(true, { supportedReasoningEfforts: ["none" as "low", "low", "medium", "high"] })), "medium");
  assert.equal(replyReasoningEffort(model(true, { supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" })), "high");
  assert.equal(replyReasoningEffort(model(false)), undefined);
  const thinking = safeSessionConfig("m", path.resolve(".local", "test"), "s", [], undefined, "medium");
  assert.deepEqual([thinking.reasoningEffort, thinking.reasoningSummary], ["medium", "detailed"]);
  assert.equal("reasoningEffort" in safeSessionConfig("m", path.resolve(".local", "test"), "s"), false);
});
test("loopback Host and same-origin mutation requirements reject cross-site attacks", async () => {
  const url = "http://127.0.0.1:3210/api/chats";
  assert.throws(() => assertLocalRequest(new Request(url, { method: "POST", headers: { host: "evil.example", origin: "http://evil.example" } })), /configured URL/);
  assert.throws(() => assertLocalRequest(new Request(url, { method: "POST", headers: { host: "127.0.0.1:3210" } })), /same-origin/);
  assert.throws(() => assertLocalRequest(new Request(url, { headers: { host: "127.0.0.1:3210", "sec-fetch-site": "cross-site" } })), /Cross-site/);
  assert.doesNotThrow(() => assertLocalRequest(new Request(url, { method: "POST", headers: { host: "127.0.0.1:3210", origin: "http://127.0.0.1:3210" } })));
  await assert.rejects(() => readBytes(new Request(url, { method: "POST", body: "12345" }), 4), /limit/);
});
test("voice feature detection and permission errors leave a text fallback", () => {
  assert.equal(dictationConstructor({} as Window), undefined);
  assert.match(voiceError("not-allowed"), /keep typing/);
  assert.match(voiceError("audio-capture"), /Text chat/);
  assert.match(voiceError("network"), /Text chat/);
});

test("a refused request is audited with its method and route, never an ID, file name or other free text", () => {
  assert.equal(routePattern("POST", ["voice", "sessions", "3f2a6c1e-8b4d-4c2a-9f1e-0a1b2c3d4e5f", "audio"]), "POST /api/voice/sessions/:id/audio");
  assert.equal(routePattern("POST", ["voice", "diagnostic"]), "POST /api/voice/diagnostic");
  assert.equal(routePattern("GET", ["account"]), "GET /api/account");
  assert.equal(routePattern("GET", ["research", "42"]), "GET /api/research/:n");
  assert.equal(routePattern("GET", ["files", "My Notes.pdf"]), "GET /api/files/*");
  assert.equal(routePattern("GET", ["files", "Secret_Plan"]), "GET /api/files/*");
  assert.equal(routePattern("delete me", ["chats"]), "OTHER /api/chats");
  assert.equal(routePattern("GET", ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]), "GET /api/a/b/c/d/e/f/g/h/\u2026");
});

test("refused requests record a coarse kind of client, never the User-Agent", () => {
  const ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";
  assert.equal(clientKind(`${ios} Version/27.2 Mobile/15E148 Safari/604.1`), "ios-safari");
  assert.equal(clientKind(`${ios} Mobile/15E148`), "ios-home-screen");
  assert.equal(clientKind(`${ios} CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1`), "ios-chrome");
  assert.equal(clientKind(`${ios} EdgiOS/131.0 Mobile/15E148 Safari/604.1`), "ios-other");
  assert.equal(clientKind(`${ios} Mobile/15E148 Instagram 350.0`), "ios-other");
  assert.equal(clientKind("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"), "android");
  assert.equal(clientKind("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"), "desktop");
  assert.equal(clientKind("curl/8.6.0"), "other");
  assert.equal(clientKind(null), "other");
});

test("replies keep one line per line; code blocks, inline code and tables are unchanged", () => {
  const render = (text: string) => renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm, remarkLineBreaks], skipHtml: true }, text));
  assert.equal(render("1: red\n2: orange\n3: yellow"), "<p>1: red<br/>\n2: orange<br/>\n3: yellow</p>");
  assert.equal(render("First paragraph.\n\nSecond."), "<p>First paragraph.</p>\n<p>Second.</p>", "Blank lines still separate paragraphs");
  assert.match(render("```\nline one\nline two\n```"), /<code>line one\nline two\n<\/code>/, "Code blocks keep their own line breaks");
  assert.equal(render("Use `a\nb` here"), "<p>Use <code>a b</code> here</p>", "Inline code is left alone");
  assert.doesNotMatch(render("| a | b |\n| - | - |\n| 1 | 2 |"), /<br/, "Tables get no extra breaks");
  assert.match(render("- one\n  still one\n- two"), /one<br\/>\nstill one/);
});

test("models show their catalogue name, or a readable one made from the id while the catalogue loads", () => {
  const catalogue = [{ id: "gpt-6-luna", name: "GPT-6 Luna" }];
  assert.equal(modelLabel("gpt-6-luna", catalogue), "GPT-6 Luna");
  assert.equal(modelLabel("claude-haiku-5.5"), "Claude Haiku 5.5");
  assert.equal(modelLabel("gpt-6.1-sol", []), "GPT-6.1 Sol");
  assert.equal(modelLabel("gemini-4-neon"), "Gemini 4 Neon");
  assert.equal(modelLabel("mai-code-2-flash"), "MAI Code 2 Flash");
});