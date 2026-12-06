import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { dataDirectory } from "./config";

/**
 * Temporary work folders under `<data>/processing`: file jobs (`job-`), direct media processing (`media-`) and PDFs read from the web
 * (`read-`). Each is removed when its work ends; one left behind by a process that stopped mid-job (a restart) is removed by
 * sweepWorkFolders. A folder records the process that made it (`.owner`), so the sweep never touches one that another running
 * process (a second server on the same data folder, or a test run) is still using.
 */
export const WORK_PREFIXES = ["job-", "media-", "read-"] as const;
const OWNER = ".owner";
/** A folder too new to have its owner written yet is left for the next sweep. */
const GRACE_MS = 60_000;
const active = new Set<string>();
export const processingRoot = () => path.join(dataDirectory, "processing");

export async function makeWorkFolder(prefix: (typeof WORK_PREFIXES)[number]) {
  const root = processingRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(path.join(root, prefix));
  active.add(directory);
  await writeFile(path.join(directory, OWNER), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  return directory;
}
export async function removeWorkFolder(directory: string) {
  try { await rm(directory, { recursive: true, force: true }); }
  finally { active.delete(directory); }
}

function running(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
/** Whether a work folder is still in use: by this process (its live set), or by another process that is running. */
function owned(directory: string) {
  if (active.has(directory)) return true;
  const file = path.join(directory, OWNER);
  if (!existsSync(file)) return Date.now() - statSync(directory).mtimeMs < GRACE_MS;
  let pid = 0;
  try { pid = Number((JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown }).pid) || 0; } catch { /* Unreadable: not owned. */ }
  return pid > 0 && pid !== process.pid && running(pid);
}
/** Removes work folders no running process owns. Returns the names removed. Never touches other folders under processing. */
export function sweepWorkFolders(root = processingRoot()) {
  if (!existsSync(root)) return [];
  const removed: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !WORK_PREFIXES.some(prefix => entry.name.startsWith(prefix))) continue;
    const directory = path.join(root, entry.name);
    try {
      if (owned(directory)) continue;
      rmSync(directory, { recursive: true, force: true });
      removed.push(entry.name);
    } catch (error) {
      console.error("[model-chat] A leftover processing folder couldn't be removed:", entry.name, error instanceof Error ? error.name : "Unknown");
    }
  }
  return removed;
}
