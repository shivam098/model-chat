import { z } from "zod";
import type { AccessContext, AccessService } from "../access";
import { AppError } from "../errors";
import { readJson } from "../http";
import type { Store } from "../store";
import { browserAvailability, clearBrowserData, closeBrowser, existingBrowser, openBrowser, type BrowserAudit, type BrowserEvent } from "./session";

/**
 * The account's own browser: status, start, live view (a stream of frames and state), the user's input (which takes over from
 * the model), address bar, tabs, history, hand-back, close and clear. Never while acting as another user. Typed text, page
 * content and screenshots are never audited; starts, stops, clears, downloads and navigations (by domain) are.
 */
const input = z.object({
  kind: z.enum(["move", "down", "up", "click", "wheel", "key", "text"]),
  x: z.number().min(0).max(1).optional(), y: z.number().min(0).max(1).optional(),
  button: z.enum(["left", "right", "middle"]).optional(), count: z.number().int().min(1).max(3).optional(),
  dx: z.number().min(-5000).max(5000).optional(), dy: z.number().min(-5000).max(5000).optional(),
  key: z.string().min(1).max(60).optional(), text: z.string().min(1).max(5000).optional(),
}).strict().refine(event => (event.kind !== "key" || event.key) && (event.kind !== "text" || event.text), "key and text events need their value");

export function browserAudit(guard: AccessService, ctx: AccessContext): BrowserAudit {
  return (action, outcome, reason) => guard.record(ctx, action, null, outcome, reason, true);
}
export async function handleBrowserApi(request: Request, s: string[], ctx: AccessContext, guard: AccessService, store: Store): Promise<Response> {
  const method = request.method;
  guard.check(ctx);
  if (ctx.delegationId) {
    guard.record(ctx, "browser.request", null, "denied", "acting", true);
    throw new AppError(403, "The browser isn't available while acting as another user.");
  }
  const userId = ctx.subject.id;
  const audit = browserAudit(guard, ctx);
  const running = async () => {
    const session = await existingBrowser(userId);
    if (!session) throw new AppError(409, "The browser isn't running. Open it first.");
    return session;
  };
  if (s.length === 1 && method === "GET") {
    const availability = browserAvailability();
    const session = await existingBrowser(userId);
    return Response.json({ available: availability.available, reason: availability.available ? null : availability.reason, state: session ? await session.fullState() : null });
  }
  if (s.length === 2 && s[1] === "start" && method === "POST") {
    const session = await openBrowser(userId, ctx.subject.email, store, audit, request.signal);
    return Response.json({ state: await session.fullState() });
  }
  if (s.length === 2 && s[1] === "stream" && method === "GET") {
    const session = await running();
    const encoder = new TextEncoder();
    let stop = () => undefined as void;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: BrowserEvent | { type: "ping" }) => {
          try { controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`)); } catch { stop(); }
        };
        const unsubscribe = session.subscribe(event => {
          // The account's access is re-checked as frames flow; a signed-out session stops receiving them.
          try { guard.check(ctx); } catch { stop(); return; }
          send(event);
          if (event.type === "state" && !event.state.running) stop();
        });
        const ping = setInterval(() => send({ type: "ping" }), 15_000);
        stop = () => {
          clearInterval(ping); unsubscribe(); request.signal.removeEventListener("abort", stop);
          try { controller.close(); } catch { /* Already closed. */ }
        };
        request.signal.addEventListener("abort", stop, { once: true });
      },
      cancel() { stop(); },
    }), { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
  }
  if (s.length === 2 && s[1] === "input" && method === "POST") {
    const { events } = await readJson(request, z.object({ events: z.array(input).min(1).max(60) }).strict(), 400_000);
    const session = await running();
    for (const event of events) {
      guard.check(ctx);
      await session.input(event).catch(error => { if (error instanceof AppError) throw error; });
    }
    return Response.json({ ok: true });
  }
  if (s.length === 2 && s[1] === "navigate" && method === "POST") {
    const { url } = await readJson(request, z.object({ url: z.string().min(1).max(4000) }).strict());
    const session = await running();
    session.setNotice(null);
    await session.navigate(url);
    return Response.json({ state: await session.fullState() });
  }
  if (s.length === 2 && s[1] === "tabs" && method === "POST") {
    const { action, index } = await readJson(request, z.object({ action: z.enum(["select", "close", "new"]), index: z.number().int().min(0).max(50).optional() }).strict());
    const session = await running();
    session.setControl("user");
    await session.tab(action, index);
    return Response.json({ state: await session.fullState() });
  }
  if (s.length === 2 && s[1] === "history" && method === "POST") {
    const { action } = await readJson(request, z.object({ action: z.enum(["back", "forward", "reload"]) }).strict());
    const session = await running();
    session.setControl("user");
    const options = { waitUntil: "commit" as const, timeout: 30_000 };
    await (action === "back" ? session.page.goBack(options) : action === "forward" ? session.page.goForward(options) : session.page.reload(options)).catch(() => undefined);
    return Response.json({ state: await session.fullState() });
  }
  if (s.length === 2 && s[1] === "control" && method === "POST") {
    const { to } = await readJson(request, z.object({ to: z.enum(["model", "user"]) }).strict());
    const session = await running();
    session.setControl(to);
    if (to === "model") session.setNotice(null);
    return Response.json({ state: await session.fullState() });
  }
  if (s.length === 2 && s[1] === "close" && method === "POST") {
    await closeBrowser(userId, "closed");
    return Response.json({ ok: true });
  }
  if (s.length === 2 && s[1] === "clear" && method === "POST") {
    await clearBrowserData(userId);
    audit("browser.clear", "allowed", "profile_deleted");
    return Response.json({ ok: true });
  }
  throw new AppError(404, "Endpoint not found.");
}
