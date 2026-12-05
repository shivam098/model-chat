import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import { AppError } from "./errors";
import { DOCUMENT_EXTENSIONS, isMediaExtension } from "./contracts";
import type { MediaFrame } from "./media";
import { requireDiskCapacity } from "./upload-io";

/**
 * Generous bounds for one ZIP upload. Every entry's size is checked against free disk space before it is expanded, yauzl stops any
 * entry whose data expands past its declared size, and archives inside the archive are never opened, so a ZIP bomb can't fill the
 * disk or recurse.
 */
export const ZIP_LIMITS = { entries: 20_000, files: 2_000, images: 50, recordings: 20, bytes: 50 * 1024 ** 3, listing: 30_000 };
const TEXT = new Set(["txt", "md", "csv", "json", "log", "yaml", "yml", "xml"]);
const IMAGES = new Set(["png", "jpg", "jpeg", "webp", "gif"]);
const ARCHIVES = new Set(["zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "tbz", "tbz2", "xz", "txz", "zst", "lz", "lzma", "cab", "iso", "jar", "war", "apk", "ipa", "whl", "nupkg"]);
const PROGRAMS = new Set(["exe", "dll", "com", "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "msi", "msp", "scr", "lnk", "hta", "cpl", "sh", "reg", "inf", "sys", "appx", "msix", "app", "dmg", "pkg", "deb", "rpm", "so", "dylib", "bin", "elf"]);
const SYSTEM = /(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$|desktop\.ini$)/i;

type Kind = "text" | "document" | "image" | "recording";
type Progress = (stage: string, fraction: number) => void;
export interface ZipReaders {
  /** Reads a document, text file, web page or image as a separate upload would be read (scripts/extract-file.mjs or UTF-8 text). */
  document(input: string, output: string, extension: string, progress: Progress): Promise<{ textPath: string; notes: string; image?: Buffer }>;
  /** Transcribes a recording (one at a time with the upload queue's recordings). */
  media(extension: string, input: string, directory: string, progress: Progress): Promise<{ textPath: string; notes: string; frames?: MediaFrame[] }>;
}
export type ZipFrame = MediaFrame & { label: string };
export interface ZipResult { textPath: string; listing: string; notes: string; frames: ZipFrame[]; read: number; total: number }
interface Item { name: string; size: number; extension: string; entry: Entry; kind?: Kind; status: "pending" | "read" | "skipped"; detail: string }

const sizeText = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
/** Errors that end the whole job (it was cancelled, replaced or its access ended) rather than just one file inside the ZIP. */
const ending = (error: unknown, signal: AbortSignal) => signal.aborted || (error instanceof AppError && [403, 409, 499].includes(error.status));
const reason = (error: unknown) => error instanceof AppError ? error.message.replace(/\s+/g, " ").slice(0, 200) : "it couldn't be read";

function classify(item: Item) {
  const { name, extension } = item;
  if (yauzl.validateFileName(name)) return "unsafe path (absolute, or with ..); not opened";
  if (SYSTEM.test(name)) return "system file";
  if (item.entry.isEncrypted()) return "encrypted";
  if (!item.entry.canDecodeFileData()) return "uses a compression method that can't be read";
  if (((item.entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000) return "a link; links aren't followed";
  if (ARCHIVES.has(extension)) return "an archive inside the archive; not opened";
  if (PROGRAMS.has(extension)) return "a program or script; not opened";
  if (!item.size) return "empty";
  if (TEXT.has(extension)) item.kind = "text";
  else if (IMAGES.has(extension)) item.kind = "image";
  else if (isMediaExtension(extension)) item.kind = "recording";
  else if (DOCUMENT_EXTENSIONS.includes(extension)) item.kind = "document";
  else return "a file type Model Chat doesn't read";
  return null;
}
function entries(zip: ZipFile, signal: AbortSignal) {
  return new Promise<Entry[]>((resolve, reject) => {
    const found: Entry[] = [];
    const done = (error?: unknown) => {
      zip.removeAllListeners("entry"); zip.removeAllListeners("end");
      if (error) reject(error instanceof AppError ? error : new AppError(422, "The ZIP archive is damaged.")); else resolve(found);
    };
    zip.on("entry", (entry: Entry) => {
      if (signal.aborted) return done(new AppError(499, "File processing was cancelled."));
      found.push(entry);
      if (found.length >= ZIP_LIMITS.entries) done(); else zip.readEntry();
    });
    zip.once("end", () => done());
    zip.once("error", error => done(error));
    zip.readEntry();
  });
}
async function expand(zip: ZipFile, entry: Entry, file: string, signal: AbortSignal) {
  const stream = await zip.openReadStreamPromise(entry);
  await pipeline(stream, createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal });
}
async function append(target: Awaited<ReturnType<typeof open>>, source: string, signal: AbortSignal) {
  for await (const chunk of createReadStream(source, { highWaterMark: 64 * 1024 })) {
    signal.throwIfAborted();
    await target.write(chunk as Buffer);
  }
}
function contents(items: Item[], unlisted: number) {
  const lines = (status: Item["status"]) => items.filter(item => item.status === status).map(item => `- ${item.name} (${sizeText(item.size)})${item.detail ? `: ${item.detail}` : ""}`);
  const read = lines("read"), skipped = lines("skipped");
  let text = `ZIP archive with ${items.length + unlisted} file${items.length + unlisted === 1 ? "" : "s"}: ${read.length} read, ${skipped.length + unlisted} not read.`;
  if (read.length) text += `\n\nRead (the text of each follows under its name):\n${read.join("\n")}`;
  if (skipped.length) text += `\n\nNot read:\n${skipped.join("\n")}`;
  if (unlisted) text += `\n\n${unlisted.toLocaleString("en-US")} more entries weren't listed or read (the limit is ${ZIP_LIMITS.entries.toLocaleString("en-US")}).`;
  if (text.length > ZIP_LIMITS.listing) {
    const cut = text.lastIndexOf("\n", ZIP_LIMITS.listing - 80);
    text = `${text.slice(0, cut)}\n… the rest of the contents list is too long to show.`;
  }
  return text;
}

/**
 * Reads every supported file inside a ZIP upload as if it had been uploaded separately: documents, text, web pages and images with
 * the document reader, recordings with the media reader. The text is labelled per file; images (and video samples) become frames
 * named after the file. Nothing is written to a path taken from the archive: each entry is expanded to its own numbered folder
 * in `directory` and deleted once read. The contents list says what was read and why anything wasn't.
 */
export async function readZip(input: string, directory: string, signal: AbortSignal, check: () => void, progress: Progress, readers: ZipReaders): Promise<ZipResult> {
  let zip: ZipFile;
  try { zip = await yauzl.openPromise(input, { lazyEntries: true, autoClose: false, decodeStrings: false, validateEntrySizes: true }); }
  catch { throw new AppError(422, "This isn't a valid ZIP archive, or it's damaged."); }
  // Read errors reach the stream that hit them; this keeps a later archive-level error from going unhandled.
  zip.on("error", () => undefined);
  try {
    progress("Listing the ZIP archive", 0);
    const found = await entries(zip, signal);
    const unlisted = Math.max(0, zip.entryCount - found.length);
    const items: Item[] = [];
    for (const entry of found) {
      const name = yauzl.getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileName as unknown as Buffer, entry.extraFields, false)
        .replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 500);
      if (name.endsWith("/")) continue;
      const base = name.split("/").at(-1) || "";
      const extension = base.includes(".") ? base.split(".").at(-1)!.toLowerCase() : "";
      const item: Item = { name, size: entry.uncompressedSize, extension, entry, status: "pending", detail: "" };
      const skip = classify(item);
      if (skip) { item.status = "skipped"; item.detail = skip; }
      items.push(item);
    }
    const output = path.join(directory, "text.txt");
    const target = await open(output, "wx", 0o600);
    const frames: ZipFrame[] = [];
    const counts = { files: 0, images: 0, recordings: 0, bytes: 0 };
    const pending = items.filter(item => item.status === "pending");
    try {
      for (const [index, item] of pending.entries()) {
        check();
        const over = counts.files >= ZIP_LIMITS.files ? `over the limit of ${ZIP_LIMITS.files.toLocaleString("en-US")} files read per ZIP`
          : item.kind === "image" && counts.images >= ZIP_LIMITS.images ? `over the limit of ${ZIP_LIMITS.images} images per ZIP`
          : item.kind === "recording" && counts.recordings >= ZIP_LIMITS.recordings ? `over the limit of ${ZIP_LIMITS.recordings} recordings per ZIP`
          : counts.bytes + item.size > ZIP_LIMITS.bytes ? `over the limit of ${sizeText(ZIP_LIMITS.bytes)} expanded per ZIP` : "";
        if (over) { item.status = "skipped"; item.detail = over; continue; }
        const step: Progress = (stage, fraction) => progress(`${stage} (${index + 1} of ${pending.length})`, (index + Math.max(0, Math.min(1, fraction))) / pending.length);
        const folder = path.join(directory, `entry-${index}`);
        try {
          await requireDiskCapacity(item.size);
          await mkdir(folder, { mode: 0o700 });
          step(`Expanding ${path.posix.basename(item.name)}`.slice(0, 80), 0);
          const file = path.join(folder, `original.${item.extension}`);
          await expand(zip, item.entry, file, signal);
          counts.bytes += item.size;
          const result = item.kind === "recording"
            ? await readers.media(item.extension, file, folder, step)
            : await readers.document(file, path.join(folder, "text.txt"), item.extension, step);
          check();
          await target.write(`${counts.files ? "\n\n" : ""}===== ${item.name} =====\n`);
          if (item.kind === "image") await target.write(`[Image from the ZIP archive. Its pixels are supplied separately to a vision-capable model as "${item.name}".]`);
          else await append(target, result.textPath, signal);
          if ("image" in result && result.image) frames.push({ label: item.name, seconds: 0, mimeType: "image/jpeg", bytes: result.image });
          for (const frame of ("frames" in result && result.frames) || []) frames.push({ ...frame, label: `${item.name} [sample at ${frame.seconds.toFixed(2)}s]` });
          counts.files++;
          if (item.kind === "image") counts.images++;
          if (item.kind === "recording") counts.recordings++;
          item.status = "read";
          item.detail = result.notes.split(/(?<=\.)\s/)[0].slice(0, 160);
        } catch (error) {
          if (ending(error, signal)) throw error;
          item.status = "skipped";
          item.detail = reason(error);
        } finally { await rm(folder, { recursive: true, force: true }); }
      }
    } finally { await target.close(); }
    const total = items.length + unlisted;
    const skipped = total - counts.files;
    const kinds = [counts.images && `${counts.images} image${counts.images === 1 ? "" : "s"}`, counts.recordings && `${counts.recordings} recording${counts.recordings === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
    return {
      textPath: output, listing: contents(items, unlisted), frames, read: counts.files, total,
      notes: `ZIP archive: ${counts.files} of ${total} file${total === 1 ? "" : "s"} read${kinds ? ` (including ${kinds})` : ""}, each as if uploaded separately.${skipped ? ` ${skipped} not read; the contents list says why.` : ""} The original ZIP is kept as uploaded.`,
    };
  } finally { zip.close(); }
}
