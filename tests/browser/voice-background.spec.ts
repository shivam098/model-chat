import { test, expect, chromium, type Browser, type BrowserContextOptions, type Page, type Route } from "@playwright/test";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { signUp } from "./accounts";

/**
 * Voice chat in the background and when it can't start, at phone size in Chromium with its fake microphone (silence), a stubbed
 * voice session and a stubbed model list (no speech engine or Copilot request). The page's visibility is driven from the test, as
 * real backgrounding can't be: an iPhone pauses and resumes by itself on return; Android carries on, and pauses only if its browser
 * mutes the microphone. Failures before listening (an expired sign-in, the tunnel's 502, no answer) keep the view open with the
 * reason and the right button; taps the app can't act on say why. Diagnostics go to the real server and are checked in its audit.
 */
const data = process.env.MODEL_CHAT_TEST_DATA_DIR!;
const shots = process.env.VOICE_BACKGROUND_SCREENS_DIR;
const email = `voice-background-${randomUUID()}@example.test`;
const password = "Test-only password! 51937";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const phone = (userAgent: string): BrowserContextOptions => ({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, userAgent });
let browser: Browser;
let storage: Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["storageState"]>>;
type Diagnostic = { outcome: string; step: string; error: string | null; device: string };
type Harness = Window & { __setHidden(hidden: boolean): void; __streams: MediaStream[]; __modelChatVoice?: { state: string } };

test.beforeAll(async () => {
  const silent = path.join(data, "voice-background-silence.wav");
  const pcm = Buffer.alloc(16_000 * 2 * 120);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVE", 8); header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  mkdirSync(data, { recursive: true });
  writeFileSync(silent, Buffer.concat([header, pcm]));
  browser = await chromium.launch({ channel: "msedge", args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${silent}`] });
  const context = await browser.newContext({ baseURL: "http://127.0.0.1:3211" });
  await signUp(await context.newPage(), email, password);
  storage = await context.storageState();
  await context.close();
});
test.afterAll(async () => { await browser?.close(); });

/**
 * The app at phone size with the page's visibility under the test's control (`__setHidden`) and every microphone stream kept
 * (`__streams`). `session` answers the voice-session requests; by default a new session, and "still open" for the return check.
 */
async function open(userAgent: string, options: { session?: (route: Route) => unknown; models?: unknown[]; init?: () => void; voice?: boolean } = {}) {
  const context = await browser.newContext({ baseURL: "http://127.0.0.1:3211", storageState: storage, permissions: ["microphone"], ...phone(userAgent) });
  await context.addInitScript(() => {
    let hidden = false;
    Object.defineProperty(Document.prototype, "visibilityState", { configurable: true, get() { return hidden ? "hidden" : "visible"; } });
    Object.defineProperty(Document.prototype, "hidden", { configurable: true, get() { return hidden; } });
    const host = window as unknown as Harness;
    host.__setHidden = value => { hidden = value; document.dispatchEvent(new Event("visibilitychange")); };
    host.__streams = [];
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => { const stream = await real(constraints); host.__streams.push(stream); return stream; };
  });
  if (options.init) await context.addInitScript(options.init);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const sent: Diagnostic[] = [];
  const dictation: { outcome: string; heard: boolean; error: string | null }[] = [];
  page.on("request", request => {
    if (request.url().endsWith("/api/voice/diagnostic")) sent.push(JSON.parse(request.postData() || "{}"));
    if (request.url().endsWith("/api/voice/dictation")) dictation.push(JSON.parse(request.postData() || "{}"));
  });
  const calls: string[] = [];
  await page.route("**/api/voice", route => route.request().method() === "GET"
    ? route.fulfill({ json: options.voice === false ? { available: false, reason: "Not set up here.", voices: [], defaultVoice: null, webSearch: false }
      : { available: true, reason: null, voices: [{ id: "female-1", name: "Test voice", languages: ["en"], gender: "female" }], defaultVoice: "female-1", webSearch: false } })
    : route.continue());
  await page.route("**/api/models**", route => route.fulfill({ json: { models: options.models ?? [{ id: "test-model", name: "Test model", vision: true, multiplier: 1 }] } }));
  await page.route("**/api/chats/*/voice", route => route.fulfill({ status: 503, json: { error: "Not in this test." } }));
  await page.route("**/api/voice/sessions**", route => {
    const { pathname } = new URL(route.request().url());
    calls.push(`${route.request().method()} ${pathname.replace(/[0-9a-f-]{36}/, ":id")}`);
    if (options.session) return options.session(route);
    return route.fulfill({ json: pathname.endsWith("/sessions") ? { sessionId: randomUUID() } : { ok: true } });
  });
  await page.goto("/");
  const button = page.getByRole("button", { name: "Voice chat", exact: true });
  const dialog = page.getByRole("dialog", { name: "Voice chat" });
  return { page, button, dialog, sent, dictation, calls, errors };
}
async function start(page: Page) {
  const button = page.getByRole("button", { name: "Voice chat", exact: true });
  await expect(button).toBeEnabled({ timeout: 30_000 });
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Voice chat" });
  await expect(dialog).toBeVisible();
  return dialog;
}
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}
const status = (dialog: ReturnType<Page["getByRole"]>) => dialog.getByRole("status").first();
const setHidden = (page: Page, hidden: boolean) => page.evaluate(value => (window as unknown as Harness).__setHidden(value), hidden);
const micState = (page: Page) => page.evaluate(() => {
  const streams = (window as unknown as Harness).__streams;
  return { streams: streams.length, last: streams.at(-1)?.getAudioTracks()[0]?.readyState ?? null };
});

test("Android: voice chat keeps listening in the background; if the browser mutes the microphone it pauses, and resumes on return", async () => {
  const { page, calls, errors } = await open(ANDROID);
  const dialog = await start(page);
  await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 15_000 });
  await expect(dialog.locator(".voice-away-note")).toHaveCount(0);
  await setHidden(page, true);
  await page.waitForTimeout(1500);
  await expect(status(dialog)).toHaveText(/^Listening/);
  expect(await micState(page)).toEqual({ streams: 1, last: "live" });
  expect(await page.evaluate(() => (window as unknown as Harness).__modelChatVoice?.state)).toBe("listening");
  // The browser stops delivering microphone audio after all (Android when the screen locks).
  await page.evaluate(() => (window as unknown as Harness).__streams[0].getAudioTracks()[0].dispatchEvent(new Event("mute")));
  await expect(status(dialog)).toHaveText(/^Paused/);
  expect(await micState(page)).toEqual({ streams: 1, last: "ended" });
  await setHidden(page, false);
  await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 15_000 });
  expect(await micState(page)).toEqual({ streams: 2, last: "live" });
  // The same voice session throughout: checked on return, never deleted.
  expect(calls).toEqual(["POST /api/voice/sessions", "GET /api/voice/sessions/:id"]);
  expect(errors).toEqual([]);
  await page.context().close();
});

test("Android: the notification's Pause and Play pause and continue voice chat, also in the background", async () => {
  const { page, errors } = await open(ANDROID, { init: () => {
    const host = window as unknown as { __media: Record<string, () => void> };
    host.__media = {};
    const set = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
    navigator.mediaSession.setActionHandler = (action, handler) => {
      if (handler) host.__media[action] = () => handler({ action } as MediaSessionActionDetails); else delete host.__media[action];
      set(action, handler);
    };
  } });
  const dialog = await start(page);
  await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 15_000 });
  await setHidden(page, true);
  await page.evaluate(() => (window as unknown as { __media: Record<string, () => void> }).__media.pause());
  await expect(status(dialog)).toHaveText(/^Paused/);
  await page.evaluate(() => (window as unknown as { __media: Record<string, () => void> }).__media.play());
  await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 15_000 });
  expect(errors).toEqual([]);
  await page.context().close();
});

test("iPhone: voice chat pauses in the background and resumes by itself on return, keeping its session", async () => {
  const { page, calls, errors } = await open(IPHONE);
  const dialog = await start(page);
  await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 15_000 });
  await expect(dialog.locator(".voice-away-note")).toHaveText(/On iPhone, listening pauses while Model Chat isn.t on screen/);
  await shot(page, "01-iphone-listening-with-note");
  await setHidden(page, true);
  await expect(status(dialog)).toHaveText(/^Paused/);
  expect(await micState(page)).toEqual({ streams: 1, last: "ended" });
  // A page hide that isn't a back-forward cache entry (iOS may send one when switching apps) leaves the session alone.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false })));
  await shot(page, "02-iphone-paused-in-background");
  await setHidden(page, false);
  await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 15_000 });
  expect(await micState(page)).toEqual({ streams: 2, last: "live" });
  expect(calls).toEqual(["POST /api/voice/sessions", "GET /api/voice/sessions/:id"]);
  await shot(page, "03-iphone-listening-after-return");
  expect(errors).toEqual([]);
  await page.context().close();
});

test("iPhone: a voice session that ended while the page was away is replaced on return", async () => {
  const { page, calls } = await open(IPHONE, {
    session: route => {
      const { pathname } = new URL(route.request().url());
      if (route.request().method() === "GET") return route.fulfill({ status: 404, json: { error: "This voice session ended. Start voice mode again." } });
      return route.fulfill({ json: pathname.endsWith("/sessions") ? { sessionId: randomUUID() } : { ok: true } });
    },
  });
  const dialog = await start(page);
  await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 15_000 });
  await setHidden(page, true);
  await expect(status(dialog)).toHaveText(/^Paused/);
  await setHidden(page, false);
  await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 15_000 });
  expect(calls).toEqual(["POST /api/voice/sessions", "GET /api/voice/sessions/:id", "POST /api/voice/sessions"]);
  await page.context().close();
});

test("an expired sign-in keeps the voice view open with Sign in again, and records where it stopped", async () => {
  const { page, sent } = await open(IPHONE, { session: route => route.fulfill({ status: 401, json: { error: "Sign in to continue." } }) });
  const dialog = await start(page);
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("Your sign-in on this phone has expired. Sign in again", { timeout: 15_000 });
  await expect(alert.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await shot(page, "04-iphone-sign-in-expired");
  await expect.poll(() => sent.find(item => item.outcome === "failed")).toMatchObject({ step: "session", error: "http_401", device: "iphone" });
  await alert.getByRole("button", { name: "Sign in again" }).click();
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
  await page.context().close();
});

test("a server that isn't answering (the tunnel's 502 page) says so; Try again connects once it's back", async () => {
  let down = true;
  const { page, sent } = await open(IPHONE, {
    session: route => down ? route.fulfill({ status: 502, contentType: "text/html", body: "<html><body>Bad gateway</body></html>" })
      : route.fulfill({ json: new URL(route.request().url()).pathname.endsWith("/sessions") ? { sessionId: randomUUID() } : { ok: true } }),
  });
  const dialog = await start(page);
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("Model Chat's server isn't answering", { timeout: 20_000 });
  await shot(page, "05-iphone-server-not-answering");
  await expect.poll(() => sent.find(item => item.outcome === "failed")).toMatchObject({ step: "session", error: "SyntaxError" });
  down = false;
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(status(dialog)).toHaveText(/^Listening/, { timeout: 15_000 });
  await page.context().close();
});

test("a voice session that never answers stops after 20 seconds with the reason, instead of connecting forever", async () => {
  const { page, sent } = await open(ANDROID, { session: () => undefined });
  const dialog = await start(page);
  await expect(dialog.locator(".voice-hint")).toHaveText(/^Starting voice chat/);
  await expect(dialog.getByRole("alert")).toContainText("didn't answer within 20 seconds", { timeout: 30_000 });
  await expect(dialog.getByRole("alert").getByRole("button", { name: "Try again" })).toBeVisible();
  await expect.poll(() => sent.find(item => item.outcome === "failed")).toMatchObject({ step: "session", error: "TimeoutError", device: "phone" });
  await page.context().close();
});

test("a tap on Voice chat that can't start it says why and is recorded", async () => {
  const { page, button, dialog, sent } = await open(IPHONE, { models: [] });
  // Once the chat and the (empty) model list have loaded, the button says why it can't start.
  await expect(button).toHaveAttribute("title", /Copilot models/, { timeout: 30_000 });
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await button.click({ force: true });
  await expect(page.locator(".notice")).toContainText("can't reach your Copilot models");
  await expect(dialog).toHaveCount(0);
  await shot(page, "06-iphone-voice-blocked-explained");
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ outcome: "blocked", step: "models", error: null, device: "iphone" });
  await page.context().close();
});

test("the browser's Dictate (no speech engine on this PC) that stops without hearing anything says so", async () => {
  const { page, dictation } = await open(IPHONE, {
    voice: false,
    init: () => {
      // Safari's speech recognition ending at once without a result, as it can on an iPhone.
      class Quiet { lang = ""; interimResults = false; continuous = false; onresult = null; onerror = null; onend: (() => void) | null = null;
        start() { setTimeout(() => this.onend?.(), 300); } stop() { this.onend?.(); } abort() { /* Nothing running. */ } }
      Object.assign(window, { SpeechRecognition: Quiet, webkitSpeechRecognition: Quiet });
    },
  });
  const dictate = page.getByRole("button", { name: "Dictate", exact: true });
  await expect(dictate).toBeEnabled({ timeout: 30_000 });
  await dictate.click();
  await page.getByRole("button", { name: "I understand" }).click();
  await dictate.click();
  await expect(page.locator(".notice")).toContainText("Dictation stopped without hearing anything");
  // Voice chat isn't available here either, so there's no pointer to it.
  await expect(page.locator(".notice")).not.toContainText("Voice chat");
  await shot(page, "07-iphone-dictation-heard-nothing");
  await expect.poll(() => dictation.length).toBe(1);
  expect(dictation[0]).toMatchObject({ outcome: "ended", engine: "browser", heard: false, error: null });
  await page.context().close();
});

test("the host audits these attempts by name and number only, and a refused request by its method and route", async () => {
  // Not signed in: refused, and the audit says what was called (no IDs).
  const anonymous = await browser.newContext({ baseURL: "http://127.0.0.1:3211" });
  const page = await anonymous.newPage();
  await page.goto("/");
  expect(await page.evaluate(() => fetch("/api/voice/sessions", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } }).then(response => response.status))).toBe(401);
  await anonymous.close();
  const db = new Database(path.join(data, "model-chat.db"), { readonly: true });
  try {
    const user = db.prepare("SELECT id FROM user WHERE email=?").get(email) as { id: string };
    const rows = db.prepare("SELECT action,outcome,reason FROM app_audit WHERE subjectId=? AND action IN ('voice.connect','voice.dictation') ORDER BY at").all(user.id) as { action: string; outcome: string; reason: string }[];
    expect(rows.some(row => row.action === "voice.connect" && row.outcome === "denied" && row.reason.startsWith("blocked step=models error=- "))).toBe(true);
    expect(rows.some(row => row.action === "voice.connect" && row.reason.startsWith("failed step=session error=TimeoutError "))).toBe(true);
    expect(rows.some(row => row.action === "voice.dictation" && row.reason.startsWith("ended error=- ") && row.reason.includes(" heard=0 "))).toBe(true);
    for (const row of rows.filter(item => item.action === "voice.connect")) {
      expect(row.reason).toMatch(/^(connected|failed|abandoned|blocked) step=\w+ error=[\w-]+ ms=\d+ rate=[\d-]+ audio=[\w-]+ capture=[\w-]+ fallback=[\w-]+ frames=\d+ standalone=[01] device=(iphone|phone|computer) session=[01] type=[\w-]+ sstate=[\w-]+$/);
    }
    const refused = db.prepare("SELECT reason FROM app_audit WHERE action='workspace.request' AND outcome='denied' ORDER BY rowid DESC LIMIT 20").all() as { reason: string }[];
    expect(refused.map(row => row.reason)).toContain("http_401 POST /api/voice/sessions client=desktop");
  } finally { db.close(); }
});
