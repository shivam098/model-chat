import { createHash, randomUUID, type Hash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, createReadStream, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { AppError } from "./errors";

/**
 * The media folder holds the only copy of every original file, uploaded or generated:
 * <account email>/<YYYY-MM-DD> <chat title>/<file>. The database keeps each file's path (relative to the folder) and SHA-256;
 * derived data (extracted text, analysis images, video frames) stays in the database. Deleted chats keep their files under
 * <account email>/Deleted chats/. If a file is moved, renamed or deleted in the folder, the app shows it as missing, and a
 * rescan finds moved files again by their hash.
 */
export const MEDIA_MISSING = "This file is missing from the media folder. Put it back where it was, or choose Rescan media folder if you moved it.";
const READ_BYTES = 4 * 1024 * 1024;
const INCOMING = ".incoming";
const DELETED = "Deleted chats";
/**
 * Files found with no chat or account record (for example left by processing a restart interrupted), kept at the top of the media
 * folder for the owner to look at or delete. Account folders are named after an email, so none can have this name. Rescans never
 * link a file to anything in it.
 */
export const RECOVERED = "Recovered files";
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

export function installMediaSchema(db: Database.Database) {
  const fileColumns = (db.pragma("table_info(app_file)") as { name: string }[]).map(column => column.name);
  if (!fileColumns.includes("storagePath")) db.exec("ALTER TABLE app_file ADD COLUMN storagePath TEXT");
  if (!fileColumns.includes("contentHash")) db.exec("ALTER TABLE app_file ADD COLUMN contentHash TEXT");
  const chatColumns = (db.pragma("table_info(app_chat)") as { name: string }[]).map(column => column.name);
  if (!chatColumns.includes("mediaFolder")) db.exec("ALTER TABLE app_chat ADD COLUMN mediaFolder TEXT");
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS app_file_storage ON app_file(storagePath COLLATE NOCASE) WHERE storagePath IS NOT NULL;
    CREATE TABLE IF NOT EXISTS app_upload_part (
      fileId TEXT NOT NULL REFERENCES app_file(id) ON DELETE CASCADE,
      position INTEGER NOT NULL, start INTEGER NOT NULL, size INTEGER NOT NULL, PRIMARY KEY(fileId,position)
    );
    CREATE TABLE IF NOT EXISTS app_media_deleted (
      fileId TEXT PRIMARY KEY, userId TEXT NOT NULL, account TEXT NOT NULL, chatId TEXT NOT NULL, chatTitle TEXT NOT NULL,
      chatCreatedAt INTEGER NOT NULL, source TEXT NOT NULL, name TEXT NOT NULL, mimeType TEXT NOT NULL, size INTEGER NOT NULL,
      contentHash TEXT, storagePath TEXT NOT NULL, createdAt INTEGER NOT NULL, deletedAt INTEGER NOT NULL
    );
  `);
}

const missing = () => new AppError(410, MEDIA_MISSING, undefined, "media_missing");
const errorCode = (error: unknown) => error instanceof Error && "code" in error ? String(error.code) : error instanceof Error ? error.name : "Unknown";
const pad = (value: number) => String(value).padStart(2, "0");
export function mediaDay(ms: number) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
/** A name Windows, macOS and Linux all accept for a folder or file: no reserved characters, names or trailing dots. */
export function mediaSegment(text: string, max: number, fallback: string) {
  let value = text.normalize("NFC").replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, " ").replace(/\s+/g, " ").trim();
  value = [...value].slice(0, max).join("").replace(/[. ]+$/u, "").trim();
  if (!value || /^\.+$/.test(value)) value = fallback;
  return RESERVED.test(value) ? `_${value}` : value;
}
function fileParts(name: string) {
  const clean = mediaSegment(name, 200, "file");
  const match = /(\.[\p{L}\p{N}]{1,10})$/u.exec(clean);
  const extension = match ? match[1] : "";
  return { stem: mediaSegment(match ? clean.slice(0, -extension.length) : clean, 90, "file"), extension };
}
function writeAll(fd: number, bytes: Buffer, position: number | null = null) {
  for (let offset = 0; offset < bytes.length;) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset, position === null ? null : position + offset);
    offset += written;
  }
}
export function hashFileSync(file: string) {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(READ_BYTES);
    for (let read; (read = readSync(fd, buffer, 0, buffer.length, null));) hash.update(buffer.subarray(0, read));
  } finally { closeSync(fd); }
  return hash.digest("hex");
}
async function hashFile(file: string) {
  const hash = createHash("sha256");
  for await (const part of createReadStream(file, { highWaterMark: READ_BYTES })) hash.update(part as Buffer);
  return hash.digest("hex");
}
function moveFile(from: string, to: string) {
  try { renameSync(from, to); }
  catch (error) {
    if (errorCode(error) !== "EXDEV") throw error;
    copyFileSync(from, to);
    unlinkSync(from);
  }
}
const csvCell = (value: string | number) => {
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const html = (value: string | number) => String(value).replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${(bytes / 1024 ** 3).toFixed(2)} GB`;

interface ChatRow { id: string; userId: string; title: string; createdAt: number; mediaFolder: string | null; email: string }
interface IndexRow { account: string; chat: string; chatDate: string; deleted: boolean; source: string; name: string; type: string; size: number; added: number; path: string; sha256: string; present: boolean }

const temporaryRoots = new Set<string>();
const temporaryRootByDatabase = new WeakMap<Database.Database, string>();
let cleanupRegistered = false;
/** A throwaway media folder for an in-memory database (tests), shared by every store on it and removed when the process exits. */
export function temporaryMediaRoot(db: Database.Database) {
  const existing = temporaryRootByDatabase.get(db);
  if (existing) return existing;
  const root = path.join(os.tmpdir(), `model-chat-media-${randomUUID()}`);
  temporaryRootByDatabase.set(db, root);
  temporaryRoots.add(root);
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.once("exit", () => { for (const folder of temporaryRoots) rmSync(folder, { recursive: true, force: true }); });
  }
  return root;
}

export class MediaStore {
  private indexTimer?: ReturnType<typeof setTimeout>;
  private uploadHashes = new Map<string, Hash>();
  private rescanning = false;
  readonly root: string;
  constructor(private db: Database.Database, root: string) { this.root = path.resolve(root); }

  absolute(relative: string) {
    const full = path.resolve(this.root, ...relative.split("/"));
    if (!full.startsWith(this.root + path.sep)) throw new AppError(500, "A stored media path points outside the media folder.");
    return full;
  }
  private relative(full: string) { return path.relative(this.root, full).split(path.sep).join("/"); }
  exists(relative: string) {
    try { return statSync(this.absolute(relative)).isFile(); } catch { return false; }
  }
  size(relative: string) {
    let info;
    try { info = statSync(this.absolute(relative)); } catch { throw missing(); }
    if (!info.isFile()) throw missing();
    return info.size;
  }
  /** Reads bytes start..end (inclusive) of a stored original; a file missing from the folder is a clear 410. */
  *read(relative: string, start = 0, end = Number.MAX_SAFE_INTEGER) {
    let fd: number;
    try { fd = openSync(this.absolute(relative), "r"); }
    catch (error) { if (error instanceof AppError) throw error; throw missing(); }
    try {
      for (let position = start; position <= end;) {
        const length = Math.min(READ_BYTES, end - position + 1);
        const chunk = Buffer.allocUnsafe(length);
        const read = readSync(fd, chunk, 0, length, position);
        if (!read) break;
        yield read < length ? chunk.subarray(0, read) : chunk;
        position += read;
      }
    } finally { closeSync(fd); }
  }
  remove(relative: string) {
    try { rmSync(this.absolute(relative), { force: true }); }
    catch (error) { console.error("[model-chat] Media file not removed:", errorCode(error)); }
  }

  private emailExpression?: string;
  /** The account's email names its folder (test databases without one use the account ID). */
  account() {
    return this.emailExpression ??= (this.db.pragma("table_info(user)") as { name: string }[]).some(column => column.name === "email") ? "u.email" : "u.id";
  }
  private chatRow(chatId: string) {
    return this.db.prepare(`SELECT c.id,c.userId,c.title,c.createdAt,c.mediaFolder,${this.account()} email FROM app_chat c JOIN user u ON u.id=c.userId WHERE c.id=?`).get(chatId) as ChatRow | undefined;
  }
  private wanted(row: ChatRow) {
    return `${mediaSegment(row.email, 64, "account")}/${mediaDay(row.createdAt)} ${mediaSegment(row.title, 50, "Untitled chat")}`;
  }
  private folderTaken(folder: string, chatId: string) {
    return existsSync(this.absolute(folder)) || Boolean(this.db.prepare("SELECT 1 FROM app_chat WHERE mediaFolder=? COLLATE NOCASE AND id<>?").get(folder, chatId));
  }
  private uniqueFolder(base: string, chatId: string) {
    for (let copy = 1; copy < 10_000; copy++) {
      const folder = copy === 1 ? base : `${base} (${copy})`;
      if (!this.folderTaken(folder, chatId)) return folder;
    }
    throw new AppError(500, "Could not choose a folder name in the media folder.");
  }
  /** The chat's folder (made on first use), renamed first if the chat's title changed since. */
  chatFolder(chatId: string) {
    this.syncChat(chatId);
    const row = this.chatRow(chatId);
    if (!row) throw new AppError(404, "Chat not found.");
    let folder = row.mediaFolder;
    if (!folder) {
      folder = this.uniqueFolder(this.wanted(row), chatId);
      this.db.prepare("UPDATE app_chat SET mediaFolder=? WHERE id=?").run(folder, chatId);
    }
    mkdirSync(this.absolute(folder), { recursive: true });
    return folder;
  }
  /** Keeps a chat's folder name in step with its title. If Windows refuses (a file in it is open), the next change tries again. */
  syncChat(chatId: string) {
    if (!this.db.open) return;
    try {
      const row = this.chatRow(chatId);
      if (!row?.mediaFolder) return;
      const current = row.mediaFolder, wanted = this.wanted(row);
      if (current === wanted || (current.toLowerCase().startsWith(`${wanted.toLowerCase()} (`) && /^ \(\d+\)$/.test(current.slice(wanted.length)))) return;
      const target = current.toLowerCase() === wanted.toLowerCase() ? wanted : this.uniqueFolder(wanted, chatId);
      const from = this.absolute(current);
      const present = existsSync(from);
      if (present) {
        mkdirSync(path.dirname(this.absolute(target)), { recursive: true });
        renameSync(from, this.absolute(target));
      }
      const files = this.db.prepare("SELECT id,storagePath FROM app_file WHERE chatId=? AND storagePath IS NOT NULL").all(chatId) as { id: string; storagePath: string }[];
      try {
        this.db.transaction(() => {
          this.db.prepare("UPDATE app_chat SET mediaFolder=? WHERE id=?").run(target, chatId);
          // Files that were in the old folder move with it; a folder already gone leaves its files for a rescan to find.
          if (present) for (const file of files) {
            if (file.storagePath.startsWith(`${current}/`)) this.db.prepare("UPDATE app_file SET storagePath=? WHERE id=?").run(target + file.storagePath.slice(current.length), file.id);
          }
        })();
      } catch (error) {
        if (present) renameSync(this.absolute(target), from);
        throw error;
      }
      this.scheduleIndex();
    } catch (error) { console.error("[model-chat] Media folder rename deferred:", errorCode(error)); }
  }
  /** Moves a chat's folder to <account>/Deleted chats/ before the chat is deleted. Returns the move, or null if nothing moved. */
  moveToDeleted(chatId: string) {
    try {
      const row = this.chatRow(chatId);
      if (!row?.mediaFolder || !existsSync(this.absolute(row.mediaFolder))) return null;
      const [account, ...rest] = row.mediaFolder.split("/");
      const base = `${account}/${DELETED}/${rest.join("/")}`;
      let to = base;
      for (let copy = 2; existsSync(this.absolute(to)) || this.db.prepare("SELECT 1 FROM app_media_deleted WHERE storagePath LIKE ? ESCAPE '\\'").get(`${to.replace(/[\\%_]/g, "\\$&")}/%`); copy++) to = `${base} (${copy})`;
      mkdirSync(path.dirname(this.absolute(to)), { recursive: true });
      renameSync(this.absolute(row.mediaFolder), this.absolute(to));
      return { from: row.mediaFolder, to };
    } catch (error) {
      console.error("[model-chat] Deleted chat's media folder not moved:", errorCode(error));
      return null;
    }
  }
  undoMove(move: { from: string; to: string }) {
    try { renameSync(this.absolute(move.to), this.absolute(move.from)); }
    catch (error) { console.error("[model-chat] Media folder move not undone:", errorCode(error)); }
  }

  private incoming() {
    const folder = path.join(this.root, INCOMING);
    if (!existsSync(folder)) {
      mkdirSync(folder, { recursive: true });
      // Uploads in progress and half-written files live here; hidden in Explorer so the folder shows only finished files.
      if (process.platform === "win32") spawnSync("attrib", ["+h", folder], { windowsHide: true, stdio: "ignore" });
    }
    return folder;
  }
  pathUsed(relative: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM app_file WHERE storagePath=? COLLATE NOCASE UNION ALL SELECT 1 FROM app_media_deleted WHERE storagePath=? COLLATE NOCASE LIMIT 1").get(relative, relative));
  }
  /** Writes bytes to a temporary file in the media folder (same volume, so placing it is a rename), flushed to disk and hashed. */
  writeTemp(parts: Iterable<Buffer>) {
    const file = path.join(this.incoming(), `${randomUUID()}.part`);
    const hash = createHash("sha256");
    let total = 0;
    const fd = openSync(file, "wx", 0o600);
    try {
      for (const part of parts) { writeAll(fd, part); hash.update(part); total += part.length; }
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      rmSync(file, { force: true });
      throw error;
    }
    closeSync(fd);
    return { file, sha256: hash.digest("hex"), size: total };
  }
  /**
   * Moves a finished file into a chat folder under its own name, or "name (2).ext" if that's taken on disk or by another record.
   * `reuse` lists paths this file replaces (a later run's output with the same name), which it may overwrite.
   */
  placeFile(folder: string, name: string, source: string, reuse: string[] = []) {
    const { stem, extension } = fileParts(name);
    mkdirSync(this.absolute(folder), { recursive: true });
    const replaceable = new Set(reuse.map(item => item.toLowerCase()));
    for (let copy = 1; copy < 10_000; copy++) {
      const relative = `${folder}/${copy === 1 ? stem : `${stem} (${copy})`}${extension}`;
      const replaces = replaceable.has(relative.toLowerCase());
      if (!replaces && (existsSync(this.absolute(relative)) || this.pathUsed(relative))) continue;
      try { moveFile(source, this.absolute(relative)); return relative; }
      catch (error) { if (!replaces) throw error; }
    }
    throw new AppError(500, "Could not choose a file name in the media folder.");
  }
  /** Saves bytes as a new original in a chat's folder. */
  save(chatId: string, name: string, bytes: Buffer, reuse: string[] = []) {
    const temp = this.writeTemp([bytes]);
    try { return { path: this.placeFile(this.chatFolder(chatId), name, temp.file, reuse), sha256: temp.sha256, size: temp.size }; }
    catch (error) { rmSync(temp.file, { force: true }); throw error; }
  }

  /** Uploads arrive in parts straight into a file in the media folder; only a complete upload moves into the chat's folder. */
  uploadPath(fileId: string) { return path.join(this.root, INCOMING, `${fileId}.upload`); }
  beginUpload(fileId: string) {
    this.incoming();
    writeFileSync(this.uploadPath(fileId), Buffer.alloc(0), { flag: "wx", mode: 0o600 });
    this.uploadHashes.set(fileId, createHash("sha256"));
  }
  writePart(fileId: string, start: number, bytes: Buffer) {
    let fd: number;
    try { fd = openSync(this.uploadPath(fileId), "r+"); } catch { throw new AppError(409, "This upload is no longer active."); }
    try { writeAll(fd, bytes, start); } finally { closeSync(fd); }
  }
  /** Called once a part is recorded, so the hash covers exactly the recorded bytes. */
  hashPart(fileId: string, bytes: Buffer) { this.uploadHashes.get(fileId)?.update(bytes); }
  readPart(fileId: string, start: number, length: number) {
    const fd = openSync(this.uploadPath(fileId), "r");
    try {
      const bytes = Buffer.alloc(length);
      const read = readSync(fd, bytes, 0, length, start);
      return bytes.subarray(0, read);
    } finally { closeSync(fd); }
  }
  finishUpload(fileId: string, chatId: string, name: string, total: number) {
    const file = this.uploadPath(fileId);
    const fd = openSync(file, "r+");
    try { ftruncateSync(fd, total); fsyncSync(fd); } finally { closeSync(fd); }
    const running = this.uploadHashes.get(fileId);
    this.uploadHashes.delete(fileId);
    const sha256 = running ? running.digest("hex") : hashFileSync(file);
    return { path: this.placeFile(this.chatFolder(chatId), name, file), sha256 };
  }
  /** Puts a placed upload back if recording it failed, so a retry of the completion finds it. */
  unplaceUpload(fileId: string, relative: string) {
    try { renameSync(this.absolute(relative), this.uploadPath(fileId)); }
    catch (error) { console.error("[model-chat] Upload not returned to its part file:", errorCode(error)); }
  }
  dropUpload(fileId: string) {
    this.uploadHashes.delete(fileId);
    try { rmSync(this.uploadPath(fileId), { force: true }); } catch { /* Already gone. */ }
  }
  /** At startup: removes temporary files from interrupted writes and part files of uploads that no longer exist. */
  sweepIncoming() {
    const folder = path.join(this.root, INCOMING);
    if (!existsSync(folder)) return;
    for (const entry of readdirSync(folder)) {
      const upload = /^([0-9a-f-]{36})\.upload$/i.exec(entry);
      const keep = upload && this.db.prepare("SELECT 1 FROM app_file_job WHERE fileId=? AND completeUpload=0").get(upload[1]);
      if (!keep) rmSync(path.join(folder, entry), { force: true });
    }
  }

  scheduleIndex(delay = 1500) {
    if (this.indexTimer) return;
    this.indexTimer = setTimeout(() => {
      this.indexTimer = undefined;
      if (!this.db.open) return;
      try { this.writeIndex(); } catch (error) { console.error("[model-chat] Media index not updated:", errorCode(error)); }
    }, delay);
    this.indexTimer.unref?.();
  }
  indexRows(): IndexRow[] {
    const live = this.db.prepare(`SELECT ${this.account()} account,c.title chat,c.createdAt chatCreatedAt,CASE WHEN m.role='assistant' THEN 'Generated' ELSE 'Uploaded' END source,
      f.name,f.mimeType,f.size,f.createdAt,f.storagePath,f.contentHash FROM app_file f JOIN app_chat c ON c.id=f.chatId JOIN user u ON u.id=c.userId
      LEFT JOIN app_message m ON m.id=f.messageId WHERE f.storagePath IS NOT NULL`).all() as { account: string; chat: string; chatCreatedAt: number; source: string; name: string; mimeType: string; size: number; createdAt: number; storagePath: string; contentHash: string | null }[];
    const deleted = this.db.prepare("SELECT account,chatTitle chat,chatCreatedAt,source,name,mimeType,size,createdAt,storagePath,contentHash FROM app_media_deleted").all() as typeof live;
    const row = (item: (typeof live)[number], isDeleted: boolean): IndexRow => ({
      account: item.account, chat: item.chat, chatDate: mediaDay(item.chatCreatedAt), deleted: isDeleted, source: item.source[0].toUpperCase() + item.source.slice(1),
      name: item.name, type: item.mimeType, size: item.size, added: item.createdAt, path: item.storagePath, sha256: item.contentHash || "", present: this.exists(item.storagePath),
    });
    return [...live.map(item => row(item, false)), ...deleted.map(item => row(item, true))].sort((a, b) =>
      a.account.localeCompare(b.account) || Number(a.deleted) - Number(b.deleted) || b.chatDate.localeCompare(a.chatDate) || a.chat.localeCompare(b.chat) || a.added - b.added);
  }
  /** index.csv and index.html at the top of the media folder list every file. Written whole and swapped in, so a reader never sees half. */
  writeIndex() {
    const rows = this.indexRows();
    if (!rows.length && !existsSync(this.root)) return;
    mkdirSync(this.root, { recursive: true });
    const header = ["Account", "Chat", "Chat date", "Chat status", "Source", "File", "Type", "Size (bytes)", "Added", "Path", "SHA-256", "In folder"];
    const csv = [header, ...rows.map(item => [item.account, item.chat, item.chatDate, item.deleted ? "Deleted chat" : "Active", item.source, item.name, item.type, item.size,
      new Date(item.added).toISOString(), item.path, item.sha256, item.present ? "Yes" : "Missing"])].map(line => line.map(csvCell).join(",")).join("\r\n");
    const total = rows.reduce((sum, item) => sum + item.size, 0);
    const missingCount = rows.filter(item => !item.present).length;
    const link = (item: IndexRow) => item.path.split("/").map(encodeURIComponent).join("/");
    let account = "";
    const body = rows.map(item => {
      const heading = item.account !== account ? `<tr class="account"><th colspan="7">${html(item.account)}</th></tr>` : "";
      account = item.account;
      return `${heading}<tr${item.deleted ? ' class="deleted"' : ""}><td>${item.chatDate}</td><td>${html(item.chat)}${item.deleted ? " <em>(deleted chat)</em>" : ""}</td><td>${html(item.source)}</td>`
        + `<td>${item.present ? `<a href="${html(link(item))}">${html(item.name)}</a>` : `${html(item.name)} <strong>missing</strong>`}</td><td>${html(item.type)}</td><td class="n">${html(size(item.size))}</td><td>${html(new Date(item.added).toLocaleString())}</td></tr>`;
    }).join("\n");
    const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Model Chat media</title>
<style>body{font:14px/1.5 system-ui,sans-serif;margin:24px;color:#1b1f23}h1{font-size:20px;margin:0 0 4px}p{margin:4px 0;color:#57606a}
table{border-collapse:collapse;width:100%;margin-top:16px}th,td{text-align:left;padding:6px 10px;border-bottom:1px solid #d8dee4;vertical-align:top}
tr.account th{background:#f6f8fa;font-size:15px;padding-top:14px}tr.deleted td{color:#6e7781}td.n{text-align:right;white-space:nowrap}strong{color:#cf222e}a{color:#0969da}</style></head>
<body><h1>Model Chat media</h1>
<p>${rows.length} files · ${html(size(total))}${missingCount ? ` · <strong>${missingCount} missing</strong>` : ""} · updated ${html(new Date().toLocaleString())}</p>
<p>Folders: account, then chat (date and title). Files from deleted chats are kept under "${DELETED}". This folder holds the only copy of these files; Model Chat's database backups don't include it.</p>
<table><thead><tr><th>Chat date</th><th>Chat</th><th>Source</th><th>File</th><th>Type</th><th>Size</th><th>Added</th></tr></thead><tbody>
${body}
</tbody></table></body></html>
`;
    let replaced = true;
    for (const [name, content] of [["index.csv", `\ufeff${csv}\r\n`], ["index.html", page]] as const) {
      const temp = path.join(this.root, `.${name}.${randomUUID()}.tmp`);
      try { writeFileSync(temp, content, { mode: 0o600 }); renameSync(temp, path.join(this.root, name)); }
      catch (error) { replaced = false; rmSync(temp, { force: true }); console.error(`[model-chat] ${name} not updated:`, errorCode(error)); }
    }
    // Windows won't replace a file that is open (for example index.csv in Excel); try again until it can.
    if (!replaced) this.scheduleIndex(5000);
  }

  /**
   * Looks through the media folder for this account's missing files and relinks each to a file with the same SHA-256,
   * preferring one in the account's own folder. Files already linked to another record are never taken.
   */
  async rescan(userId: string) {
    if (this.rescanning) throw new AppError(409, "A media folder rescan is already running. Try again in a moment.");
    this.rescanning = true;
    try {
      const rows = this.db.prepare(`SELECT f.id,f.size,f.contentHash,f.storagePath,${this.account()} email FROM app_file f JOIN app_chat c ON c.id=f.chatId JOIN user u ON u.id=c.userId WHERE c.userId=? AND f.storagePath IS NOT NULL`)
        .all(userId) as { id: string; size: number; contentHash: string | null; storagePath: string; email: string }[];
      const lost = rows.filter(row => !this.exists(row.storagePath));
      if (!lost.length) return { checked: rows.length, missing: 0, relinked: 0 };
      const sizes = new Set(lost.filter(row => row.contentHash).map(row => row.size));
      const found = new Map<string, string[]>();
      if (existsSync(this.root)) for (const entry of await readdir(this.root, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const full = path.join(entry.parentPath, entry.name);
        const relative = this.relative(full);
        if (!relative.includes("/") || relative.startsWith(`${INCOMING}/`) || relative.toLowerCase().startsWith(`${RECOVERED.toLowerCase()}/`)) continue;
        try {
          if (!sizes.has((await stat(full)).size)) continue;
          const sha256 = await hashFile(full);
          found.set(sha256, [...found.get(sha256) || [], relative]);
        } catch { /* Moved or unreadable while scanning. */ }
      }
      let relinked = 0;
      for (const row of lost) {
        const own = `${mediaSegment(row.email, 64, "account")}/`.toLowerCase();
        const candidates = (row.contentHash && found.get(row.contentHash) || []).filter(candidate => !this.pathUsed(candidate));
        const pick = candidates.find(candidate => candidate.toLowerCase().startsWith(own)) || candidates[0];
        if (!pick) continue;
        this.db.prepare("UPDATE app_file SET storagePath=? WHERE id=? AND storagePath=?").run(pick, row.id, row.storagePath);
        relinked++;
      }
      if (relinked) this.scheduleIndex();
      return { checked: rows.length, missing: lost.length - relinked, relinked };
    } finally { this.rescanning = false; }
  }
}

/** Original bytes of a file saved before the media folder existed: inline in app_file, or in upload chunks. */
export function* legacyBytes(db: Database.Database, fileId: string) {
  const job = db.prepare("SELECT completeUpload FROM app_file_job WHERE fileId=?").get(fileId) as { completeUpload: number } | undefined;
  if (!job) {
    const row = db.prepare("SELECT bytes FROM app_file WHERE id=?").get(fileId) as { bytes: Buffer } | undefined;
    if (!row) throw new AppError(404, "File not found.");
    yield row.bytes;
    return;
  }
  if (!job.completeUpload) throw new AppError(409, "The original upload is incomplete.");
  for (let position = 0; ; position++) {
    const row = db.prepare("SELECT bytes FROM app_file_chunk WHERE fileId=? AND position=?").get(fileId, position) as { bytes: Buffer } | undefined;
    if (!row) break;
    yield row.bytes;
  }
}
