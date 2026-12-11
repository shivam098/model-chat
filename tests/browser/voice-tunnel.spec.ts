import { test, expect, devices, webkit, type Browser, type BrowserContext, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";

/**
 * Opt-in: voice chat through the real shareable link in WebKit (Safari's engine) at iPhone size, as in Safari and as the home-screen
 * app (emulated: its own cookie jar and standalone display). WebKit on Windows has no Web Audio or microphone, so sound and the
 * microphone are stubbed; everything up to listening is real: the Pages forward, sign-up and sign-in, the voice session and the
 * diagnostic, each checked to be accepted with the sign-in cookie. No speech engine work or Copilot request is made.
 *
 *   VOICE_TUNNEL_URL=https://shivam098.github.io/model-chat/   the link to open
 *   VOICE_TUNNEL_DB=<path to the server's model-chat.db>        optional: removes the test account afterwards
 *   VOICE_TUNNEL_SCREENS_DIR=<folder>                           optional: screenshots
 */
const link = process.env.VOICE_TUNNEL_URL;
const shots = process.env.VOICE_TUNNEL_SCREENS_DIR;
const email = `voice-tunnel-${randomUUID()}@example.test`;
const password = "Test-only password! 70415";
test.describe.configure({ mode: "serial" });
test.skip(!link, "Set VOICE_TUNNEL_URL to the shareable link to run this.");
let browser: Browser;

test.beforeAll(async () => { browser = await webkit.launch(); });
test.afterAll(async () => {
  await browser?.close();
  if (!process.env.VOICE_TUNNEL_DB) { if (link) console.log(`Test account left on the server: ${email}`); return; }
  const db = new Database(process.env.VOICE_TUNNEL_DB);
  try { db.pragma("busy_timeout = 5000"); db.prepare("DELETE FROM user WHERE email=?").run(email); } finally { db.close(); }
});

/** Sound and a microphone for WebKit on Windows: a running AudioContext whose worklet delivers 20 ms blocks of silence. */
function fakeAudio() {
  class Node { connect() { return this; } disconnect() { /* Nothing connected. */ } }
  class Buffer { data: Float32Array; duration: number; constructor(_channels: number, public length: number, public sampleRate: number) { this.data = new Float32Array(length); this.duration = length / sampleRate; } getChannelData() { return this.data; } }
  class Source extends Node { buffer = null; onended: (() => void) | null = null; start() { setTimeout(() => this.onended?.(), 10); } stop() { /* Finished. */ } }
  class Context extends EventTarget {
    state = "running"; sampleRate = 48_000; currentTime = 0; baseLatency = 0; outputLatency = 0; destination = new Node();
    audioWorklet = { addModule: async () => undefined };
    constructor() { super(); const began = performance.now(); setInterval(() => { this.currentTime = (performance.now() - began) / 1000; }, 20); }
    resume() { return Promise.resolve(); }
    close() { this.state = "closed"; return Promise.resolve(); }
    createGain() { return Object.assign(new Node(), { gain: { value: 1 } }); }
    createAnalyser() { return Object.assign(new Node(), { fftSize: 1024, getFloatTimeDomainData: (wave: Float32Array) => wave.fill(0) }); }
    createBuffer(channels: number, length: number, rate: number) { return new Buffer(channels, length, rate); }
    createBufferSource() { return new Source(); }
    createMediaStreamSource() { return new Node(); }
    createScriptProcessor() { return new Node(); }
    getOutputTimestamp() { return { contextTime: this.currentTime, performanceTime: performance.now() }; }
  }
  class Worklet extends Node {
    port: { onmessage: ((event: { data: Float32Array }) => void) | null; postMessage(): void } = { onmessage: null, postMessage() { /* Nowhere. */ } };
    constructor() { super(); setInterval(() => this.port.onmessage?.({ data: new Float32Array(960) }), 20); }
  }
  class Track extends EventTarget { kind = "audio"; enabled = true; readyState = "live"; onended = null; onmute = null; stop() { this.readyState = "ended"; } }
  Object.assign(window, { AudioContext: Context, webkitAudioContext: Context, AudioWorkletNode: Worklet });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
    getUserMedia: async () => { const track = new Track(); return { getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [] }; },
    enumerateDevices: async () => [{ kind: "audioinput", deviceId: "fake", groupId: "fake" }],
    addEventListener() { /* No device changes. */ }, removeEventListener() { /* None added. */ },
  } });
}
/** The home-screen app: standalone display, as iOS reports it. */
function standalone() {
  Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
  const real = window.matchMedia.bind(window);
  window.matchMedia = query => query.includes("display-mode: standalone") ? { ...real(query), matches: true, media: query } as MediaQueryList : real(query);
}
async function phone(home: boolean) {
  const context = await browser.newContext({ ...devices["iPhone 15"] });
  await context.addInitScript(fakeAudio);
  if (home) await context.addInitScript(standalone);
  return context;
}
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}
/** Opens voice chat and checks every request it makes is accepted (so the sign-in cookie reached the server through the tunnel). */
async function talk(context: BrowserContext, page: Page, label: string) {
  const answered: { what: string; status: number }[] = [];
  page.on("response", response => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith("/api/voice/")) answered.push({ what: `${response.request().method()} ${pathname.replace(/[0-9a-f-]{36}/, ":id")}`, status: response.status() });
  });
  const button = page.getByRole("button", { name: "Voice chat", exact: true });
  await expect(button).toBeEnabled({ timeout: 60_000 });
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Voice chat" });
  await expect(dialog.getByRole("status").first()).toHaveText(/^Listening/, { timeout: 30_000 });
  await shot(page, `${label}-listening`);
  await expect.poll(() => answered.map(item => `${item.what} ${item.status}`)).toEqual(expect.arrayContaining(["POST /api/voice/sessions 200", "POST /api/voice/diagnostic 200"]));
  await dialog.getByRole("button", { name: "End voice chat" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => answered.some(item => item.what === "DELETE /api/voice/sessions/:id" && item.status === 200)).toBe(true);
  expect(answered.filter(item => item.status >= 400)).toEqual([]);
  // (WebKit on Windows reports every cookie as SameSite=None, so the attribute is checked in the server's Set-Cookie instead.)
  expect((await context.cookies()).find(item => /session_token/.test(item.name))).toMatchObject({ httpOnly: true, secure: true });
}
/** The sign-in cookie as the server sets it: HttpOnly, Secure, SameSite=Strict. */
function sessionCookie(page: Page, route: string) {
  return page.waitForResponse(response => new URL(response.url()).pathname === route && response.ok(), { timeout: 60_000 })
    .then(response => response.headerValue("set-cookie"))
    .then(header => expect(header ?? "").toMatch(/session_token=[^;]+;.*(?=.*HttpOnly)(?=.*Secure)(?=.*SameSite=Strict)/i));
}

test("Safari at iPhone size: sign up through the shareable link, then voice chat connects with the sign-in cookie", async () => {
  const context = await phone(false);
  const page = await context.newPage();
  await page.goto(link!);
  await page.getByRole("button", { name: "Create an account", exact: true }).click({ timeout: 60_000 });
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  const cookie = sessionCookie(page, "/api/auth/sign-up/email");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await cookie;
  await expect(page.getByRole("heading", { name: "Start with a question or a file" })).toBeVisible({ timeout: 60_000 });
  expect(new URL(page.url()).hostname).toMatch(/\.trycloudflare\.com$/);
  await talk(context, page, "safari");
  await context.close();
});

test("the home-screen app (its own sign-in): sign in, then voice chat connects the same way", async () => {
  const context = await phone(true);
  const page = await context.newPage();
  await page.goto(link!);
  await page.getByLabel("Email", { exact: true }).fill(email, { timeout: 60_000 });
  await page.getByLabel("Password", { exact: true }).fill(password);
  const cookie = sessionCookie(page, "/api/auth/sign-in/email");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await cookie;
  await expect(page.getByRole("heading", { name: "Start with a question or a file" })).toBeVisible({ timeout: 60_000 });
  expect(await page.evaluate(() => window.matchMedia("(display-mode: standalone)").matches)).toBe(true);
  await talk(context, page, "home-screen");
  await context.close();
});
