import { z } from "zod";
import { authFor } from "./auth";
import { expectedOrigin } from "./config";
import { AppError } from "./errors";
import { AccessService } from "./access";
import { getStore } from "./store";

export function assertLocalRequest(request: Request) {
  const origin = expectedOrigin(request);
  const expected = new URL(origin);
  if (request.headers.get("host") !== expected.host) throw new AppError(403, "Use the app's exact configured URL.");
  const requestOrigin = request.headers.get("origin");
  if (requestOrigin && requestOrigin !== origin) throw new AppError(403, "Cross-origin requests are not allowed.");
  if (!["GET", "HEAD"].includes(request.method) && requestOrigin !== origin) throw new AppError(403, "A same-origin request is required.");
  if (request.headers.get("sec-fetch-site") === "cross-site") throw new AppError(403, "Cross-site requests are not allowed.");
}
export async function requireUser(request: Request) {
  return (await requireAccess(request)).subject;
}
export async function requireAccess(request: Request, recover = false) {
  assertLocalRequest(request);
  const session = await (await authFor(request)).api.getSession({ headers: request.headers });
  if (!session) throw new AppError(401, "Please sign in again.");
  const service = new AccessService(getStore());
  const access = service.resolve(session.user.id, session.session.id, recover);
  service.assertExpectedSubject(access, recover ? null : request.headers.get("x-model-chat-subject"));
  return access;
}
export async function readBytes(request: Request, maximum: number) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > maximum) throw new AppError(413, `Request exceeds the ${Math.round(maximum / 1024)} KB limit.`);
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let count = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      count += value.byteLength;
      if (count > maximum) {
        await reader.cancel();
        throw new AppError(413, `Request exceeds the ${Math.round(maximum / 1024)} KB limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
/**
 * A request's method and route for the audit, without IDs or free text: UUIDs become `:id`, numbers `:n`, and anything that isn't
 * a plain lowercase word `*` (so an unauthenticated caller can't write arbitrary text into the audit). For example
 * "POST /api/voice/sessions/:id/audio".
 */
/**
 * A coarse kind of client for refused-request rows, from the User-Agent; never the User-Agent itself. iOS home-screen web apps report
 * Safari's engine without the "Version/… Safari/" token, which tells them apart from Safari tabs (iPads asking for desktop sites
 * report a Mac, so they count as "desktop").
 */
export function clientKind(userAgent: string | null | undefined) {
  const ua = userAgent ?? "";
  if (/iPhone|iPad|iPod/.test(ua)) {
    if (/CriOS\//.test(ua)) return "ios-chrome";
    if (/EdgiOS|FxiOS|OPiOS|GSA\/|FBAN|FBAV|Instagram|WhatsApp|Line\//.test(ua)) return "ios-other";
    if (/Version\/[\d.]+.*Safari\//.test(ua)) return "ios-safari";
    return "ios-home-screen";
  }
  if (/Android/.test(ua)) return "android";
  if (/Windows|Macintosh|Linux|CrOS/.test(ua)) return "desktop";
  return "other";
}
export function routePattern(method: string, segments: readonly string[]) {
  const parts = segments.slice(0, 8).map(part => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(part) ? ":id"
    : /^\d{1,12}$/.test(part) ? ":n" : /^[a-z][a-z0-9-]{0,39}$/.test(part) ? part : "*");
  const verb = /^[A-Z]{3,7}$/.test(method) ? method : "OTHER";
  return `${verb} /api/${parts.join("/")}${segments.length > 8 ? "/…" : ""}`;
}
export async function readJson<T>(request: Request, schema: z.ZodType<T>, maximum = 64 * 1024): Promise<T> {
  const bytes = await readBytes(request, maximum);
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw new AppError(400, "Send valid JSON."); }
  const result = schema.safeParse(value);
  if (!result.success) throw new AppError(400, result.error.issues[0]?.message || "Invalid request.");
  return result.data;
}
