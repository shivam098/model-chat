import { AppError } from "./errors";

/** A file a sent message is waiting for: as the store sees it now (see Store.fileStates). */
export interface FileState { id: string; name: string; size: number; mimeType: string; status: string | null; error: string | null; progress?: number | null }
/** A file the reply goes ahead without, and why. */
export interface LeftOut { id: string; name: string; reason: "failed" | "left_out" | "removed" }
export interface WaitResult { ready: string[]; left: LeftOut[] }

/** How long a reply waits while none of its files makes any progress (nothing uploaded, nothing processed) before it ends. */
export const FILE_WAIT_IDLE_MS = 30 * 60_000;
const ARRIVING = new Set(["uploading", "queued", "processing"]);
const IMAGE_NAME = /\.(png|jpe?g|webp|gif|heic|heif)$/i;

/** Whether a file is a photo or picture, by its saved type or (while it is still uploading) its name. */
export function isImageName(name: string, mimeType?: string | null) {
  return Boolean(mimeType?.startsWith("image/")) || IMAGE_NAME.test(name);
}

/** What the reply says while it waits, for example "Waiting for 63 of 97 photos to upload". */
export function waitingStage(states: FileState[], total: number, photos: boolean) {
  const noun = photos ? (total === 1 ? "photo" : "photos") : (total === 1 ? "file" : "files");
  const uploading = states.filter(state => state.status === "uploading").length;
  if (uploading) return `Waiting for ${uploading} of ${total} ${noun} to upload`;
  const processing = states.filter(state => state.status && ARRIVING.has(state.status)).length;
  return `Waiting for ${processing} of ${total} ${noun} to finish processing`;
}

/** The reply's note naming the files it went ahead without (Message.filesNote). */
export function leftOutNote(left: LeftOut[], total: number) {
  if (!left.length) return "";
  const why = { failed: "didn't upload or couldn't be read", left_out: "left out", removed: "removed" } as const;
  const groups = (Object.keys(why) as LeftOut["reason"][]).map(reason => {
    const names = left.filter(file => file.reason === reason).map(file => file.name);
    if (!names.length) return "";
    const shown = names.slice(0, 20).join(", ");
    return `${shown}${names.length > 20 ? ` and ${names.length - 20} more` : ""} (${why[reason]})`;
  }).filter(Boolean);
  return `Answered without ${left.length} of ${total} attached ${total === 1 ? "file" : "files"}: ${groups.join("; ")}.`;
}

/**
 * Waits until every file of a sent message has arrived (uploaded and processed) or dropped out: failed, left out by the user
 * (Store.leaveOutPending, or Cancel on a file) or deleted. Reports progress whenever the count changes and every `pollMs`.
 * Ends with an error once nothing has moved (no bytes received, no state change) for `idleMs`; Stop aborts it at once.
 */
export async function waitForFiles(ids: string[], read: () => FileState[], options: {
  signal: AbortSignal; onStage: (stage: string) => void; idleMs?: number; pollMs?: number; now?: () => number;
}): Promise<WaitResult> {
  const idleMs = options.idleMs ?? FILE_WAIT_IDLE_MS;
  const pollMs = options.pollMs ?? 1000;
  const now = options.now ?? Date.now;
  let last = "";
  let moved = now();
  let photos: boolean | undefined;
  for (;;) {
    options.signal.throwIfAborted();
    const rows = new Map(read().map(row => [row.id, row]));
    const ready: string[] = [];
    const left: LeftOut[] = [];
    const arriving: FileState[] = [];
    for (const id of ids) {
      const row = rows.get(id);
      if (!row) left.push({ id, name: "A deleted file", reason: "removed" });
      else if (!row.status || row.status === "ready") ready.push(id);
      else if (row.status === "failed") left.push({ id, name: row.name, reason: "failed" });
      else if (row.status === "cancelled") left.push({ id, name: row.name, reason: "left_out" });
      else arriving.push(row);
    }
    photos ??= [...rows.values()].every(row => isImageName(row.name, row.mimeType));
    if (!arriving.length) return { ready, left };
    const progress = arriving.map(row => `${row.id}:${row.status}:${row.size}:${row.progress ?? 0}`).join("|");
    if (progress !== last) { last = progress; moved = now(); }
    if (now() - moved >= idleMs) {
      const noun = photos ? (ids.length === 1 ? "photo" : "photos") : (ids.length === 1 ? "file" : "files");
      throw new AppError(408, `Nothing more arrived for ${Math.round(idleMs / 60_000)} minutes, so this reply was ended: ${arriving.length} of ${ids.length} ${noun} ${arriving.length === 1 ? "was still on its way" : "were still on their way"}. `
        + `Retry starts it again and waits for any still missing ("Start without them" goes ahead without those). Keep the page that's sending them open.`);
    }
    options.onStage(waitingStage(arriving, ids.length, photos));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { options.signal.removeEventListener("abort", abort); resolve(); }, pollMs);
      const abort = () => { clearTimeout(timer); reject(options.signal.reason ?? new DOMException("Aborted", "AbortError")); };
      options.signal.addEventListener("abort", abort, { once: true });
    });
  }
}
