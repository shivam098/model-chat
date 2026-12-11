import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import sharp from "sharp";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import type { ModelInfo } from "@github/copilot-sdk";
import { Store } from "../lib/store";
import { AccessService } from "../lib/access";
import { prepareImageTurn, type TurnOptions } from "../lib/image-turn";
import { createChatStream } from "../lib/stream";
import { estimateTokens, modelPromptLimit, promptTokenBudget } from "../lib/context";
import type { ReplyRunner } from "../lib/copilot";

const model: ModelInfo = { id: "single-image-fixture", name: "Fixture", capabilities: {
  supports: { vision: true, reasoningEffort: false },
  limits: { max_context_window_tokens: 128000, vision: { max_prompt_images: 1, max_prompt_image_size: 5 * 1024 * 1024, supported_media_types: ["image/png", "image/jpeg"] } },
} };
function fixture(filename = ":memory:") {
  const db = new Database(filename);
  db.exec(`CREATE TABLE IF NOT EXISTS user(id TEXT PRIMARY KEY,name TEXT,email TEXT,appRole TEXT);
    CREATE TABLE IF NOT EXISTS session(id TEXT PRIMARY KEY,userId TEXT,expiresAt TEXT);
    INSERT OR IGNORE INTO user VALUES ('alice','Alice','alice@example.test','user'),('bob','Bob','bob@example.test','user'),('admin','Admin','admin@example.test','superuser');`);
  for (const id of ["alice", "bob", "admin"]) db.prepare("INSERT OR REPLACE INTO session VALUES (?,?,?)").run(id + "-session", id, new Date(Date.now() + 3600000).toISOString());
  const store = new Store(db), access = new AccessService(store);
  return { db, store, access };
}
async function image(store: Store, chatId: string, name: string, color: string) {
  const bytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: color } }).png().toBuffer();
  return { file: store.addFile("alice", chatId, name, bytes, "[Image]", "", "image/png"), bytes };
}
/** Photos a.png, b.png… made one after another, so the chat keeps them in that order. */
async function photoSet(store: Store, chatId: string, count: number) {
  const made: Awaited<ReturnType<typeof image>>[] = [];
  for (const color of ["red", "blue", "green", "yellow", "purple", "orange", "pink"].slice(0, count)) made.push(await image(store, chatId, `${String.fromCharCode(97 + made.length)}.png`, color));
  return made;
}
async function send(store: Store, chatId: string, files: string[], runner: ReplyRunner, selected = model, content = "Compare every file and image.", options: TurnOptions = {}, audit?: (imageId: string, outcome: string, reason: string) => void) {
  const prepared = prepareImageTurn(store, "alice", chatId, content, files, selected, runner, audit, undefined, options);
  const edit = options.editOf ? { edit: { editOf: options.editOf, keepFileIds: options.keepFileIds } } : {};
  const response = createChatStream(store, "alice", chatId, content, selected.id, files, prepared.prompt, prepared.runner, new AbortController().signal, undefined, undefined, edit);
  const events = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
  return { prepared, events, last: store.messages("alice", chatId).at(-1)! };
}
const withLimit = (images: number): ModelInfo => ({ ...model, capabilities: { ...model.capabilities, limits: { ...model.capabilities.limits, vision: { ...model.capabilities.limits.vision!, max_prompt_images: images } } } });
const isAnalysis = (body: { conversation: { content: string }[] }) => body.conversation.at(-1)!.content.startsWith("Inspect EACH");
const analyses = (body: { files: { id: string }[] }) => JSON.stringify({ images: body.files.map(file => ({ id: file.id, analysis: "Saved analysis." })) });
const names = (body: { files: { name: string }[] }) => body.files.map(file => file.name);
/** The image-analysis progress shown during a reply, in order. */
const stages = (events: { type: string; stage?: string }[]) => events.filter(event => event.type === "progress" && /^(Looking|Couldn't|Combining)/.test(event.stage!)).map(event => event.stage);
const savedCount = (db: Database.Database) => (db.prepare("SELECT count(*) n FROM app_image_analysis").get() as { n: number }).n;
type FinalBody = { unavailableFiles: { name: string; status: string }[]; imageContext: { name: string; evidence: string; current: boolean }[] };
test("one mixed-file turn includes all six files; overflow adds exactly one detailed request and persists by image", async () => {
  const directory = await mkdtemp(path.resolve(".local", "image-turn-test-"));
  let db: Database.Database | undefined;
  try {
    const first = fixture(path.join(directory, "test.db"));
    db = first.db;
    const { store } = first;
    const chat = store.createChat("alice");
    const red = await image(store, chat.id, "red.png", "red");
    const blue = await image(store, chat.id, "blue.png", "blue");
    const files = [red.file, blue.file, ...["txt", "csv", "json", "md"].map(ext =>
      store.addFile("alice", chat.id, `notes.${ext}`, Buffer.from("Fixture value 42"), "Fixture value 42", ""))];
    const calls: { prompt: string; pixels: Buffer[] }[] = [];
    const runner: ReplyRunner = async input => {
      input.onActivity?.();
      const body = JSON.parse(input.prompt);
      calls.push({ prompt: input.prompt, pixels: (input.images || []).map(image => Buffer.from(image.data, "base64")) });
      if (body.conversation.at(-1).content.startsWith("Inspect EACH")) {
        assert.deepEqual(calls.at(-1)!.pixels, [blue.bytes], "Overflow uses supplied pixels, not a collage or thumbnail");
        input.onReplace(JSON.stringify({ images: body.files.map((file: { id: string }) => ({ id: file.id, analysis: "Detailed blue image evidence, including visible value 42." })) }));
      } else {
        assert.equal(body.files.length, 6);
        assert.equal(body.imageContext.find((entry: { id: string }) => entry.id === blue.file.id).evidence, "saved_ai_analysis");
        assert.deepEqual(calls.at(-1)!.pixels, [red.bytes]);
        input.onDelta("One answer covering all six files.");
      }
    };
    const result = await send(store, chat.id, files.map(file => file.id), runner);
    assert.equal(result.prepared.additionalRequests, 1);
    assert.equal(calls.length, 2);
    assert.equal(result.last.status, "complete");
    assert.equal(store.attachments("alice", chat.id).filter(file => file.messageId).length, 6);
    assert.equal((store.db.prepare("SELECT count(*) n FROM app_image_analysis").get() as { n: number }).n, 1);
    const originals = store.messages("alice", chat.id);
    db.close(); db = undefined;
    const second = fixture(path.join(directory, "test.db"));
    db = second.db;
    assert.deepEqual(second.store.messages("alice", chat.id), originals);
    const green = await image(second.store, chat.id, "green.png", "green");
    const read = second.store.imageFile.bind(second.store);
    second.store.imageFile = (userId, chatId, source) => {
      assert.equal(source.id, green.file.id, "Earlier images must not be reopened merely to send a new image");
      return read(userId, chatId, source);
    };
    let followCalls = 0;
    const follow = await send(second.store, chat.id, [green.file.id], async input => {
      followCalls++;
      const body = JSON.parse(input.prompt);
      assert.deepEqual((input.images || []).map(image => Buffer.from(image.data, "base64")), [green.bytes]);
      assert.equal(body.imageContext.find((entry: { id: string }) => entry.id === red.file.id).evidence, "prior_conversation_only");
      assert.equal(body.imageContext.find((entry: { id: string }) => entry.id === blue.file.id).model, model.id);
      input.onDelta("Green, with saved prior evidence.");
    }, { ...model, id: "another-model" });
    assert.equal(follow.prepared.additionalRequests, 0);
    assert.equal(followCalls, 1);
    assert.equal(follow.last.status, "complete");
    assert.throws(() => second.store.imageAnalysis("bob", chat.id, { id: blue.file.id, fileId: blue.file.id, name: "", mimeType: "image/png", size: 0 }), /not found/);
  } finally { db?.close(); await rm(directory, { recursive: true, force: true }); }
});
test("within-limit images make one request; overflow batches respect the model limit and video-frame provenance", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    const pixels = await sharp({ create: { width: 20, height: 20, channels: 3, background: "blue" } }).jpeg().toBuffer();
    const video = store.addFile("alice", chat.id, "video.mp4", Buffer.from("original"), "Machine transcript", "", "video/mp4",
      [0, 1, 2, 3].map(seconds => ({ seconds, mimeType: "image/jpeg", bytes: pixels })));
    const two = { ...model, capabilities: { ...model.capabilities, limits: { ...model.capabilities.limits, vision: { ...model.capabilities.limits.vision!, max_prompt_images: 2 } } } };
    let calls = 0;
    const result = await send(store, chat.id, [video.id], async input => {
      calls++; assert.equal(input.images?.length, 2);
      const body = JSON.parse(input.prompt);
      if (calls === 1) {
        assert.match(body.files[0].name, /sample at 2.00s/);
        input.onReplace(JSON.stringify({ images: body.files.map((file: { id: string }) => ({ id: file.id, analysis: "Blue frame." })) }));
      } else input.onDelta("Four sampled frames analyzed.");
    }, two);
    assert.equal(calls, 2); assert.equal(result.prepared.additionalRequests, 1); assert.equal(result.last.status, "complete");
    const next = store.createChat("alice");
    const single = await image(store, next.id, "one.png", "red");
    let one = 0;
    const within = await send(store, next.id, [single.file.id], async input => { one++; input.onDelta("Red."); });
    assert.equal(one, 1); assert.equal(within.prepared.additionalRequests, 0);
  } finally { db.close(); }
});
test("invalid overflow is retried, never saved and named as not looked at; non-vision rejection is preflight", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    const first = await image(store, chat.id, "a.png", "red");
    const second = await image(store, chat.id, "b.png", "blue");
    let calls = 0;
    let final: FinalBody | undefined;
    const result = await send(store, chat.id, [first.file.id, second.file.id], async input => {
      calls++;
      const body = JSON.parse(input.prompt);
      if (isAnalysis(body)) { input.onReplace('{"images":[]}'); return; }
      final = body;
      input.onDelta("a.png is red; b.png couldn't be looked at.");
    });
    assert.equal(calls, 4, "Three tries for the lone overflow photo, then the combined reply");
    assert.equal(result.last.status, "complete");
    assert.ok(final!.unavailableFiles.some(file => file.name === "b.png" && /couldn't be looked at/.test(file.status)));
    assert.equal(store.attachments("alice", chat.id).filter(file => file.messageId).length, 2);
    assert.equal(savedCount(db), 0);
    const textModel = { ...model, capabilities: { ...model.capabilities, supports: { vision: false, reasoningEffort: false } } };
    const pending = await image(store, chat.id, "c.png", "green");
    assert.throws(() => prepareImageTurn(store, "alice", chat.id, "look", [pending.file.id], textModel, async () => {}), /vision/);
    assert.equal(store.messages("alice", chat.id).length, 2, "Preflight failure cannot append a turn");
  } finally { db.close(); }
});
test("cancellation stops the remaining image requests but preserves completed analysis and every attachment", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    const images = await Promise.all(["red", "blue", "green"].map(color => image(store, chat.id, `${color}.png`, color)));
    const abort = new AbortController();
    let calls = 0;
    const files = images.map(image => image.file.id);
    const prepared = prepareImageTurn(store, "alice", chat.id, "Compare", files, model, async input => {
      calls++;
      if (calls === 2) { abort.abort(); return; }
      const body = JSON.parse(input.prompt);
      input.onReplace(JSON.stringify({ images: body.files.map((file: { id: string }) => ({ id: file.id, analysis: "Completed blue analysis." })) }));
    });
    await createChatStream(store, "alice", chat.id, "Compare", model.id, files, prepared.prompt, prepared.runner, abort.signal).text();
    assert.equal(calls, 2, "Cancellation must prevent synthesis and any further calls");
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "cancelled");
    assert.equal((db.prepare("SELECT count(*) n FROM app_image_analysis").get() as { n: number }).n, 1);
    assert.equal(store.attachments("alice", chat.id).filter(file => file.messageId).length, 3);
  } finally { db.close(); }
});
test("a batch that returns broken JSON is tried again and saved; progress names the photos being looked at", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    const photos = await photoSet(store, chat.id, 7);
    let calls = 0, broken = false;
    const result = await send(store, chat.id, photos.map(photo => photo.file.id), async input => {
      calls++;
      const body = JSON.parse(input.prompt);
      if (!isAnalysis(body)) { input.onDelta("All seven photos compared."); return; }
      if (!broken) { broken = true; input.onReplace('{"images":[{"id":'); return; }
      input.onReplace(analyses(body));
    }, withLimit(2));
    assert.equal(result.prepared.additionalRequests, 3);
    assert.equal(calls, 5, "Three batches, one of them twice, then the combined reply");
    assert.equal(result.last.status, "complete");
    assert.equal(savedCount(db), 5);
    assert.deepEqual(stages(result.events), ["Looking at photos 3–4 of 7", "Looking at photos 3–4 of 7 again", "Looking at photos 5–6 of 7", "Looking at photo 7 of 7", "Combining all attachments into one reply"]);
  } finally { db.close(); }
});
test("a batch that keeps failing is looked at photo by photo; one that still fails is skipped and named, and the reply is still written", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    const photos = await photoSet(store, chat.id, 4);
    const requests: string[][] = [];
    const notices: string[] = [];
    const audits: string[] = [];
    let final: FinalBody | undefined;
    const result = await send(store, chat.id, photos.map(photo => photo.file.id), async input => {
      const body = JSON.parse(input.prompt);
      if (!isAnalysis(body)) { final = body; input.onDelta("Three photos compared; d.png couldn't be looked at."); return; }
      requests.push(names(body));
      if (body.files.length > 1) { input.onReplace('{"images":[{"id":'); return; }
      input.onReplace(body.files[0].name === "d.png" ? "I can't describe this one." : analyses(body));
    }, withLimit(2), "Compare", { onSkipped: (_images, notice, reply) => { assert.ok(reply.assistantMessageId); notices.push(notice); } },
    (id, outcome, reason) => audits.push(`${photos.findIndex(photo => photo.file.id === id)}:${outcome}:${reason}`));
    assert.deepEqual(requests, [["c.png", "d.png"], ["c.png", "d.png"], ["c.png", "d.png"], ["c.png"], ["d.png"]]);
    assert.equal(result.last.status, "complete");
    assert.match(result.last.content, /d\.png couldn't be looked at/);
    assert.equal(savedCount(db), 1);
    assert.deepEqual(final!.unavailableFiles, [{ name: "d.png", status: "couldn't be looked at (analysing it failed); tell the user" }]);
    assert.deepEqual(final!.imageContext.map(entry => [entry.name, entry.evidence]), [["a.png", "attached_pixels"], ["b.png", "attached_pixels"], ["c.png", "saved_ai_analysis"], ["d.png", "prior_conversation_only"]]);
    assert.deepEqual(result.prepared.skipped, [{ id: photos[3].file.id, fileId: photos[3].file.id, name: "d.png", position: 4, total: 4, earlier: false }]);
    assert.deepEqual(notices, ["Couldn't look at 1 photo, so the reply doesn't cover it: d.png."]);
    assert.ok(audits.includes("3:error:analysis_skipped"));
    assert.deepEqual(stages(result.events), [
      "Looking at photos 3–4 of 4", "Looking at photos 3–4 of 4 again", "Looking at photos 3–4 of 4 again",
      "Looking at photo 3 of 4 again", "Looking at photo 4 of 4 again", "Couldn't look at photo 4 of 4 (d.png); going on without it",
      "Combining all attachments into one reply (1 photo couldn't be looked at)",
    ]);
  } finally { db.close(); }
});
test("Stop while photos are being tried again ends the reply at once, with no more requests", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    const photos = await photoSet(store, chat.id, 4);
    const files = photos.map(photo => photo.file.id);
    const stop = new AbortController();
    let calls = 0;
    const prepared = prepareImageTurn(store, "alice", chat.id, "Compare", files, withLimit(2), async input => {
      calls++;
      if (JSON.parse(input.prompt).files.length === 1) stop.abort();
      input.onReplace("not the JSON that was asked for");
    });
    await createChatStream(store, "alice", chat.id, "Compare", model.id, files, prepared.prompt, prepared.runner, stop.signal).text();
    assert.equal(calls, 4, "Three batch tries and the first photo on its own; nothing after Stop");
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "cancelled");
    assert.deepEqual(prepared.skipped, []);
    assert.equal(savedCount(db), 0);
  } finally { db.close(); }
});
test("when Copilot itself keeps failing, the reply ends after three requests instead of trying every photo", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    const photos = await photoSet(store, chat.id, 9);
    const files = photos.map(photo => photo.file.id);
    let calls = 0;
    const prepared = prepareImageTurn(store, "alice", chat.id, "Compare", files, withLimit(2), async () => { calls++; throw new Error("Copilot request failed"); });
    await createChatStream(store, "alice", chat.id, "Compare", model.id, files, prepared.prompt, prepared.runner, new AbortController().signal).text();
    assert.equal(calls, 3, "No photo-by-photo tries and no final reply once Copilot has failed three times in a row");
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "error");
    assert.equal(savedCount(db), 0);
  } finally { db.close(); }
});
test("after a reply ends early, the next reply first finishes that message's photos without a saved analysis, reusing saved ones", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    const photos = await photoSet(store, chat.id, 5);
    const files = photos.map(photo => photo.file.id);
    const two = withLimit(2);
    // a and b go with the reply itself; c and d are saved; Stop comes while e is being looked at.
    const stop = new AbortController();
    const first = prepareImageTurn(store, "alice", chat.id, "Compare all five", files, two, async input => {
      const body = JSON.parse(input.prompt);
      if (body.files.length === 1) { stop.abort(); return; }
      input.onReplace(analyses(body));
    });
    await createChatStream(store, "alice", chat.id, "Compare all five", two.id, files, first.prompt, first.runner, stop.signal).text();
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "cancelled");
    assert.equal(savedCount(db), 2);
    assert.equal(prepareImageTurn(store, "alice", chat.id, "Go on", [], two, async () => {}, undefined, null, { resume: false }).additionalRequests, 0);
    const requests: string[][] = [];
    let final: FinalBody | undefined;
    const next = await send(store, chat.id, [], async input => {
      const body = JSON.parse(input.prompt);
      if (!isAnalysis(body)) { final = body; input.onDelta("Four compared; e.png couldn't be looked at."); return; }
      requests.push(names(body));
      assert.match(body.conversation.at(-1).content, /Compare all five\nTheir latest message: Go on/);
      input.onReplace(names(body).includes("e.png") ? "{" : analyses(body));
    }, two, "Go on");
    assert.equal(next.prepared.additionalRequests, 2);
    assert.deepEqual(requests, [["a.png", "b.png"], ["e.png"], ["e.png"], ["e.png"]], "Saved c and d are reused; a lone photo gets three tries");
    assert.deepEqual(stages(next.events), [
      "Looking at photos 1–2 of 5 from your earlier message", "Looking at photo 5 of 5 from your earlier message",
      "Looking at photo 5 of 5 from your earlier message again", "Looking at photo 5 of 5 from your earlier message again",
      "Couldn't look at photo 5 of 5 from your earlier message (e.png); going on without it", "Combining all attachments into one reply (1 photo couldn't be looked at)",
    ]);
    assert.deepEqual(next.prepared.skipped.map(image => [image.name, image.position, image.total, image.earlier]), [["e.png", 5, 5, true]]);
    assert.deepEqual(final!.imageContext.map(entry => [entry.name, entry.evidence, entry.current]), [
      ["a.png", "saved_ai_analysis", false], ["b.png", "saved_ai_analysis", false], ["c.png", "saved_ai_analysis", false],
      ["d.png", "saved_ai_analysis", false], ["e.png", "prior_conversation_only", false],
    ]);
    assert.ok(final!.unavailableFiles.some(file => file.name === "e.png"));
    assert.equal(next.last.status, "complete");
    assert.equal(savedCount(db), 4);
    // That reply finished, so the next one doesn't try e.png yet again.
    assert.equal(prepareImageTurn(store, "alice", chat.id, "Thanks", [], two, async () => {}).additionalRequests, 0);
  } finally { db.close(); }
});
test("a Retry of a failed reply (an edit keeping its photos) looks only at the photos still without a saved analysis", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    const photos = await photoSet(store, chat.id, 4);
    const files = photos.map(photo => photo.file.id);
    // a goes with the reply; b and d are saved; c fails every try and is skipped; then the combined reply fails.
    const failed = await send(store, chat.id, files, async input => {
      const body = JSON.parse(input.prompt);
      if (!isAnalysis(body)) throw new Error("Copilot request failed");
      input.onReplace(names(body).includes("c.png") ? "{" : analyses(body));
    }, model, "Compare");
    assert.equal(failed.last.status, "error");
    assert.equal(savedCount(db), 2);
    const asked = store.messages("alice", chat.id).at(-2)!;
    const requests: string[][] = [];
    const retry = await send(store, chat.id, [], async input => {
      const body = JSON.parse(input.prompt);
      if (!isAnalysis(body)) { input.onDelta("All four compared."); return; }
      requests.push(names(body));
      input.onReplace(analyses(body));
    }, model, "Compare", { editOf: asked.id, keepFileIds: files });
    assert.equal(retry.prepared.additionalRequests, 1);
    assert.deepEqual(requests, [["c.png"]]);
    assert.deepEqual(stages(retry.events), ["Looking at photo 3 of 4", "Combining all attachments into one reply"]);
    assert.equal(retry.last.status, "complete");
    assert.equal(savedCount(db), 3);
  } finally { db.close(); }
});
test("analysis-table migration preserves populated old rows and deletion cascades only to owned analyses", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    const file = await image(store, chat.id, "preserved.png", "red");
    const turn = store.beginTurn("alice", chat.id, "Original prompt", model.id, [file.file.id]);
    store.saveReply("alice", chat.id, turn.assistant.id, "Original reply", "complete");
    store.saveDraft("alice", chat.id, "Original draft");
    db.exec("DROP TABLE app_image_analysis");
    const tables = ["user", "session", "app_chat", "app_message", "app_file", "app_media_frame"];
    const before = tables.map(table => db.prepare(`SELECT * FROM ${table}`).all());
    const migrated = new Store(db);
    assert.deepEqual(tables.map(table => db.prepare(`SELECT * FROM ${table}`).all()), before);
    const source = migrated.imageSources("alice", chat.id, [])[0];
    migrated.saveImageAnalysis("alice", chat.id, source, model.id, "Saved analysis.");
    assert.throws(() => migrated.saveImageAnalysis("bob", chat.id, source, model.id, "Replace"), /not found/);
    migrated.deleteChat("alice", chat.id);
    assert.equal((db.prepare("SELECT count(*) n FROM app_image_analysis").get() as { n: number }).n, 0);
  } finally { db.close(); }
});
test("delegated analysis saves only under current authority and audits actor/subject without image content", async () => {
  const { db, store, access } = fixture();
  try {
    const chat = store.createChat("alice");
    const first = await image(store, chat.id, "first.png", "red");
    const second = await image(store, chat.id, "second.png", "blue");
    const context = access.start(access.resolve("admin", "admin-session"), "alice");
    const prepared = prepareImageTurn(store, "alice", chat.id, "Compare", [first.file.id, second.file.id], model, async input => {
      const body = JSON.parse(input.prompt);
      input.onReplace(JSON.stringify({ images: body.files.map((file: { id: string }) => ({ id: file.id, analysis: "PRIVATE_IMAGE_TEXT_NOT_FOR_AUDIT" })) }));
      access.setRoleLocally("admin@example.test", "user");
    }, (id, outcome, reason) => access.record(context, "image.analysis", id, outcome, reason, true));
    const response = createChatStream(store, "alice", chat.id, "Compare", model.id, [first.file.id, second.file.id], prepared.prompt, prepared.runner, new AbortController().signal, {
      actorId: "admin", sessionId: "admin-session", check: () => { access.check(context); }, accepted: () => {}, finished: () => {},
    });
    await response.text();
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "cancelled");
    assert.equal((db.prepare("SELECT count(*) n FROM app_image_analysis").get() as { n: number }).n, 0);
    const audit = db.prepare("SELECT actorId,subjectId,outcome,reason FROM app_audit WHERE action='image.analysis'").all();
    assert.ok(audit.some(row => (row as { outcome: string }).outcome === "denied"));
    assert.ok(audit.every(row => (row as { actorId: string; subjectId: string }).actorId === "admin" && (row as { subjectId: string }).subjectId === "alice"));
    assert.equal(JSON.stringify(audit).includes("PRIVATE_IMAGE_TEXT"), false);
  } finally { db.close(); }
});
test("many file excerpts fit remaining context without dropping any selected file or saved history", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    const previous = store.beginTurn("alice", chat.id, "old question", model.id, []);
    store.saveReply("alice", chat.id, previous.assistant.id, "Previous context. ".repeat(3800), "complete");
    const before = store.messages("alice", chat.id);
    const files = Array.from({ length: 10 }, (_, index) => store.addFile("alice", chat.id, `${index}.txt`, Buffer.from("original"), "Long file data. ".repeat(5000), ""));
    const result = await send(store, chat.id, files.map(file => file.id), async input => {
      const body = JSON.parse(input.prompt);
      assert.equal(body.files.length, 10);
      assert.ok(body.files.every((file: { text: string }) => file.text.includes("Selected excerpts")));
      assert.ok(estimateTokens(input.prompt) <= promptTokenBudget(modelPromptLimit(model)), "Within the model's prompt budget");
      assert.ok(Buffer.byteLength(input.prompt) > 100_000, "No longer squeezed into the old fixed 100 KB cap");
      input.onDelta("All ten file excerpts considered.");
    });
    assert.equal(result.last.status, "complete");
    assert.deepEqual(store.messages("alice", chat.id).slice(0, 2), before);
  } finally { db.close(); }
});
