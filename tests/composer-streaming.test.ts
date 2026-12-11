import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { Store } from "../lib/store";
import { AccessService } from "../lib/access";
import { UploadStore } from "../lib/upload-store";
import { createChatStream, stopReply } from "../lib/stream";
import { leftOutNote, waitForFiles, waitingStage } from "../lib/file-wait";
import { buildPrompt } from "../lib/context";

function fixture() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE user(id TEXT PRIMARY KEY,name TEXT,email TEXT,appRole TEXT);
    CREATE TABLE session(id TEXT PRIMARY KEY,userId TEXT,expiresAt TEXT);
    INSERT INTO user VALUES ('alice','Alice','alice@example.test','user'),('bob','Bob','bob@example.test','user'),('admin','Admin','admin@example.test','superuser');`);
  for (const id of ["alice", "bob", "admin"]) db.prepare("INSERT INTO session VALUES (?,?,?)").run(`${id}-session`, id, new Date(Date.now() + 3600_000).toISOString());
  const store = new Store(db);
  return { db, store, access: new AccessService(store), uploads: new UploadStore(store) };
}
// Starts a real streaming turn whose reply finishes only when the test releases it.
function streaming(store: Store, chatId: string, content: string, fileIds: string[] = []) {
  let finish!: () => void;
  const released = new Promise<void>(resolve => { finish = resolve; });
  const response = createChatStream(store, "alice", chatId, content, "model-a", fileIds, "{}", async input => {
    input.onDelta("Partial answer");
    await Promise.race([released, new Promise(resolve => input.signal.addEventListener("abort", resolve, { once: true }))]);
    if (!input.signal.aborted) input.onDelta(" complete.");
  }, new AbortController().signal);
  const turn = store.messages("alice", chatId).slice(-2);
  return { finish, done: response.text(), user: turn[0], assistant: turn[1] };
}

test("drafts typed while a reply streams are saved, survive completion, and are never cleared by that turn", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    store.saveDraft("alice", chat.id, "First question");
    const reply = streaming(store, chat.id, "First question");
    assert.equal(store.chat("alice", chat.id).draft, "", "The sent text is cleared from the draft when its turn starts");
    store.saveDraft("alice", chat.id, "Next question typed mid-reply", "model-b");
    assert.equal(store.chat("alice", chat.id).draft, "Next question typed mid-reply");
    assert.equal(store.chat("alice", chat.id).model, "model-b");
    reply.finish(); await reply.done;
    assert.equal(store.messages("alice", chat.id).at(-1)?.status, "complete");
    assert.equal(store.chat("alice", chat.id).draft, "Next question typed mid-reply", "Completion keeps the next draft");
    assert.equal(store.messages("alice", chat.id)[0].content, "First question", "The streaming turn never absorbs the new draft");
    store.saveDraft("alice", chat.id, "An unrelated newer draft");
    store.beginTurn("alice", chat.id, "Different sent text", "m", []);
    assert.equal(store.chat("alice", chat.id).draft, "An unrelated newer draft", "A newer draft that differs from the sent text is kept");
  } finally { db.close(); }
});

test("files added or removed mid-reply stay pending and bind only to the next turn", async () => {
  const { db, store, access, uploads } = fixture();
  try {
    const chat = store.createChat("alice");
    const own = access.resolve("alice", "alice-session");
    const first = store.addFile("alice", chat.id, "first.txt", Buffer.from("one"), "one", "");
    const reply = streaming(store, chat.id, "Use first.txt", [first.id]);
    assert.equal(store.attachments("alice", chat.id).find(file => file.id === first.id)?.messageId, reply.user.id);
    const chunked = uploads.create(own, chat.id, "second.txt", "txt", 3);
    uploads.append(chunked, 0, Buffer.from("two")); uploads.enqueue(chunked);
    const legacy = store.addFile("alice", chat.id, "third.txt", Buffer.from("three"), "three", "");
    const removable = store.addFile("alice", chat.id, "remove-me.txt", Buffer.from("x"), "x", "");
    store.deleteFile("alice", chat.id, removable.id);
    assert.throws(() => store.deleteFile("alice", chat.id, first.id), /already sent/, "Files bound to the streaming turn stay protected");
    assert.throws(() => store.beginTurn("alice", chat.id, "too early", "m", [legacy.id]), /in progress/, "Send still waits for the reply");
    const pending = store.attachments("alice", chat.id).filter(file => !file.messageId).map(file => file.name).sort();
    assert.deepEqual(pending, ["second.txt", "third.txt"]);
    reply.finish(); await reply.done;
    db.prepare("UPDATE app_file_job SET status='ready' WHERE fileId=?").run(chunked);
    const next = store.beginTurn("alice", chat.id, "Use the new files", "m", [chunked, legacy.id]);
    const bound = store.attachments("alice", chat.id);
    assert.deepEqual(bound.filter(file => file.messageId === reply.user.id).map(file => file.name), ["first.txt"]);
    assert.deepEqual(bound.filter(file => file.messageId === next.user.id).map(file => file.name).sort(), ["second.txt", "third.txt"]);
  } finally { db.close(); }
});

test("mid-reply composer changes keep delegation, audit attribution and account isolation", async () => {
  const { db, store, access, uploads } = fixture();
  try {
    const chat = store.createChat("alice");
    const reply = streaming(store, chat.id, "Owner question");
    const acting = access.start(access.resolve("admin", "admin-session"), "alice");
    access.run(acting, "draft.save", chat.id, () => store.saveDraft(acting.subject.id, chat.id, "ADMIN_DRAFT_TEXT"));
    const file = access.run(acting, "file.upload.begin", null, () => uploads.create(acting, chat.id, "admin.txt", "txt", 1), id => id);
    assert.equal(store.chat("alice", chat.id).draft, "ADMIN_DRAFT_TEXT");
    const audit = db.prepare("SELECT actorId,subjectId,action FROM app_audit WHERE action IN ('draft.save','file.upload.begin')").all();
    assert.deepEqual(audit, [{ actorId: "admin", subjectId: "alice", action: "draft.save" }, { actorId: "admin", subjectId: "alice", action: "file.upload.begin" }]);
    assert.equal(JSON.stringify(db.prepare("SELECT * FROM app_audit").all()).includes("ADMIN_DRAFT_TEXT"), false);
    const bob = access.resolve("bob", "bob-session");
    assert.throws(() => access.run(bob, "draft.save", chat.id, () => store.saveDraft("bob", chat.id, "stolen")), /not found/);
    assert.throws(() => store.deleteFile("bob", chat.id, file), /not found/);
    assert.throws(() => uploads.create(bob, chat.id, "bob.txt", "txt", 1), /not found/);
    access.setRoleLocally("admin@example.test", "user");
    assert.throws(() => access.run(acting, "draft.save", chat.id, () => store.saveDraft("alice", chat.id, "after revoke")), /changed/);
    assert.equal(store.chat("alice", chat.id).draft, "ADMIN_DRAFT_TEXT");
    reply.finish(); await reply.done;
  } finally { db.close(); }
});

test("model thinking streams live, is saved with its reply, migrates old databases and never returns as context", async () => {
  const { db, store } = fixture();
  try {
    const chat = store.createChat("alice");
    let midway = "";
    const response = createChatStream(store, "alice", chat.id, "Why is the sky blue?", "model-a", [], "{}", async input => {
      input.onReasoning?.("Recalling ", false);
      input.onReasoning?.("Recalling Rayleigh scattering.", true);
      await new Promise(resolve => setTimeout(resolve, 300));
      midway = store.messages("alice", chat.id).at(-1)!.reasoning;
      input.onDelta("Shorter wavelengths scatter more.");
    }, new AbortController().signal);
    const events = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(events.filter(event => event.type === "reasoning"), [
      { type: "reasoning", text: "Recalling " }, { type: "reasoning", text: "Recalling Rayleigh scattering.", replace: true }]);
    assert.equal(midway, "Recalling ", "Thinking is saved while the reply streams, so a reload shows it");
    const saved = store.messages("alice", chat.id).at(-1)!;
    assert.deepEqual([saved.content, saved.reasoning, saved.status], ["Shorter wavelengths scatter more.", "Recalling Rayleigh scattering.", "complete"]);
    assert.doesNotMatch(buildPrompt(store.messages("alice", chat.id), [], "And sunsets?"), /Rayleigh/);
  } finally { db.close(); }

  const old = new Database(":memory:");
  try {
    old.exec(`CREATE TABLE user(id TEXT PRIMARY KEY,name TEXT,email TEXT,appRole TEXT); INSERT INTO user VALUES ('alice','Alice','alice@example.test','user');
      CREATE TABLE app_chat(id TEXT PRIMARY KEY,userId TEXT NOT NULL,title TEXT NOT NULL,model TEXT NOT NULL DEFAULT '',draft TEXT NOT NULL DEFAULT '',createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL);
      CREATE TABLE app_message(id TEXT PRIMARY KEY,chatId TEXT NOT NULL,role TEXT NOT NULL,content TEXT NOT NULL,model TEXT NOT NULL,status TEXT NOT NULL,error TEXT,createdAt INTEGER NOT NULL);
      INSERT INTO app_chat VALUES ('c1','alice','Old chat','m','',1,1); INSERT INTO app_message VALUES ('m1','c1','user','Saved before thinking existed','m','complete',NULL,1);`);
    const migrated = new Store(old);
    assert.deepEqual(migrated.messages("alice", "c1").map(message => [message.content, message.reasoning]), [["Saved before thinking existed", ""]]);
  } finally { old.close(); }
});

// A message sent while its files are still on their way: the reply waits on the host, then answers with what arrived.
function waitingTurn(store: Store, chatId: string, fileIds: string[], options: { idleMs?: number } = {}) {
  let built: { ready: string[]; left: { name: string; reason: string }[] } | undefined;
  let prompt = "";
  const response = createChatStream(store, "alice", chatId, "Describe these", "model-a", fileIds, "", async input => {
    prompt = input.prompt;
    input.onDelta("Answer.");
  }, new AbortController().signal, undefined, undefined, {
    waitFor: { fileIds, pollMs: 10, idleMs: options.idleMs, build: (_turn, ready, left) => { built = { ready, left }; return { prompt: `built from ${ready.length}` }; } },
  });
  const [user, assistant] = store.messages("alice", chatId).slice(-2);
  const events = response.text().then(text => text.trim().split("\n").map(line => JSON.parse(line) as { type: string; stage?: string; waiting?: boolean; note?: string }));
  return { user, assistant, events, built: () => built, prompt: () => prompt };
}
const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(check()); };

test("a message sent while its files upload is accepted at once; the reply waits on the host, then answers with what arrived and names the rest", async () => {
  const { db, store, access, uploads } = fixture();
  try {
    const chat = store.createChat("alice");
    const own = access.resolve("alice", "alice-session");
    const ready = store.addFile("alice", chat.id, "ready.txt", Buffer.from("ready"), "ready", "");
    const arriving = uploads.create(own, chat.id, "arriving.txt", "txt", 3);
    const failing = uploads.create(own, chat.id, "failing.txt", "txt", 3);
    const forgotten = uploads.create(own, chat.id, "forgotten.txt", "txt", 3);
    assert.throws(() => store.beginTurn("alice", chat.id, "too early", "m", [arriving]), /still processing/, "An ordinary turn still needs ready files");
    const turn = waitingTurn(store, chat.id, [ready.id, arriving, failing, forgotten]);
    // Every file is bound to the message straight away, so a reload or another device sees the same turn.
    assert.deepEqual(store.attachments("alice", chat.id).filter(file => file.messageId === turn.user.id).map(file => file.name).sort(), ["arriving.txt", "failing.txt", "forgotten.txt", "ready.txt"]);
    assert.equal(turn.assistant.status, "streaming");
    assert.throws(() => store.leaveOutPending("bob", chat.id, turn.user.id), /not found/i, "Another account can't leave files out of this message");
    // One file arrives (uploaded, then processed), one is given up on by the page sending it, and the rest are left out.
    uploads.append(arriving, 0, Buffer.from("abc")); uploads.enqueue(arriving);
    db.prepare("UPDATE app_file_job SET status='ready' WHERE fileId=?").run(arriving);
    uploads.abandon(chat.id, failing);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(turn.built(), undefined, "Still waiting for forgotten.txt");
    assert.equal(store.leaveOutPending("alice", chat.id, turn.user.id), 1);
    const events = await turn.events;
    assert.ok(events.some(event => event.type === "progress" && event.waiting && event.stage === "Waiting for 3 of 4 files to upload"), "Progress names what's still on its way");
    assert.deepEqual(turn.built()?.ready, [ready.id, arriving]);
    assert.deepEqual(turn.built()?.left.map(file => `${file.name}:${file.reason}`), ["failing.txt:failed", "forgotten.txt:left_out"]);
    assert.equal(turn.prompt(), "built from 2", "The request is worked out only once the files are in");
    const reply = store.messages("alice", chat.id).at(-1)!;
    assert.equal(reply.status, "complete");
    assert.match(reply.filesNote ?? "", /Answered without 2 of 4 attached files: failing\.txt \(didn't upload or couldn't be read\); forgotten\.txt \(left out\)/);
    assert.ok(events.some(event => event.type === "files" && event.note === reply.filesNote));
  } finally { db.close(); }
});

test("Stop during the wait keeps the files with the message; a wait with no progress ends with a retry hint", async () => {
  const { db, store, access, uploads } = fixture();
  try {
    const own = access.resolve("alice", "alice-session");
    const chat = store.createChat("alice");
    const photo = uploads.create(own, chat.id, "IMG_0001.jpg", "jpg", 3);
    const stopped = waitingTurn(store, chat.id, [photo]);
    await until(() => store.messages("alice", chat.id).length === 2);
    stopReply(store, "alice", chat.id);
    const events = await stopped.events;
    assert.ok(events.some(event => event.stage === "Waiting for 1 of 1 photo to upload"));
    const reply = store.messages("alice", chat.id).at(-1)!;
    assert.equal(reply.status, "cancelled");
    assert.match(reply.error ?? "", /waiting for the attached files.*Retry/);
    assert.equal(store.attachments("alice", chat.id).find(file => file.id === photo)?.messageId, stopped.user.id, "The photo stays with the saved message");
    assert.equal(stopped.built(), undefined, "Nothing was asked of the model");

    const idle = store.createChat("alice");
    const stuck = uploads.create(own, idle.id, "IMG_0002.jpg", "jpg", 6);
    uploads.append(stuck, 0, Buffer.from("abc"));
    const timedOut = waitingTurn(store, idle.id, [stuck], { idleMs: 60 });
    await timedOut.events;
    const ended = store.messages("alice", idle.id).at(-1)!;
    assert.equal(ended.status, "error");
    assert.match(ended.error ?? "", /Nothing more arrived.*1 of 1 photo was still on its way.*Retry/);
  } finally { db.close(); }
});

test("the file wait counts bytes as progress, and its notes name photos and files plainly", async () => {
  let now = 0, size = 0;
  const controller = new AbortController();
  const result = waitForFiles(["a"], () => [{ id: "a", name: "a.jpg", size, mimeType: "application/octet-stream", status: size >= 3 ? "ready" : "uploading", error: null }], {
    signal: controller.signal, idleMs: 100, pollMs: 1, now: () => now, onStage: () => { now += 60; size++; },
  });
  assert.deepEqual(await result, { ready: ["a"], left: [] }, "Each received part resets the no-progress clock");
  assert.equal(waitingStage([{ id: "a", name: "a.jpg", size: 0, mimeType: "", status: "processing", error: null }], 97, true), "Waiting for 1 of 97 photos to finish processing");
  assert.match(leftOutNote(Array.from({ length: 23 }, (_, index) => ({ id: `${index}`, name: `IMG_${index}.jpg`, reason: "failed" as const })), 97), /IMG_19\.jpg and 3 more \(didn't upload/);
});

test("only this chat's unsent files can go with a waiting message", () => {
  const { db, store, access, uploads } = fixture();
  try {
    const chat = store.createChat("alice"), other = store.createChat("alice");
    const elsewhere = uploads.create(access.resolve("alice", "alice-session"), other.id, "x.txt", "txt", 1);
    assert.throws(() => store.beginTurn("alice", chat.id, "q", "m", [elsewhere], null, undefined, false, true), /not found/i);
    assert.throws(() => store.beginTurn("bob", other.id, "q", "m", [elsewhere], null, undefined, false, true), /not found/i);
    const turn = store.beginTurn("alice", other.id, "q", "m", [elsewhere], null, undefined, false, true);
    store.saveReply("alice", other.id, turn.assistant.id, "", "cancelled");
    assert.throws(() => store.beginTurn("alice", other.id, "again", "m", [elsewhere], null, undefined, false, true), /already been sent/);
  } finally { db.close(); }
});
