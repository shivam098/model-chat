/**
 * Moves every original still held in the database (inline bytes or upload chunks) into the media folder, the files' only copy.
 * Take a backup first (npm run backup), then: npm run media:migrate -- --verify-against <backup>\model-chat.sqlite
 *
 * Each file is written, flushed and hash-checked on disk before its database copy is cleared, one file at a time, so an
 * interruption leaves every file readable from one place or the other. Afterwards every stored file is checked against its
 * recorded SHA-256 (and, with --verify-against, against the backup's original bytes), the database is compacted (VACUUM),
 * and a report of ids, paths, sizes and hashes (no file content) is written to the data folder.
 */
import Database from "better-sqlite3";
import env from "@next/env";
import { createHash } from "node:crypto";
import { statSync, writeFileSync } from "node:fs";
import path from "node:path";

// The same settings as the app (MODEL_CHAT_DATA_DIR, MODEL_CHAT_MEDIA_DIR in .env.local), loaded before the app's modules read them.
env.loadEnvConfig(process.cwd());
const { dataDirectory, mediaDirectory } = await import("../lib/config");
const { hashFileSync, legacyBytes } = await import("../lib/media-store");
const { Store } = await import("../lib/store");

const args = process.argv.slice(2);
const against = args.includes("--verify-against") ? path.resolve(args[args.indexOf("--verify-against") + 1] || "") : null;
const verifyOnly = args.includes("--verify-only");
const databasePath = path.join(dataDirectory, "model-chat.db");
const db = new Database(databasePath);
db.pragma("busy_timeout = 30000");
const store = new Store(db, { mediaRoot: mediaDirectory });
const count = (sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { n: number }).n;
const report: Record<string, unknown> = { startedAt: new Date().toISOString(), database: databasePath, mediaFolder: mediaDirectory, databaseBytesBefore: statSync(databasePath).size };
let failed = false;

const busy = { streaming: count("SELECT count(*) n FROM app_message WHERE status='streaming'"), transfers: count("SELECT count(*) n FROM app_file_job WHERE status IN ('uploading','processing')") };
if (busy.streaming || busy.transfers) {
  console.error(`Not migrating: ${busy.streaming} replies streaming and ${busy.transfers} uploads or file jobs running. Try again when the app is idle.`);
  process.exit(2);
}

const legacy = db.prepare("SELECT f.id FROM app_file f LEFT JOIN app_file_job j ON j.fileId=f.id WHERE f.storagePath IS NULL AND (j.fileId IS NULL OR j.completeUpload=1) ORDER BY f.createdAt,f.rowid").all() as { id: string }[];
const incomplete = count("SELECT count(*) n FROM app_file f JOIN app_file_job j ON j.fileId=f.id WHERE f.storagePath IS NULL AND j.completeUpload=0");
console.log(`Media folder: ${mediaDirectory}`);
console.log(`${legacy.length} originals to move out of the database; ${incomplete} incomplete uploads left as they are.`);
const moved: unknown[] = [], errors: unknown[] = [];
if (!verifyOnly) for (const [index, { id }] of legacy.entries()) {
  try {
    const result = store.exportLegacy(id);
    if (result) moved.push(result);
    process.stdout.write(`\r${index + 1}/${legacy.length} written and verified`);
  } catch (error) {
    failed = true;
    errors.push({ id, error: error instanceof Error ? error.message : String(error) });
  }
}
if (legacy.length && !verifyOnly) process.stdout.write("\n");
report.moved = moved;
report.errors = errors;

// Every stored original: present, the recorded size, and the recorded SHA-256.
const files = db.prepare("SELECT id,name,size,storagePath,contentHash FROM app_file WHERE storagePath IS NOT NULL ORDER BY createdAt,rowid").all() as { id: string; name: string; size: number; storagePath: string; contentHash: string }[];
const problems: unknown[] = [];
for (const file of files) {
  try {
    const full = store.media.absolute(file.storagePath);
    const size = statSync(full).size;
    const sha256 = hashFileSync(full);
    if (size !== file.size || sha256 !== file.contentHash) problems.push({ id: file.id, path: file.storagePath, size, expectedSize: file.size, sha256, expected: file.contentHash });
  } catch (error) { problems.push({ id: file.id, path: file.storagePath, error: error instanceof Error ? error.message : String(error) }); }
}
const leftInDatabase = count("SELECT count(*) n FROM app_file WHERE storagePath IS NULL");
report.verified = { files: files.length, problems, leftInDatabase, chunkRows: count("SELECT count(*) n FROM app_file_chunk"), inlineBytes: count("SELECT COALESCE(sum(length(bytes)),0) n FROM app_file") };
if (problems.length) failed = true;
console.log(`${files.length} files in the media folder checked: ${problems.length} problems. ${leftInDatabase} originals still in the database.`);

// Against the backup: same rows in every table (the chunks and inline bytes aside), and each original's bytes unchanged.
if (against) {
  const backup = new Database(against, { readonly: true, fileMustExist: true });
  try {
    const tables = (backup.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'app_text_search_%' ORDER BY name").all() as { name: string }[]).map(row => row.name);
    const rowCounts = tables.map(name => ({ table: name, backup: (backup.prepare(`SELECT count(*) n FROM "${name}"`).get() as { n: number }).n, live: count(`SELECT count(*) n FROM "${name}"`) }));
    const expectedChanges = new Set(["app_file_chunk", "app_audit", "session", "verification", "app_second_factor"]);
    const tableDifferences = rowCounts.filter(row => row.backup !== row.live && !expectedChanges.has(row.table));
    const originals = backup.prepare("SELECT id,size FROM app_file").all() as { id: string; size: number }[];
    const hashMismatches: unknown[] = [];
    for (const original of originals) {
      let expected: string;
      try {
        const hash = createHash("sha256");
        for (const part of legacyBytes(backup, original.id)) hash.update(part);
        expected = hash.digest("hex");
      } catch { continue; }
      const live = db.prepare("SELECT storagePath,contentHash FROM app_file WHERE id=?").get(original.id) as { storagePath: string | null; contentHash: string | null } | undefined;
      if (!live) { hashMismatches.push({ id: original.id, problem: "missing from the live database" }); continue; }
      if (!live.storagePath) { hashMismatches.push({ id: original.id, problem: "still in the database" }); continue; }
      const onDisk = (() => { try { return hashFileSync(store.media.absolute(live.storagePath)); } catch { return "unreadable"; } })();
      if (onDisk !== expected || live.contentHash !== expected) hashMismatches.push({ id: original.id, path: live.storagePath, expected, recorded: live.contentHash, onDisk });
    }
    report.againstBackup = { backup: against, rowCounts, tableDifferences, originals: originals.length, hashMismatches };
    if (tableDifferences.length || hashMismatches.length) failed = true;
    console.log(`Against the backup: ${originals.length} originals compared, ${hashMismatches.length} mismatches; ${tableDifferences.length} unexpected row-count differences.`);
    for (const row of rowCounts.filter(item => item.backup !== item.live)) console.log(`  ${row.table}: ${row.backup} -> ${row.live}`);
  } finally { backup.close(); }
}

if (!failed && !verifyOnly) {
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.exec("VACUUM");
  db.pragma("wal_checkpoint(TRUNCATE)");
}
report.databaseBytesAfter = statSync(databasePath).size;
report.finishedAt = new Date().toISOString();
report.ok = !failed;
store.media.writeIndex();
const reportPath = path.join(dataDirectory, `media-migration-${String(report.startedAt).replace(/[:.]/g, "-")}.json`);
writeFileSync(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
db.close();
console.log(`Database: ${(Number(report.databaseBytesBefore) / 1024 ** 2).toFixed(1)} MB -> ${(Number(report.databaseBytesAfter) / 1024 ** 2).toFixed(1)} MB${failed || verifyOnly ? " (not compacted)" : " (compacted)"}.`);
console.log(`Report: ${reportPath}`);
if (failed) {
  console.error("Problems found; see the report. Files that failed were left in the database.");
  process.exitCode = 1;
}
