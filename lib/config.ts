import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { networkPolicy } from "./network-policy.mjs";

export const dataDirectory = path.resolve(process.env.MODEL_CHAT_DATA_DIR || ".local");
// Originals of uploaded and generated files (their only copy). The normal data folder pairs with Downloads\Model Chat Media;
// another data folder (tests, a second copy) keeps its own media inside it, unless MODEL_CHAT_MEDIA_DIR names one.
export const mediaDirectory = path.resolve(process.env.MODEL_CHAT_MEDIA_DIR
  || (dataDirectory === path.resolve(".local") ? path.join(os.homedir(), "Downloads", "Model Chat Media") : path.join(dataDirectory, "media")));
for (const name of ["public", ".next", ".next-candidate"]) {
  const webDirectory = path.resolve(name);
  for (const [setting, folder] of [["MODEL_CHAT_DATA_DIR", dataDirectory], ["MODEL_CHAT_MEDIA_DIR", mediaDirectory]]) {
    if (folder === webDirectory || folder.startsWith(webDirectory + path.sep)) throw new Error(`${setting} must be outside public/ and build directories.`);
  }
}
export const { origin, localOrigin, tunnelMode } = networkPolicy(process.env.PORT || 3210, process.env.MODEL_CHAT_TUNNEL_ORIGIN);
export type Via = "local" | "tunnel";
// Set only by scripts/serve.mjs, which strips any client-supplied value; local means this computer's own browser.
export function requestVia(request: Request): Via {
  return !tunnelMode || request.headers.get("x-model-chat-via") === "local" ? "local" : "tunnel";
}
export function expectedOrigin(request: Request) {
  return requestVia(request) === "local" ? localOrigin : origin;
}
export function ensureDataDirectory() {
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
}
export function authSecret() {
  if (process.env.BETTER_AUTH_SECRET) {
    if (process.env.BETTER_AUTH_SECRET.length < 32) throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters.");
    return process.env.BETTER_AUTH_SECRET;
  }
  ensureDataDirectory();
  const file = path.join(dataDirectory, "auth-secret");
  if (!existsSync(file)) {
    try {
      writeFileSync(file, randomBytes(48).toString("base64url"), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
  const secret = readFileSync(file, "utf8").trim();
  if (secret.length < 32) throw new Error("The saved auth secret is invalid. Restore it from your local backup.");
  return secret;
}
