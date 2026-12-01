import { test, expect, webkit, chromium, devices, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

// The shareable-link page, served locally exactly as GitHub Pages serves it; link.json and the tunnel are simulated.
const pageOrigin = "http://127.0.0.1:3216";
const live = "https://good-link.trycloudflare.com";
const TYPES: Record<string, string> = { html: "text/html", js: "text/javascript", webmanifest: "application/manifest+json", png: "image/png" };
let server: Server;
test.beforeAll(async () => {
  const files = readdirSync(path.resolve("link-page"));
  server = createServer((request, response) => {
    const name = new URL(request.url!, pageOrigin).pathname.replace(/^\/model-chat\//, "") || "index.html";
    if (!files.includes(name)) return void response.writeHead(404).end();
    response.writeHead(200, { "Content-Type": TYPES[name.split(".").pop()!] || "application/octet-stream" }).end(readFileSync(path.resolve("link-page", name)));
  });
  await new Promise<void>(resolve => server.listen(3216, "127.0.0.1", resolve));
});
test.afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

async function publish(page: Page, document: unknown) {
  await page.route("**/model-chat/link.json*", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(document) }));
}
function tunnel(page: Page, up: () => boolean, requests: string[] = []) {
  return page.route("https://*.trycloudflare.com/**", route => {
    const url = route.request().url();
    requests.push(url);
    if (!up()) return route.fulfill({ status: 530, contentType: "text/html", body: "Cloudflare error 1033" });
    if (url.includes("/api/link-status")) return route.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": pageOrigin }, body: '{"ok":true}' });
    return route.fulfill({ status: 200, contentType: "text/html", body: "<title>Model Chat app</title><input type=email><input type=password>" });
  });
}

test("the shareable link forwards only to a live published Quick Tunnel and otherwise explains why not", async ({ page }) => {
  const requests: string[] = [];
  let up = true;
  await tunnel(page, () => up, requests);
  await publish(page, { online: true, url: live, updatedAt: "2026-11-11T00:00:00Z" });
  await page.goto(`${pageOrigin}/model-chat/`);
  await expect(page).toHaveURL(`${live}/`);
  await expect(page).toHaveTitle("Model Chat app");
  expect(requests.some(url => url.startsWith(`${live}/api/link-status?t=`))).toBe(true);

  // Published but down (tunnel stopped or PC off): no forward to a Cloudflare error, a fallback link, and automatic re-checks.
  await page.unrouteAll();
  up = false;
  await tunnel(page, () => up);
  await publish(page, { online: true, url: live, updatedAt: "2026-11-11T00:00:00Z" });
  await page.clock.install();
  await page.goto(`${pageOrigin}/model-chat/`);
  await expect(page.locator("body")).toHaveAttribute("data-state", "unreachable");
  await expect(page.locator("#message")).toContainText("isn't reachable");
  await expect(page.getByRole("link", { name: "open Model Chat" })).toHaveAttribute("href", `${live}/`);
  await expect(page.getByRole("button", { name: "Check again" })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "test-results/stable-link-unreachable-mobile.png" });
  up = true;
  await page.clock.fastForward(16_000);
  await expect(page).toHaveURL(`${live}/`);
  await page.setViewportSize({ width: 1280, height: 720 });

  // Marked offline by tunnel:stop.
  await page.unrouteAll();
  await tunnel(page, () => true);
  await publish(page, { online: false, url: null, updatedAt: "2026-11-11T00:00:00Z" });
  await page.goto(`${pageOrigin}/model-chat/`);
  await expect(page.locator("body")).toHaveAttribute("data-state", "offline");
  await expect(page.locator("#message")).toContainText("offline");
  await expect(page.locator("#fallback")).toBeHidden();
  await page.screenshot({ path: "test-results/stable-link-offline-desktop.png" });
  await expect(page.getByRole("button", { name: "Check again" })).toBeVisible();
  await page.unroute("**/model-chat/link.json*");
  await publish(page, { online: true, url: live });
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(page).toHaveURL(`${live}/`);
});

test("the shareable link never forwards to or probes anything other than an exact HTTPS Quick Tunnel origin", async ({ page }) => {
  const contacted: string[] = [];
  page.on("request", request => { if (!request.url().startsWith(pageOrigin)) contacted.push(request.url()); });
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, route => route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": "*" }, contentType: "application/json", body: '{"ok":true}' }));
  for (const url of [
    "https://evil.test", "http://good-link.trycloudflare.com", "https://api.trycloudflare.com", "https://good-link.trycloudflare.com.evil.test",
    "https://good-link.trycloudflare.com/phish", "javascript:alert(1)", 42,
  ]) {
    await page.unroute("**/model-chat/link.json*");
    await publish(page, { online: true, url });
    await page.goto(`${pageOrigin}/model-chat/`);
    await expect(page.locator("body")).toHaveAttribute("data-state", "offline");
    expect(page.url()).toBe(`${pageOrigin}/model-chat/`);
    await expect(page.locator("#fallback")).toBeHidden();
  }
  expect(contacted).toEqual([]);
  await page.unroute("**/model-chat/link.json*");
  await page.route("**/model-chat/link.json*", route => route.fulfill({ status: 404, body: "" }));
  await page.goto(`${pageOrigin}/model-chat/`);
  await expect(page.locator("body")).toHaveAttribute("data-state", "unavailable");
});

test("the shareable link installs as an app: manifest, icons, Install offer, iPhone steps, never a stale link and an offline page", async () => {
  test.setTimeout(180_000);
  // A normal (not incognito) profile, so Chrome judges installability as it would on a phone.
  const profile = mkdtempSync(path.join(os.tmpdir(), "mc-install-"));
  const android = await chromium.launchPersistentContext(profile, { channel: "msedge", viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2.6,
    userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36" });
  const page = android.pages()[0] ?? await android.newPage();
  await tunnel(page, () => true);
  await publish(page, { online: true, url: live, updatedAt: "2026-12-01T00:00:00Z" });
  // ?install stays on the page with install guidance instead of forwarding.
  await page.goto(`${pageOrigin}/model-chat/?install`);
  await expect(page.locator("body")).toHaveAttribute("data-mode", "install");
  await expect(page.getByRole("heading", { name: "Install Model Chat on this phone" })).toBeVisible();
  await expect(page.locator("#install-other, #install-ready").filter({ visible: true })).toHaveCount(1, { timeout: 5000 });
  await expect(page.getByText("When Model Chat moves to a new address, sign in again.")).toBeVisible();
  expect(page.url()).toBe(`${pageOrigin}/model-chat/?install`);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.screenshot({ path: "test-results/stable-link-install-android.png" });
  // Chrome's own check: installable, with the manifest as published.
  const cdp = await android.newCDPSession(page);
  expect((await cdp.send("Page.getInstallabilityErrors")).installabilityErrors).toEqual([]);
  const manifest = await (await page.request.get(`${pageOrigin}/model-chat/manifest.webmanifest`)).json();
  expect(manifest).toMatchObject({ name: "Model Chat", short_name: "Model Chat", start_url: "./", scope: "./", display: "standalone", background_color: "#131412", theme_color: "#131412" });
  for (const icon of manifest.icons as { src: string; sizes: string; purpose: string }[]) {
    const response = await page.request.get(`${pageOrigin}/model-chat/${icon.src}`);
    expect(response.headers()["content-type"]).toBe("image/png");
    const meta = await sharp(await response.body()).metadata();
    expect(`${meta.width}x${meta.height}`).toBe(icon.sizes);
  }
  expect(manifest.icons.map((icon: { sizes: string; purpose: string }) => `${icon.sizes} ${icon.purpose}`).sort()).toEqual(["192x192 any", "192x192 maskable", "512x512 any", "512x512 maskable"]);
  // With the service worker in charge, the address is always looked up fresh: a new link is followed at once.
  await page.goto(`${pageOrigin}/model-chat/`);
  await expect(page).toHaveURL(`${live}/`);
  const moved = "https://moved-link.trycloudflare.com";
  await page.unroute("**/model-chat/link.json*");
  await publish(page, { online: true, url: moved, updatedAt: "2026-12-01T01:00:00Z" });
  await page.goto(`${pageOrigin}/model-chat/`);
  await expect(page).toHaveURL(`${moved}/`);
  // No network: the saved page opens and says it couldn't load the link (it checks again by itself).
  await page.unrouteAll();
  await android.setOffline(true);
  await page.goto(`${pageOrigin}/model-chat/`);
  await expect(page.locator("body")).toHaveAttribute("data-state", "unavailable");
  await expect(page.locator("#message")).toContainText("Couldn't load the current link");
  await page.screenshot({ path: "test-results/stable-link-offline-installed.png" });
  await android.close();
  rmSync(profile, { recursive: true, force: true });

  // iPhone Safari: the Add to Home Screen steps, an apple-touch-icon and the web-app tags.
  const engine = await webkit.launch({ channel: "" });
  try {
    const iphone = await engine.newContext({ ...devices["iPhone 15"] });
    const ios = await iphone.newPage();
    await publish(ios, { online: true, url: live });
    await ios.goto(`${pageOrigin}/model-chat/?install`);
    await expect(ios.locator("#install-ios")).toBeVisible();
    await expect(ios.locator("#install-ios")).toContainText("Add to Home Screen");
    await expect(ios.locator("#install-other")).toBeHidden();
    await expect(ios.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", "apple-touch-icon.png");
    await expect(ios.locator('meta[name="apple-mobile-web-app-capable"]')).toHaveAttribute("content", "yes");
    await expect(ios.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute("content", "Model Chat");
    const icon = await ios.request.get(`${pageOrigin}/model-chat/apple-touch-icon.png`);
    const meta = await sharp(await icon.body()).metadata();
    expect([meta.width, meta.height, meta.hasAlpha]).toEqual([180, 180, false]);
    await ios.screenshot({ path: "test-results/stable-link-install-iphone.png" });
    await iphone.close();
    // Opened from the home screen (iOS may have saved the ?install address), it forwards to Model Chat as usual.
    const homeScreen = await engine.newContext({ ...devices["iPhone 15"] });
    await homeScreen.addInitScript(() => Object.defineProperty(Navigator.prototype, "standalone", { get: () => true }));
    const app = await homeScreen.newPage();
    await tunnel(app, () => true);
    await publish(app, { online: true, url: live });
    await app.goto(`${pageOrigin}/model-chat/?install`);
    await expect(app).toHaveURL(`${live}/`);
    await homeScreen.close();
  } finally { await engine.close(); }
});
