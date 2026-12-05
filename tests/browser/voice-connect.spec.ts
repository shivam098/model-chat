import { test, expect, chromium, devices, webkit, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Opening voice mode when the browser's sound misbehaves, as on iPhones: sound that stays asleep until a tap, an audio worklet that
 * never loads or never delivers sound, a microphone prompt left unanswered or refused, and 44.1/48 kHz input. The microphone is
 * Chromium's fake one playing silence and the voice session is stubbed, so no speech engine or Copilot request is involved.
 * The connect diagnostics go to the real server and are checked in its audit. The model list is stubbed too, so no Copilot sign-in
 * is needed. VOICE_CONNECT_ENGINE=webkit runs it in WebKit (Safari's engine) at iPhone size: the macOS CI job does, since WebKit
 * on Windows has no Web Audio at all.
 */
const data = process.env.MODEL_CHAT_TEST_DATA_DIR!;
const shots = process.env.VOICE_CONNECT_SCREENS_DIR;
const email = `voice-connect-${randomUUID()}@example.test`;
const password = "Test-only password! 48291";
const engine = process.env.VOICE_CONNECT_ENGINE === "webkit" ? "webkit" : "chromium";
const PHONE: BrowserContextOptions = engine === "webkit"
  ? { ...devices["iPhone 15"] }
  : { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 };
let browser: Browser;
let storage: Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["storageState"]>>;

type Diagnostic = { outcome: string; step: string; error: string | null; sampleRate: number | null; capture: string | null; fallback: string | null; frames: number };

test.beforeAll(async () => {
  const silent = path.join(data, "voice-connect-silence.wav");
  const pcm = Buffer.alloc(16_000 * 2 * 120);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVE", 8); header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  mkdirSync(data, { recursive: true });
  writeFileSync(silent, Buffer.concat([header, pcm]));
  browser = engine === "webkit" ? await webkit.launch()
    : await chromium.launch({ channel: "msedge", args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${silent}`] });
  // One account for every case (sign-ups are rate-limited).
  const context = await browser.newContext({ baseURL: "http://127.0.0.1:3211" });
  const page = await context.newPage();
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account", exact: true }).click();
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Start with a question or a file" })).toBeVisible({ timeout: 30_000 });
  storage = await context.storageState();
  await context.close();
});
test.afterAll(async () => { await browser?.close(); });

/** Voice mode with a stubbed session (no speech engine) and the given browser quirk; returns the page and the diagnostics it sent. */
async function voicePage(quirk: (() => void) | string, phone = false) {
  const context = await browser.newContext({ baseURL: "http://127.0.0.1:3211", storageState: storage, permissions: ["microphone"],
    ...(phone || engine === "webkit" ? PHONE : { viewport: { width: 1280, height: 800 } }) });
  await context.addInitScript(quirk);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const sent: Diagnostic[] = [];
  page.on("request", request => { if (request.url().endsWith("/api/voice/diagnostic")) sent.push(JSON.parse(request.postData() || "{}")); });
  await page.route("**/api/voice", route => route.request().method() === "GET"
    ? route.fulfill({ json: { available: true, reason: null, voices: [{ id: "female-1", name: "Test voice", languages: ["en"], gender: "female" }], defaultVoice: "female-1", webSearch: false } })
    : route.continue());
  await page.route("**/api/models**", route => route.fulfill({ json: { models: [{ id: "test-model", name: "Test model", vision: true, multiplier: 1 }] } }));
  // A sound from a mock microphone must never become a real turn.
  await page.route("**/api/chats/*/voice", route => route.fulfill({ status: 503, json: { error: "Not in this test." } }));
  await page.route("**/api/voice/sessions**", route => route.fulfill({ json: route.request().method() === "POST" && route.request().url().endsWith("/sessions") ? { sessionId: randomUUID() } : { ok: true } }));
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Voice chat", exact: true })).toBeEnabled({ timeout: 30_000 });
  await page.getByRole("button", { name: "Voice chat", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Voice chat" });
  await expect(dialog).toBeVisible();
  return { page, dialog, sent, errors };
}
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}
const status = (dialog: ReturnType<Page["getByRole"]>) => dialog.getByRole("status").first();

test("sound that stays asleep after the microphone opens asks for a tap on the circle, then listens", async () => {
  const { page, dialog, sent, errors } = await voicePage(() => {
    // An iPhone after the microphone interrupted its sound: the context reports itself suspended until a tap on the circle.
    let awake = false;
    const real = Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, "state")!;
    Object.defineProperty(BaseAudioContext.prototype, "state", { configurable: true, get() { return awake ? real.get!.call(this) : "suspended"; } });
    document.addEventListener("click", event => { if ((event.target as Element | null)?.closest?.(".voice-orb")) awake = true; }, true);
  }, true);
  await expect(status(dialog)).toHaveText("Tap to start listening", { timeout: 10_000 });
  await expect(dialog.locator(".voice-hint")).toHaveText(/^The browser paused sound\. Tapping the circle turns it on\.( ·\s\d+\ss)?$/);
  await shot(page, "01-phone-tap-to-start");
  await dialog.getByRole("button", { name: "Start listening" }).click();
  await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 10_000 });
  await shot(page, "02-phone-listening-after-tap");
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ outcome: "connected", step: "sound", capture: "audioworklet", fallback: null });
  expect(sent[0].frames).toBeGreaterThan(0);
  expect(errors).toEqual([]);
  await page.context().close();
});

test("an audio worklet that never loads falls back to the ScriptProcessor", async () => {
  const { page, dialog, sent, errors } = await voicePage(() => { AudioWorklet.prototype.addModule = () => new Promise<void>(() => undefined); });
  await expect(dialog.locator(".voice-hint")).toHaveText(/^Starting audio processing/, { timeout: 5_000 });
  await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 15_000 });
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ outcome: "connected", capture: "scriptprocessor", fallback: "TimeoutError" });
  expect(errors).toEqual([]);
  await page.context().close();
});

test("an audio worklet that loads but never delivers sound is replaced by the ScriptProcessor", async () => {
  const { page, dialog, sent, errors } = await voicePage(() => {
    const dead = { onmessage: null, postMessage() { /* nowhere */ } };
    Object.defineProperty(AudioWorkletNode.prototype, "port", { configurable: true, get: () => dead });
  });
  await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 15_000 });
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ outcome: "connected", capture: "scriptprocessor", fallback: "silent" });
  expect(errors).toEqual([]);
  await page.context().close();
});

for (const rate of [44_100, 48_000]) {
  test(`microphone input at ${rate / 1000} kHz connects and is captured`, async () => {
    const { page, dialog, sent } = await voicePage(`(() => {
      const Real = window.AudioContext;
      window.AudioContext = class extends Real { constructor(options) { super({ ...(options || {}), sampleRate: ${rate} }); } };
    })();`);
    await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 10_000 });
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ outcome: "connected", sampleRate: rate });
    expect(sent[0].frames).toBeGreaterThan(0);
    await page.context().close();
  });
}

test("an unanswered microphone prompt shows the step and the time; ending then is reported as abandoned there", async () => {
  const { page, dialog, sent } = await voicePage(() => { navigator.mediaDevices.getUserMedia = () => new Promise<MediaStream>(() => undefined); }, true);
  await expect(status(dialog)).toHaveText("Connecting…");
  await expect(dialog.locator(".voice-hint")).toHaveText(/^Waiting for the microphone\. Allow it if your browser asks\. ·\s[2-9]\ss$/, { timeout: 10_000 });
  await shot(page, "03-phone-waiting-for-microphone");
  await dialog.getByRole("button", { name: "End voice chat" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ outcome: "abandoned", step: "permission", error: null });
  await page.context().close();
});

test("a refused microphone says so and records the browser's error name", async () => {
  const { page, dialog, sent } = await voicePage(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("Permission denied", "NotAllowedError")); });
  await expect(dialog.getByRole("alert")).toContainText(/microphone/i);
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ outcome: "failed", step: "permission", error: "NotAllowedError" });
  await page.context().close();
});

test("the host audits every connect attempt with names and numbers only", async () => {
  const db = new Database(path.join(data, "model-chat.db"), { readonly: true });
  try {
    const user = db.prepare("SELECT id FROM user WHERE email=?").get(email) as { id: string };
    const rows = db.prepare("SELECT outcome,reason FROM app_audit WHERE subjectId=? AND action='voice.connect' ORDER BY at").all(user.id) as { outcome: string; reason: string }[];
    expect(rows.length).toBeGreaterThanOrEqual(7);
    for (const row of rows) expect(row.reason).toMatch(/^(connected|failed|abandoned) step=\w+ error=[\w-]+ ms=\d+ rate=[\d-]+ audio=[\w-]+ capture=[\w-]+ fallback=[\w-]+ frames=\d+ standalone=[01] device=(iphone|phone|computer)$/);
    expect(rows.some(row => row.outcome === "error" && row.reason.startsWith("failed step=permission error=NotAllowedError"))).toBe(true);
    expect(rows.some(row => row.outcome === "error" && row.reason.startsWith("abandoned step=permission"))).toBe(true);
  } finally { db.close(); }
});
