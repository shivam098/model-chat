import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import JSZip from "jszip";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Store, generatedFileSummary } from "../lib/store";
import { RECOVERED, mediaDay } from "../lib/media-store";
import { IMAGE_STAGE, imageFileName, previousImages, resultImages } from "../lib/image-tool";
import { AccessService } from "../lib/access";
import { UploadStore, fileContextExcerpt, fileTextPage } from "../lib/upload-store";
import { FileJobQueue } from "../lib/file-jobs";
import { buildPrompt } from "../lib/context";
import { ZIP_LIMITS } from "../lib/zip-upload";
import { makeWorkFolder, removeWorkFolder, sweepWorkFolders } from "../lib/work-folders";
import { spawn } from "node:child_process";
import { utimesSync } from "node:fs";
import os from "node:os";
import { docx, pdf, xlsx } from "./fixtures";

function fixture() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE user(id TEXT PRIMARY KEY,name TEXT,email TEXT,appRole TEXT DEFAULT 'user');
    CREATE TABLE session(id TEXT PRIMARY KEY,userId TEXT REFERENCES user(id) ON DELETE CASCADE,expiresAt TEXT);
    INSERT INTO user VALUES ('admin','Admin','admin@example.test','superuser'),('alice','Alice','alice@example.test','user'),('bob','Bob','bob@example.test','user');`);
  for (const user of ["admin", "alice", "bob"]) db.prepare("INSERT INTO session VALUES (?,?,?)").run(`${user}-session`, user, new Date(Date.now() + 3600_000).toISOString());
  const store = new Store(db), access = new AccessService(store), uploads = new UploadStore(store);
  const own = access.resolve("alice", "alice-session"), chat = store.createChat("alice");
  return { db, store, access, uploads, own, chat };
}
test("ordered idempotent chunks bind to owner and actor session; original bytes survive cancel/retry/recovery", () => {
  const { db, store, access, uploads, own, chat } = fixture();
  try {
    const id = uploads.create(own, chat.id, "private.txt", "txt", 6);
    assert.throws(() => uploads.assertUploader(access.resolve("bob", "bob-session"), id), /different/);
    assert.throws(() => uploads.append(id, 1, Buffer.from("abc")), /order/);
    uploads.append(id, 0, Buffer.from("abc"));
    uploads.append(id, 0, Buffer.from("abc"));
    assert.equal(store.file("alice", chat.id, id).size, 3);
    assert.throws(() => uploads.append(id, 0, Buffer.from("bad")), /match/);
    assert.throws(() => uploads.enqueue(id), /incomplete/);
    uploads.append(id, 1, Buffer.from("def"));
    uploads.enqueue(id); uploads.enqueue(id);
    assert.throws(() => store.contextFiles("alice", chat.id, [id]), /still processing/);
    const first = uploads.claim(false)!;
    uploads.cancel(own, chat.id, id);
    assert.throws(() => uploads.check(first), /cancelled/);
    assert.equal(Buffer.concat([...uploads.rawChunks(id)]).toString(), "abcdef");
    uploads.retry(own, chat.id, id);
    const second = uploads.claim(false)!;
    assert.notEqual(first.lease, second.lease);
    uploads.fail(first, "stale error");
    assert.equal(uploads.job(id)?.status, "processing");
    uploads.recover();
    assert.equal(uploads.job(id)?.status, "queued");
    assert.equal(Buffer.concat([...uploads.rawChunks(id)]).toString(), "abcdef");
    const hiddenExecutable = uploads.create(own, chat.id, "fake.txt", "txt", 3);
    uploads.append(hiddenExecutable, 0, Buffer.from("M")); uploads.append(hiddenExecutable, 1, Buffer.from("Z!"));
    assert.throws(() => uploads.enqueue(hiddenExecutable), /Executable/);
    const incomplete = uploads.create(own, chat.id, "unfinished.txt", "txt", 20);
    uploads.recover();
    assert.equal(uploads.job(incomplete)?.status, "failed");
    assert.throws(() => uploads.retry(own, chat.id, incomplete), /completely/);
    assert.throws(() => [...uploads.rawChunks(incomplete)], /incomplete/);
    store.deleteChat("alice", chat.id);
    for (const table of ["app_file_chunk", "app_file_job", "app_text_chunk"]) assert.equal((db.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n, 0);
  } finally { db.close(); }
});
test("accepted delegated jobs retain their subject on return, but revocation and logout stop access", () => {
  const { db, access, uploads, chat } = fixture();
  try {
    const acting = access.start(access.resolve("admin", "admin-session"), "alice");
    const id = uploads.create(acting, chat.id, "note.txt", "txt", 4);
    uploads.append(id, 0, Buffer.from("note")); uploads.enqueue(id);
    const job = uploads.claim(false)!;
    access.stop(acting);
    assert.doesNotThrow(() => uploads.check(job));
    access.setRoleLocally("admin@example.test", "user");
    assert.throws(() => uploads.check(job), /cancelled/);
    access.setRoleLocally("admin@example.test", "superuser");
    assert.throws(() => uploads.check(job), /cancelled/);
    const fresh = access.start(access.resolve("admin", "admin-session"), "alice");
    uploads.retry(fresh, chat.id, id);
    const second = uploads.claim(false)!;
    db.prepare("DELETE FROM session WHERE id='admin-session'").run();
    access.logout("admin", "admin-session");
    assert.throws(() => uploads.check(second), /cancelled/);
    assert.deepEqual(db.prepare("SELECT actorId,subjectId,outcome,reason FROM app_audit WHERE action='file.process'").get(),
      { actorId: "admin", subjectId: "alice", outcome: "denied", reason: "role_changed" });
  } finally { db.close(); }
});
test("background processing indexes full large text, preserves drafts, isolates search and normalizes images", { timeout: 45_000 }, async () => {
  const { db, store, access, uploads, own, chat } = fixture();
  const queue = new FileJobQueue(store);
  try {
    const prior = store.beginTurn("alice", chat.id, "Old private prompt", "model-a", []);
    store.saveReply("alice", chat.id, prior.assistant.id, "Old private reply", "complete");
    store.saveDraft("alice", chat.id, "Keep this draft", "model-b");
    const before = store.messages("alice", chat.id);
    const text = "Ordinary material.\n".repeat(4000) + "ZEBRA421 special finding after the old text limit.\n" + "More material.\n".repeat(4000);
    const id = uploads.create(own, chat.id, "long.txt", "txt", Buffer.byteLength(text));
    uploads.append(id, 0, Buffer.from(text)); uploads.enqueue(id);
    const imageBytes = await sharp({ create: { width: 20, height: 20, channels: 3, background: "blue" } }).png().toBuffer();
    const image = uploads.create(own, chat.id, "image.png", "png", imageBytes.length);
    uploads.append(image, 0, imageBytes); uploads.enqueue(image);
    const zip = new JSZip();
    zip.file("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Background DOCX text.</w:t></w:r></w:p></w:body></w:document>');
    const doc = await zip.generateAsync({ type: "nodebuffer" });
    const document = uploads.create(own, chat.id, "office.docx", "docx", doc.length);
    uploads.append(document, 0, doc); uploads.enqueue(document);
    db.prepare("DELETE FROM session WHERE id='alice-session'").run();
    queue.start();
    for (let count = 0; count < 300 && [id, image, document].some(file => ["queued", "processing"].includes(uploads.job(file)!.status)); count++) await delay(50);
    for (const file of [id, image, document]) assert.equal(uploads.job(file)?.status, "ready", uploads.job(file)?.error || file);
    let full = "", cursor: number | null = 0;
    do { const page = fileTextPage(db, id, cursor); full += page.text; cursor = page.nextCursor; } while (cursor !== null);
    assert.equal(full, text);
    const excerpt = fileContextExcerpt(db, id, "Where is ZEBRA421?", 8000);
    assert.match(excerpt, /ZEBRA421/); assert.match(excerpt, /not the entire file/); assert.ok(excerpt.length <= 8000);
    assert.ok(fileContextExcerpt(db, id, "summary", 1000).length <= 1000);
    const unicode = store.addFile("alice", chat.id, "unicode.txt", Buffer.from("original"), "\u4f60\u597d\n".repeat(10000), "");
    assert.ok(Buffer.byteLength(JSON.stringify(fileContextExcerpt(db, unicode.id, "", 8000))) <= 8000);
    assert.deepEqual(store.messages("alice", chat.id), before);
    assert.equal(store.chat("alice", chat.id).draft, "Keep this draft");
    assert.equal(store.chat("alice", chat.id).model, "model-b");
    assert.throws(() => store.contextFiles("bob", chat.id, [id]), /not found/);
    assert.match(store.fileText("alice", chat.id, document).text, /Background DOCX/);
    assert.deepEqual(Buffer.concat([...uploads.rawChunks(image)]), imageBytes);
    assert.equal(store.contextImages("alice", chat.id, [image])[0].mimeType, "image/jpeg");
    assert.equal(JSON.stringify(db.prepare("SELECT * FROM app_audit").all()).includes("ZEBRA421"), false);
    const prompt = JSON.parse(buildPrompt([], [], "Hello", undefined, [{ name: "pending.wav", status: "processing" }]));
    assert.equal(prompt.files.length, 0); assert.equal(prompt.unavailableFiles[0].status, "processing");
    assert.equal(access.resolve("bob", "bob-session").subject.id, "bob");
  } finally { await queue.stop(); db.close(); }
});
test("populated old-schema migration preserves original rows and backup manifests handle FTS tables", async () => {
  const directory = await mkdtemp(path.resolve(".local", "upload-migration-test-"));
  const filename = path.join(directory, "model-chat.db");
  let db: Database.Database | undefined;
  try {
    db = new Database(filename);
    db.exec("CREATE TABLE user(id TEXT PRIMARY KEY); INSERT INTO user VALUES ('preserved-user')");
    const before = new Store(db);
    const chat = before.createChat("preserved-user");
    const file = before.addFile("preserved-user", chat.id, "original.txt", Buffer.from("Original file bytes"), "Original file text", "");
    const turn = before.beginTurn("preserved-user", chat.id, "Original prompt", "original-model", [file.id]);
    before.saveReply("preserved-user", chat.id, turn.assistant.id, "Original reply", "complete");
    before.saveDraft("preserved-user", chat.id, "Original unsent draft");
    db.exec("DROP TRIGGER app_text_insert; DROP TRIGGER app_text_delete; DROP TABLE app_text_search; DROP TABLE app_text_chunk; DROP TABLE app_file_chunk; DROP TABLE app_file_job; DROP TABLE app_analysis_image;");
    db.close(); db = undefined;
    const backup = () => {
      const result = spawnSync(process.execPath, ["scripts/backup-db.mjs"], { env: { ...process.env, MODEL_CHAT_DATA_DIR: directory }, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout.slice(result.stdout.indexOf("{"))).manifestPath as string;
    };
    const originalManifest = backup();
    db = new Database(filename);
    const after = new Store(db);
    assert.equal(after.chat("preserved-user", chat.id).draft, "Original unsent draft");
    assert.equal(after.messages("preserved-user", chat.id)[1].content, "Original reply");
    assert.deepEqual(after.file("preserved-user", chat.id, file.id).bytes, Buffer.from("Original file bytes"));
    db.prepare("INSERT INTO app_text_chunk(fileId,position,content) VALUES (?,0,?)").run(file.id, "Original file text");
    db.close(); db = undefined;
    const verify = (manifest: string) => {
      const result = spawnSync(process.execPath, ["scripts/backup-db.mjs", "--verify", manifest], { env: { ...process.env, MODEL_CHAT_DATA_DIR: directory }, encoding: "utf8" });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    };
    verify(originalManifest);
    verify(backup());
  } finally { db?.close(); await rm(directory, { recursive: true, force: true }); }
});
const read = (store: Store, relative: string) => readFileSync(store.media.absolute(relative), "utf8");
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const stored = (db: Database.Database, id: string) => db.prepare("SELECT storagePath,contentHash,length(bytes) inline,(SELECT count(*) FROM app_file_chunk c WHERE c.fileId=f.id) chunks,(SELECT count(*) FROM app_upload_part p WHERE p.fileId=f.id) parts FROM app_file f WHERE id=?")
  .get(id) as { storagePath: string; contentHash: string; inline: number; chunks: number; parts: number };
/**
 * Windows can briefly refuse to rename a folder while a file just written in it is still open (to a virus scan, for example). The app
 * then keeps the old name and tries again on the chat's next change; this does what that change would, for up to 2 s, then checks.
 */
async function folderFollows(store: Store, chatId: string, actual: () => string, expected: string) {
  for (let attempt = 0; attempt < 20 && actual() !== expected; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    store.media.syncChat(chatId);
  }
  assert.equal(actual(), expected);
}
test("each original is kept once in the media folder by account and chat, and the folder follows the chat's title", async () => {
  const { db, store, uploads, own, chat } = fixture();
  try {
    const day = mediaDay(chat.createdAt);
    const id = uploads.create(own, chat.id, "notes: draft?.txt", "txt", 6);
    uploads.append(id, 0, Buffer.from("abc")); uploads.append(id, 1, Buffer.from("def"));
    assert.equal(store.attachments("alice", chat.id)[0].missing, undefined, "An upload in progress isn't missing");
    uploads.enqueue(id);
    const row = stored(db, id);
    assert.deepEqual({ ...row, storagePath: undefined }, { storagePath: undefined, contentHash: sha("abcdef"), inline: 0, chunks: 0, parts: 0 }, "Only the media folder holds the bytes");
    assert.equal(row.storagePath, `alice@example.test/${day} New chat/notes draft.txt`);
    assert.equal(read(store, row.storagePath), "abcdef");
    // The first message names the chat; its folder is renamed and the file follows.
    store.beginTurn("alice", chat.id, "Budget review", "m", []);
    await folderFollows(store, chat.id, () => stored(db, id).storagePath, `alice@example.test/${day} Budget review/notes draft.txt`);
    assert.equal(existsSync(store.media.absolute(`alice@example.test/${day} New chat`)), false);
    store.renameChat("alice", chat.id, "Q3 / plan");
    await folderFollows(store, chat.id, () => stored(db, id).storagePath, `alice@example.test/${day} Q3 plan/notes draft.txt`);
    assert.equal(Buffer.concat([...uploads.rawChunks(id)]).toString(), "abcdef");
    // Another chat with the same title and date gets its own folder; another account's files go under that account.
    const twin = store.createChat("alice");
    store.renameChat("alice", twin.id, "Q3 / plan");
    const twinFile = store.addFile("alice", twin.id, "notes draft.txt", Buffer.from("twin"), "twin", "");
    assert.equal(stored(db, twinFile.id).storagePath, `alice@example.test/${mediaDay(twin.createdAt)} Q3 plan (2)/notes draft.txt`);
    const bobChat = store.createChat("bob");
    const bobFile = store.addFile("bob", bobChat.id, "CON.txt", Buffer.from("bob"), "bob", "");
    assert.equal(stored(db, bobFile.id).storagePath, `bob@example.test/${mediaDay(bobChat.createdAt)} New chat/_CON.txt`, "Reserved Windows names are made safe");
    assert.throws(() => store.file("bob", chat.id, id), /not found/, "Ownership checks are unchanged");
    // Removing an unsent upload removes its original.
    const unsent = store.addFile("alice", chat.id, "unsent.txt", Buffer.from("x"), "x", "");
    const unsentPath = stored(db, unsent.id).storagePath;
    store.deleteFile("alice", chat.id, unsent.id);
    assert.equal(existsSync(store.media.absolute(unsentPath)), false);
  } finally { db.close(); }
});
test("generated files land in the chat's folder; a rerun's output with the same name replaces the earlier one", () => {
  const { db, store, uploads, own, chat } = fixture();
  try {
    const turn = store.beginTurn("alice", chat.id, "Draw a cow", "m", []);
    const output = (bytes: string) => ({ name: "cow.png", extension: "png", bytes: Buffer.from(bytes), mimeType: "image/png", text: "[Generated]", notes: "Generated" });
    const first = uploads.storeGenerated(own, chat.id, turn.assistant.id, output("first"));
    const second = uploads.storeGenerated(own, chat.id, turn.assistant.id, output("second"));
    assert.deepEqual(second.replaced, [first.id]);
    const row = stored(db, second.id);
    assert.equal(row.storagePath, `alice@example.test/${mediaDay(chat.createdAt)} Draw a cow/cow.png`);
    assert.equal(read(store, row.storagePath), "second");
    assert.deepEqual(readdirSync(path.dirname(store.media.absolute(row.storagePath))), ["cow.png"]);
    store.saveReply("alice", chat.id, turn.assistant.id, "Done", "complete");
    assert.throws(() => uploads.storeGenerated(own, chat.id, turn.assistant.id, output("late")), /no longer active/);
    assert.deepEqual(readdirSync(path.dirname(store.media.absolute(row.storagePath))), ["cow.png"], "A refused output leaves nothing behind");
  } finally { db.close(); }
});
test("a deleted chat's files move to Deleted chats and stay listed in the index; missing files are found again by a rescan", async () => {
  const { db, store, uploads, own, chat } = fixture();
  try {
    store.renameChat("alice", chat.id, "=SUM(A1) trip");
    const kept = store.addFile("alice", chat.id, "plan.txt", Buffer.from("plan"), "plan", "");
    const turn = store.beginTurn("alice", chat.id, "Make a chart", "m", [kept.id]);
    uploads.storeGenerated(own, chat.id, turn.assistant.id, { name: "chart.png", extension: "png", bytes: Buffer.from("png"), mimeType: "image/png", text: "[Generated]", notes: "Generated" });
    store.saveReply("alice", chat.id, turn.assistant.id, "Done", "complete");
    // Moved within the folder: shown as missing, refused with a clear message, then relinked by its hash.
    const original = stored(db, kept.id).storagePath;
    mkdirSync(store.media.absolute("alice@example.test/sorted"), { recursive: true });
    renameSync(store.media.absolute(original), store.media.absolute("alice@example.test/sorted/renamed.txt"));
    assert.equal(store.attachments("alice", chat.id).find(file => file.id === kept.id)?.missing, true);
    assert.throws(() => uploads.originalSize(kept.id), /missing from the media folder/);
    assert.deepEqual(await store.media.rescan("bob"), { checked: 0, missing: 0, relinked: 0 }, "Another account's rescan never touches these files");
    assert.deepEqual(await store.media.rescan("alice"), { checked: 2, missing: 0, relinked: 1 });
    assert.equal(stored(db, kept.id).storagePath, "alice@example.test/sorted/renamed.txt");
    assert.equal(store.attachments("alice", chat.id).find(file => file.id === kept.id)?.missing, undefined);
    rmSync(store.media.absolute("alice@example.test/sorted/renamed.txt"));
    assert.deepEqual(await store.media.rescan("alice"), { checked: 2, missing: 1, relinked: 0 }, "A deleted file stays missing");
    // An identical copy among the recovered files at the top of the folder is never linked to a chat.
    mkdirSync(path.join(store.media.root, RECOVERED), { recursive: true });
    writeFileSync(path.join(store.media.root, RECOVERED, "plan.txt"), "plan");
    assert.deepEqual(await store.media.rescan("alice"), { checked: 2, missing: 1, relinked: 0 }, "Recovered files are never linked to a chat");
    writeFileSync(store.media.absolute("alice@example.test/sorted/renamed.txt"), "plan");
    const chart = store.attachments("alice", chat.id).find(file => file.name === "chart.png")!;
    const folder = path.posix.dirname(stored(db, chart.id).storagePath);
    store.deleteChat("alice", chat.id);
    const day = mediaDay(chat.createdAt);
    assert.equal(existsSync(store.media.absolute(folder)), false);
    assert.equal(read(store, `alice@example.test/Deleted chats/${day} =SUM(A1) trip/chart.png`), "png");
    assert.equal(read(store, "alice@example.test/sorted/renamed.txt"), "plan", "Files elsewhere in the folder stay where they are");
    assert.equal(readFileSync(path.join(store.media.root, RECOVERED, "plan.txt"), "utf8"), "plan");
    assert.equal((db.prepare("SELECT count(*) n FROM app_media_deleted").get() as { n: number }).n, 2);
    store.media.writeIndex();
    const csv = readFileSync(path.join(store.media.root, "index.csv"), "utf8");
    assert.match(csv, /alice@example\.test,'=SUM\(A1\) trip,\d{4}-\d\d-\d\d,Deleted chat,Generated,chart\.png,image\/png,3,/, "Formula-like titles are neutralised");
    assert.match(csv, /Deleted chat,Uploaded,plan\.txt,text\/plain,4,[^,]+,alice@example\.test\/sorted\/renamed\.txt,/);
    assert.match(readFileSync(path.join(store.media.root, "index.html"), "utf8"), /=SUM\(A1\) trip <em>\(deleted chat\)<\/em>/);
    assert.equal(csv.includes(RECOVERED), false, "The index lists only files with a chat record");
  } finally { db.close(); }
});
test("originals saved in the database before the media folder are written out, verified and cleared", () => {
  const { db, store, uploads, chat } = fixture();
  try {
    const now = Date.now();
    db.prepare("INSERT INTO app_file(id,chatId,messageId,name,size,characters,notes,text,bytes,createdAt,mimeType) VALUES ('inline',?,NULL,'old.csv',5,0,'','',?,?,'text/csv')").run(chat.id, Buffer.from("a,b\n1"), now);
    db.prepare("INSERT INTO app_file(id,chatId,messageId,name,size,characters,notes,text,bytes,createdAt,mimeType) VALUES ('chunked',?,NULL,'old.csv',6,0,'','',x'',?,'text/csv')").run(chat.id, now + 1);
    db.prepare("INSERT INTO app_file_job(fileId,actorId,subjectId,sessionId,extension,status,stage,completeUpload,createdAt,updatedAt) VALUES ('chunked','alice','alice','alice-session','csv','ready','Ready',1,?,?)").run(now, now);
    db.prepare("INSERT INTO app_file_chunk VALUES ('chunked',0,?),('chunked',1,?)").run(Buffer.from("abc"), Buffer.from("def"));
    assert.equal(Buffer.concat([...uploads.rawChunks("chunked")]).toString(), "abcdef", "Unmigrated files still read from the database");
    assert.equal(Buffer.concat([...uploads.rangeChunks("chunked", 2, 3)]).toString(), "cd");
    for (const id of ["inline", "chunked"]) assert.equal(store.exportLegacy(id)?.id, id);
    assert.equal(store.exportLegacy("inline"), null, "Already written out");
    const inline = stored(db, "inline"), chunked = stored(db, "chunked");
    assert.deepEqual([inline.inline, inline.chunks, chunked.inline, chunked.chunks], [0, 0, 0, 0]);
    assert.equal(inline.storagePath, `alice@example.test/${mediaDay(chat.createdAt)} New chat/old.csv`);
    assert.equal(chunked.storagePath, `alice@example.test/${mediaDay(chat.createdAt)} New chat/old (2).csv`);
    assert.equal(read(store, chunked.storagePath), "abcdef");
    assert.equal(chunked.contentHash, sha("abcdef"));
    assert.equal(Buffer.concat([...uploads.rangeChunks("chunked", 2, 3)]).toString(), "cd");
    // Deleting a chat writes out any original still in the database first, so its file is kept too.
    const other = store.createChat("alice");
    db.prepare("INSERT INTO app_file(id,chatId,messageId,name,size,characters,notes,text,bytes,createdAt,mimeType) VALUES ('legacy-deleted',?,NULL,'keep.txt',4,0,'','',?,?,'text/plain')").run(other.id, Buffer.from("keep"), now);
    store.deleteChat("alice", other.id);
    assert.equal(read(store, `alice@example.test/Deleted chats/${mediaDay(other.createdAt)} New chat (2)/keep.txt`), "keep");
  } finally { db.close(); }
});
test("image-tool pictures are read from the tool result, named from the prompt, and attached again only for the next turn", async () => {
  const { db, store, uploads, own, chat } = fixture();
  try {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#3a6" } }).png().toBuffer();
    const data = png.toString("base64");
    const found = resultImages({ contents: [{ type: "text", text: "Done" }, { type: "image", data, mimeType: "image/png" }], binaryResultsForLlm: [{ type: "image", data, mimeType: "image/png" }, { type: "image", data: "AAAA", mimeType: "image/svg+xml" }] });
    assert.equal(found.length, 1, "The same picture in both lists counts once; other formats are ignored");
    assert.deepEqual(found[0].bytes, png);
    assert.equal(imageFileName("Create a photo of a cow in Paris, Eiffel Tower behind", 1, false), "cow-in-paris-eiffel-tower.png");
    assert.equal(imageFileName("Now make the cow purple. Keep everything else the same.", 1, true), "cow-purple-edited.png");
    assert.equal(imageFileName("Make the cow purple", 2, true, "image/webp"), "cow-purple-edited-2.webp");
    assert.equal(imageFileName("!!!", 1, false), "image.png");
    const turn = store.beginTurn("alice", chat.id, "Draw a cow in Paris", "m", []);
    const saved = uploads.storeGenerated(own, chat.id, turn.assistant.id, { name: "cow-in-paris.png", extension: "png", bytes: png, mimeType: "image/png", text: "[Generated image]", notes: "Made with Copilot image generation.", stage: IMAGE_STAGE });
    uploads.storeGenerated(own, chat.id, turn.assistant.id, { name: "chart.png", extension: "png", bytes: png, mimeType: "image/png", text: "[Generated]", notes: "Generated" });
    store.saveReply("alice", chat.id, turn.assistant.id, "Here it is.", "complete");
    const attachment = store.attachments("alice", chat.id).find(file => file.id === saved.id)!;
    assert.equal(attachment.preview, "image");
    assert.match(generatedFileSummary(attachment), /made with image_generation/);
    const model = { capabilities: { supports: { vision: true }, limits: { vision: { max_prompt_images: 5, max_prompt_image_size: 3_000_000, supported_media_types: ["image/png", "image/jpeg"] } } } } as never;
    const again = await previousImages(store, "alice", chat.id, turn.assistant.id, model, 2);
    assert.deepEqual(again.map(image => image.displayName), ["cow-in-paris.png"], "Only the image tool's pictures are attached again, not code-runner charts");
    assert.equal(Buffer.from(again[0].data, "base64").equals(png), true);
    assert.deepEqual(await previousImages(store, "alice", chat.id, turn.user.id, model, 2), [], "Only the reply just before the new message counts");
    assert.deepEqual(await previousImages(store, "alice", chat.id, turn.assistant.id, { capabilities: { supports: { vision: false }, limits: {} } } as never, 2), []);
    const tiny = { capabilities: { supports: { vision: true }, limits: { vision: { max_prompt_images: 5, max_prompt_image_size: 10, supported_media_types: ["image/jpeg"] } } } } as never;
    assert.deepEqual(await previousImages(store, "alice", chat.id, turn.assistant.id, tiny, 2), [], "An image that can't fit the model's limits is left out, not sent oversized");
  } finally { db.close(); }
});

/** Uploads `bytes` as `name` and waits for its processing to finish. */
async function processed(uploads: UploadStore, own: ReturnType<typeof fixture>["own"], chatId: string, name: string, bytes: Buffer) {
  const id = uploads.create(own, chatId, name, name.split(".").at(-1)!, bytes.length);
  uploads.append(id, 0, bytes); uploads.enqueue(id);
  for (let count = 0; count < 600 && ["queued", "processing"].includes(uploads.job(id)!.status); count++) await delay(50);
  return id;
}
const wholeText = (db: Database.Database, id: string) => {
  let full = "", cursor: number | null = 0;
  do { const page = fileTextPage(db, id, cursor); full += page.text; cursor = page.nextCursor; } while (cursor !== null);
  return full;
};
const page = `<!doctype html><html><head><title>Saved &amp; offline</title><script>stealCookies("ZIPSCRIPT_SECRET")</script><style>.x{}</style></head>
<body><nav><a href="/menu">Menu</a></nav><main><h1>Field notes</h1><p>The HTML_BODY_5521 paragraph, with <a href="https://example.org/paper.pdf">the paper</a>
and <a href="chapter2.html">chapter two</a> and <a href="javascript:void(0)">nothing</a>.</p><!-- COMMENT_HIDDEN --></main></body></html>`;

test("HTML uploads: readable text, title and links; scripts, styles, comments and navigation are dropped; legacy encodings decode", { timeout: 45_000 }, async () => {
  const { db, store, uploads, own, chat } = fixture();
  const queue = new FileJobQueue(store);
  try {
    queue.start();
    const id = await processed(uploads, own, chat.id, "notes.html", Buffer.from(page));
    assert.equal(uploads.job(id)?.status, "ready", uploads.job(id)?.error ?? "");
    const text = wholeText(db, id);
    assert.match(text, /^Title: Saved & offline/);
    assert.match(text, /HTML_BODY_5521/);
    assert.match(text, /Links \(2\):\n- the paper: https:\/\/example\.org\/paper\.pdf\n- chapter two: chapter2\.html/);
    for (const hidden of ["ZIPSCRIPT_SECRET", "COMMENT_HIDDEN", "Menu", "javascript"]) assert.equal(text.includes(hidden), false, hidden);
    assert.match(store.attachments("alice", chat.id).find(file => file.id === id)!.notes, /Scripts aren't run/);
    // Windows-1252 bytes without a declared charset, as old saved pages often are.
    const legacy = await processed(uploads, own, chat.id, "old.htm", Buffer.concat([Buffer.from("<p>Caf"), Buffer.from([0xe9]), Buffer.from(" au lait</p>")]));
    assert.match(wholeText(db, legacy), /Café au lait/);
  } finally { await queue.stop(); db.close(); }
});

test("ZIP uploads: each supported file inside is read as if uploaded separately; unsafe, linked, nested and program entries aren't, and the list says why", { timeout: 90_000 }, async () => {
  const { db, store, uploads, own, chat } = fixture();
  const queue = new FileJobQueue(store);
  try {
    const zip = new JSZip();
    zip.file("docs/notes.md", "# Notes\nZIP_NOTES_7731 markdown.");
    zip.file("site/page.html", page);
    zip.file("report.pdf", pdf("ZIP PDF 4412"));
    zip.file("letter.docx", await docx("ZIP DOCX 9921"));
    zip.file("sheet.xlsx", await xlsx());
    zip.file("pics/blue.png", await sharp({ create: { width: 30, height: 20, channels: 3, background: "blue" } }).png().toBuffer());
    zip.file("pics/red.jpg", await sharp({ create: { width: 20, height: 30, channels: 3, background: "red" } }).jpeg().toBuffer());
    const inner = new JSZip(); inner.file("deep.txt", "INNER_NOT_READ");
    zip.file("inner.zip", await inner.generateAsync({ type: "nodebuffer" }));
    zip.file("bin/tool.exe", "MZ fake program");
    zip.file("../escape.txt", "ESCAPE_NOT_READ");
    zip.file("link-to-secret", "/etc/passwd", { unixPermissions: 0o120777 });
    zip.file("__MACOSX/._notes.md", "resource fork");
    zip.file("empty.txt", "");
    zip.file("binary.txt", Buffer.from([0, 1, 2, 3, 4, 5]));
    zip.file("model.weights", "unsupported type");
    const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", platform: "UNIX" });
    const processing = path.resolve(process.env.MODEL_CHAT_DATA_DIR || ".local", "processing");
    const jobFolders = () => existsSync(processing) ? readdirSync(processing).filter(name => name.startsWith("job-")) : [];
    const before = jobFolders();
    queue.start();
    const id = await processed(uploads, own, chat.id, "bundle.zip", bytes);
    assert.equal(uploads.job(id)?.status, "ready", uploads.job(id)?.error ?? "");
    const file = store.attachments("alice", chat.id).find(item => item.id === id)!;
    assert.equal(file.mimeType, "application/zip");
    assert.match(file.notes, /^ZIP archive: 7 of 15 files read \(including 2 images\), each as if uploaded separately\. 8 not read/);
    const text = wholeText(db, id);
    assert.match(text, /^ZIP archive with 15 files: 7 read, 8 not read\./);
    for (const [name, why] of [["bin/tool.exe", "a program or script"], ["inner.zip", "an archive inside the archive"], ["../escape.txt", "unsafe path"],
      ["link-to-secret", "a link"], ["__MACOSX/._notes.md", "system file"], ["empty.txt", "empty"], ["binary.txt", "binary control data"], ["model.weights", "doesn't read"]]) {
      assert.match(text, new RegExp(`- ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\([^)]*\\): [^\\n]*${why}`), name);
    }
    for (const found of ["ZIP_NOTES_7731", "ZIP PDF 4412", "ZIP DOCX 9921", "A1=Revenue", "HTML_BODY_5521", "===== site/page.html =====", "===== pics/blue.png ====="]) assert.ok(text.includes(found), found);
    for (const hidden of ["INNER_NOT_READ", "ESCAPE_NOT_READ", "ZIPSCRIPT_SECRET", "/etc/passwd"]) assert.equal(text.includes(hidden), false, hidden);
    // Images inside become images for vision models, named after their place in the archive.
    const images = store.contextImages("alice", chat.id, [id]);
    assert.deepEqual(images.map(image => [image.name, image.mimeType]), [["bundle.zip › pics/blue.png", "image/jpeg"], ["bundle.zip › pics/red.jpg", "image/jpeg"]]);
    assert.deepEqual(store.imageSources("alice", chat.id, [id]).map(source => source.name), ["bundle.zip › pics/blue.png", "bundle.zip › pics/red.jpg"]);
    // The model's excerpt always starts with the contents list.
    const excerpt = fileContextExcerpt(db, id, "ZIP DOCX 9921", 6000);
    assert.match(excerpt, /^ZIP archive with 15 files/); assert.match(excerpt, /ZIP DOCX 9921/);
    assert.ok(Buffer.byteLength(JSON.stringify(excerpt)) <= 6000);
    // One original, the ZIP itself; nothing expanded is left behind.
    assert.deepEqual(Buffer.concat([...uploads.rawChunks(id)]), bytes);
    assert.equal((db.prepare("SELECT count(*) n FROM app_file WHERE chatId=?").get(chat.id) as { n: number }).n, 1);
    // The job's folder is removed just after it is marked ready.
    for (let count = 0; count < 100 && jobFolders().some(name => !before.includes(name)); count++) await delay(50);
    assert.deepEqual(jobFolders().filter(name => !before.includes(name)), []);
  } finally { await queue.stop(); db.close(); }
});

test("ZIP uploads: entries larger than they claim, too much expanded data and damaged archives stop safely", { timeout: 45_000 }, async () => {
  const { db, store, uploads, own, chat } = fixture();
  const queue = new FileJobQueue(store);
  const limit = ZIP_LIMITS.bytes;
  try {
    queue.start();
    // An entry whose data expands past its declared size (a ZIP bomb's trick) is stopped at the declared size.
    const liar = new JSZip(); liar.file("big.txt", "A".repeat(100_000)); liar.file("small.txt", "SMALL_OK");
    const lying = await liar.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    for (const [signature, offset] of [[0x02014b50, 24], [0x04034b50, 22]]) {
      const at = lying.indexOf(Buffer.from(new Uint32Array([signature]).buffer));
      lying.writeUInt32LE(10, at + offset);
    }
    const lied = await processed(uploads, own, chat.id, "liar.zip", lying);
    assert.equal(uploads.job(lied)?.status, "ready", uploads.job(lied)?.error ?? "");
    const lieText = wholeText(db, lied);
    assert.match(lieText, /Not read:\n- big\.txt \(1 KB\): /);
    assert.match(lieText, /SMALL_OK/);
    // More expanded data than the per-ZIP limit: what fits is read, the rest is listed as over the limit.
    ZIP_LIMITS.bytes = 150;
    const two = new JSZip(); two.file("one.txt", "FIRST ".repeat(20)); two.file("two.txt", "SECOND ".repeat(20));
    const capped = await processed(uploads, own, chat.id, "capped.zip", await two.generateAsync({ type: "nodebuffer" }));
    ZIP_LIMITS.bytes = limit;
    const capText = wholeText(db, capped);
    assert.match(capText, /FIRST/); assert.doesNotMatch(capText, /SECOND SECOND/);
    assert.match(capText, /- two\.txt \(1 KB\): over the limit of 1 KB expanded per ZIP/);
    // Not a ZIP at all.
    const broken = await processed(uploads, own, chat.id, "broken.zip", Buffer.from("PK\u0003\u0004 not really a zip"));
    assert.equal(uploads.job(broken)?.status, "failed");
    assert.match(uploads.job(broken)?.error ?? "", /isn't a valid ZIP archive/);
  } finally { ZIP_LIMITS.bytes = limit; await queue.stop(); db.close(); }
});

test("the startup sweep removes processing folders no running process owns, and keeps every other one", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "model-chat-sweep-"));
  const ended = spawnSync(process.execPath, ["-e", ""]).pid!;
  const alive = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    const folder = (name: string, owner?: number, old = true) => {
      const directory = path.join(root, name);
      mkdirSync(directory);
      writeFileSync(path.join(directory, "original.jpg"), "x");
      if (owner !== undefined) writeFileSync(path.join(directory, ".owner"), JSON.stringify({ pid: owner }));
      if (old) utimesSync(directory, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    };
    folder("job-ended", ended);
    folder("media-other-process", alive.pid!);
    folder("read-legacy");
    folder("job-just-made", undefined, false);
    folder("job-this-process-finished", process.pid);
    folder("not-a-work-folder");
    assert.deepEqual(sweepWorkFolders(root).sort(), ["job-ended", "job-this-process-finished", "read-legacy"]);
    assert.deepEqual(readdirSync(root).sort(), ["job-just-made", "media-other-process", "not-a-work-folder"]);
    // A folder this process is working in is kept until its work removes it.
    const working = await makeWorkFolder("job-");
    assert.equal(sweepWorkFolders().includes(path.basename(working)), false);
    assert.ok(existsSync(working));
    await removeWorkFolder(working);
    assert.equal(existsSync(working), false);
  } finally { alive.kill(); await rm(root, { recursive: true, force: true }); }
});

test("a selection started again with the same batch id finds its files, however late, and only in the workspace that started them", () => {
  const { db, store, access, uploads, own, chat } = fixture();
  try {
    const batch = "9b0d6c1e-6f3a-4a52-9d0c-6c3a52c1f001";
    const first = uploads.create(own, chat.id, "IMG_0001.jpg", "jpg", 10, { id: batch, index: 0 });
    const third = uploads.create(own, chat.id, "IMG_0003.jpg", "jpg", 10, { id: batch, index: 2 });
    uploads.create(own, chat.id, "other.jpg", "jpg", 10);
    assert.deepEqual([...uploads.batchFiles(own, chat.id, batch)].sort(), [[0, first], [2, third]]);
    assert.equal(uploads.batchFiles(own, store.createChat("alice").id, batch).size, 0, "Another chat");
    assert.equal(uploads.batchFiles(access.resolve("bob", "bob-session"), chat.id, batch).size, 0, "Another account");
    store.deleteFile("alice", chat.id, first);
    assert.deepEqual([...uploads.batchFiles(own, chat.id, batch)], [[2, third]], "A removed file isn't handed back");
  } finally { db.close(); }
});
