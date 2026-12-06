import { chromium, type Browser, type Page } from "playwright-core";
import { PageReadError } from "../page-reader";
import { findBrave } from "./brave";
import { startFilteringProxy } from "./proxy";
import { BRAVE_IGNORED_DEFAULTS, VIEWPORT, braveArgs, userAgent } from "./session";

/**
 * Renders a page that builds its content with JavaScript, read-only, in a throwaway headless Brave: a fresh temporary profile (no
 * sign-ins, cookies or history, deleted afterwards), no downloads, popups or service workers, pictures, video and fonts not
 * loaded, and every connection through its own filtering proxy, as for the account browser. Returns the page's HTML after it
 * settles. At most two renders run at once.
 */
export const RENDER_LIMITS = { concurrent: 2, timeoutMs: 30_000, settleMs: 8_000 };
let running = 0;
const waiting: (() => void)[] = [];
async function slot(signal?: AbortSignal) {
  while (running >= RENDER_LIMITS.concurrent) {
    await new Promise<void>((resolve, reject) => {
      const go = () => { signal?.removeEventListener("abort", stop); resolve(); };
      const stop = () => { const at = waiting.indexOf(go); if (at >= 0) waiting.splice(at, 1); reject(new PageReadError("Reading the page was cancelled.")); };
      waiting.push(go);
      signal?.addEventListener("abort", stop, { once: true });
    });
  }
  running++;
  return () => { running--; waiting.shift()?.(); };
}
export function renderAvailable() { return Boolean(findBrave()); }

export async function renderPage(url: string, signal?: AbortSignal): Promise<{ url: string; html: string; title: string }> {
  const executable = findBrave();
  if (!executable) throw new PageReadError("This page builds its content with JavaScript, and reading such pages needs Brave, which isn't installed on this computer.");
  signal?.throwIfAborted();
  const release = await slot(signal);
  let browser: Browser | undefined;
  const proxy = await startFilteringProxy();
  const abort = () => { void browser?.close().catch(() => undefined); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    browser = await chromium.launch({ executablePath: executable, headless: true, chromiumSandbox: true, timeout: 60_000, ignoreDefaultArgs: BRAVE_IGNORED_DEFAULTS, args: braveArgs(proxy.port) });
    const context = await browser.newContext({ viewport: VIEWPORT, userAgent: userAgent(executable), locale: "en-US", acceptDownloads: false, serviceWorkers: "block" });
    let main: Page | undefined;
    context.on("page", page => { if (main && page !== main) void page.close().catch(() => undefined); });
    await context.route("**/*", route => ["image", "media", "font"].includes(route.request().resourceType()) ? route.abort() : route.continue());
    main = await context.newPage();
    main.on("dialog", dialog => { void dialog.dismiss().catch(() => undefined); });
    const response = await main.goto(url, { waitUntil: "domcontentloaded", timeout: RENDER_LIMITS.timeoutMs });
    if (response && response.status() >= 400) throw new PageReadError(`${new URL(url).hostname} answered HTTP ${response.status()}.`);
    await main.waitForLoadState("networkidle", { timeout: RENDER_LIMITS.settleMs }).catch(() => undefined);
    signal?.throwIfAborted();
    return { url: main.url(), html: await main.content(), title: (await main.title().catch(() => "")).slice(0, 300) };
  } catch (error) {
    if (error instanceof PageReadError) throw error;
    if (signal?.aborted) throw new PageReadError("Reading the page was cancelled.");
    throw new PageReadError(`The page couldn't be rendered (${error instanceof Error ? error.message.split("\n")[0].slice(0, 120) : "unknown error"}).`);
  } finally {
    signal?.removeEventListener("abort", abort);
    await browser?.close().catch(() => undefined);
    await proxy.close();
    release();
  }
}
