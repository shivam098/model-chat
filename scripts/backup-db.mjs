import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import env from "@next/env";

env.loadEnvConfig(process.cwd());
const data = path.resolve(process.env.MODEL_CHAT_DATA_DIR || ".local");
const database = path.join(data, "model-chat.db");
const quote = name => `"${name.replaceAll('"', '""')}"`;
function fingerprint(db, table, columns, orderBy = ["rowid"]) {
  const hash = createHash("sha256");
  let count = 0;
  for (const row of db.prepare(`SELECT ${columns.map(quote).join(",")} FROM ${quote(table)} ORDER BY ${orderBy.map(quote).join(",")}`).raw().iterate()) {
    const serialized = JSON.stringify(row);
    hash.update(String(Buffer.byteLength(serialized))).update(":").update(serialized);
    count++;
  }
  return { count, sha256: hash.digest("hex") };
}
const verify = process.argv.indexOf("--verify");
if (verify >= 0) {
  const manifest = JSON.parse(readFileSync(process.argv[verify + 1], "utf8"));
  const db = new Database(database, { readonly: true });
  try {
    let matches = true;
    for (const table of manifest.tables) {
      const current = fingerprint(db, table.name, table.columns, table.orderBy);
      const match = current.count === table.count && current.sha256 === table.sha256;
      matches &&= match;
      console.log(JSON.stringify({ table: table.name, rows: current.count, preserved: match }));
    }
    if (!matches) process.exitCode = 1;
  } finally { db.close(); }
} else {
  // `--label release --keep 5` (npm run app:update): named for what made it, and only that kind's newest five are kept.
  const option = name => { const index = process.argv.indexOf(name); return index >= 0 ? process.argv[index + 1] : undefined; };
  const label = option("--label") ?? "superuser";
  if (!/^[a-z]+$/.test(label)) throw new Error("--label takes lowercase letters only.");
  const keep = option("--keep") === undefined ? undefined : Number(option("--keep"));
  if (keep !== undefined && (!Number.isSafeInteger(keep) || keep < 1)) throw new Error("--keep takes a whole number of at least 1.");
  const directory = path.join(data, "backups", `${label}-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const backupPath = path.join(directory, "model-chat.sqlite");
  const live = new Database(database, { readonly: true });
  try { await live.backup(backupPath); } finally { live.close(); }
  const snapshot = new Database(backupPath);
  try {
    snapshot.pragma("journal_mode = DELETE");
    const integrity = snapshot.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") throw new Error(`The backup failed its integrity check (${integrity}); the database itself was not changed.`);
    const tables = snapshot.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => {
      const info = snapshot.pragma(`table_info(${quote(name)})`);
      const columns = info.map(column => column.name);
      const primary = info.filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => column.name);
      const orderBy = primary.length ? primary : ["rowid"];
      return { name, columns, orderBy, ...fingerprint(snapshot, name, columns, orderBy) };
    });
    const manifestPath = path.join(directory, "preservation.json");
    writeFileSync(manifestPath, JSON.stringify({ createdAt: new Date().toISOString(), backupPath, tables }, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ backupPath, manifestPath, integrity, tables: tables.map(table => ({ name: table.name, rows: table.count })) }, null, 2));
  } finally { snapshot.close(); chmodSync(backupPath, 0o600); }
  if (keep !== undefined) {
    // Older backups of this kind only (their names sort by time); other kinds, such as manual ones, are never removed.
    const kind = readdirSync(path.join(data, "backups"), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith(`${label}-`)).map(entry => entry.name).sort();
    for (const old of kind.slice(0, Math.max(0, kind.length - keep))) rmSync(path.join(data, "backups", old), { recursive: true, force: true });
  }
}
