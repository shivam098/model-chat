import { test, expect, chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { signUp } from "./accounts";
import { pcmOf, silence, wav } from "./voice-audio";

/**
 * Answers keep speaking while the page is in the background, at iPhone size in Edge with an iPhone user agent. Safari's
 * navigator.audioSession (which lets a tap-started AudioContext play on in the background) is simulated, since Chromium has none, and
 * the page's visibility is driven from the test. Edge's fake microphone plays one spoken question (FLEURS); its spoken turn is answered
 * by a stubbed reply of three 2 s sentences, so no speech engine or Copilot request is involved. Checks: on hide only listening stops,
 * the answer goes on, the lock screen shows "Voice chat" and its Pause stops the speaking, listening comes back on return, Read aloud
 * reads on in the background, and voice.background reaches the server's audit. Real Safari can't run here.
 */
const data = process.env.MODEL_CHAT_TEST_DATA_DIR!;
const work = path.join(data, "voice-speaking-hidden");
const shots = process.env.VOICE_BACKGROUND_SCREENS_DIR;
const email = `voice-hidden-${randomUUID()}@example.test`;
const password = "Test-only password! 81630";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1";
const SENTENCE_S = 2;
let storage: Awaited<ReturnType<BrowserContext["storageState"]>>;
let question = "";
type Harness = Window & {
  __setHidden(hidden: boolean): void; __streams: MediaStream[]; __sessionTypes: string[]; __media: Record<string, () => void>;
  __modelChatVoice?: { state: string };
};

test.beforeAll(async () => {
  question = wav(work, "question", [pcmOf("en.wav", 3.73), silence(120)]);
  const browser = await chromium.launch({ channel: "msedge" });
  const context = await browser.newContext({ baseURL: "http://127.0.0.1:3211" });
  await signUp(await context.newPage(), email, password);
  storage = await context.storageState();
  await browser.close();
});

/** 2 s of a 440 Hz tone as base64 Int16 PCM at 24 kHz: one spoken sentence. */
function sentence() {
  const rate = 24_000;
  const samples = new Int16Array(rate * SENTENCE_S);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 8000);
  return Buffer.from(samples.buffer).toString("base64");
}
const SPEECH = sentence();

/** A browser of its own (the fake microphone's recording starts from the beginning), at iPhone size. */
async function open(options: { session?: boolean } = {}) {
  const browser: Browser = await chromium.launch({ channel: "msedge", args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${question}%noloop`, "--autoplay-policy=no-user-gesture-required"] });
  const context = await browser.newContext({ baseURL: "http://127.0.0.1:3211", storageState: storage, permissions: ["microphone"],
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, userAgent: IPHONE });
  await context.addInitScript((withSession: boolean) => {
    const host = window as unknown as Harness;
    let hidden = false;
    Object.defineProperty(Document.prototype, "visibilityState", { configurable: true, get() { return hidden ? "hidden" : "visible"; } });
    Object.defineProperty(Document.prototype, "hidden", { configurable: true, get() { return hidden; } });
    host.__setHidden = value => { hidden = value; document.dispatchEvent(new Event("visibilitychange")); };
    // Every microphone stream is kept; after the first (the spoken question), the microphone is silent, as a quiet room would be.
    host.__streams = [];
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      const stream = host.__streams.length ? new AudioContext().createMediaStreamDestination().stream : await real(constraints);
      host.__streams.push(stream);
      return stream;
    };
    // Safari's navigator.audioSession, recording every type the page sets.
    host.__sessionTypes = [];
    if (withSession) {
      let type = "auto";
      Object.defineProperty(navigator, "audioSession", { configurable: true, value: {
        get type() { return type; }, set type(value: string) { type = value; host.__sessionTypes.push(value); }, state: "active",
      } });
    }
    // The lock screen's controls, so the test can press them.
    host.__media = {};
    const setActionHandler = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
    navigator.mediaSession.setActionHandler = (action, handler) => {
      if (handler) host.__media[action] = () => handler({ action } as MediaSessionActionDetails); else delete host.__media[action];
      setActionHandler(action, handler);
    };
  }, options.session !== false);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const reports: Record<string, unknown>[] = [];
  page.on("request", request => { if (request.url().endsWith("/api/voice/background")) reports.push(JSON.parse(request.postData() || "{}")); });
  await page.route("**/api/voice", route => route.request().method() === "GET"
    ? route.fulfill({ json: { available: true, reason: null, voices: [{ id: "female-1", name: "Test voice", languages: ["en"], gender: "female" }], defaultVoice: "female-1", webSearch: false } })
    : route.continue());
  await page.route("**/api/models**", route => route.fulfill({ json: { models: [{ id: "test-model", name: "Test model", vision: true, multiplier: 1 }] } }));
  await page.route("**/api/voice/sessions**", route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith("/sessions") ? { sessionId: randomUUID() } : { ok: true } }));
  // The spoken turn's reply: the transcript, the answer's message, three sentences of speech, done.
  await page.route("**/api/chats/*/voice", route => {
    const chatId = new URL(route.request().url()).pathname.split("/")[3];
    const message = (role: string) => ({ id: randomUUID(), chatId, role, content: role === "user" ? "Question" : "Answer", model: "test-model", status: "streaming", error: null, createdAt: Date.now(), reasoning: "" });
    const assistant = message("assistant");
    const events = [
      { type: "transcript", text: "Many people don't think about dinosaurs.", language: "en" },
      { type: "start", user: message("user"), assistant },
      ...[0, 1, 2].map(index => ({ type: "speech", index, text: `Sentence ${index + 1}.`, pcm: SPEECH, sampleRate: 24_000 })),
      { type: "done", message: { ...assistant, status: "complete", content: "Sentence 1. Sentence 2. Sentence 3." } },
      { type: "timing", timing: {} },
      { type: "speech-done" },
    ];
    return route.fulfill({ contentType: "application/x-ndjson", body: events.map(event => JSON.stringify(event)).join("\n") + "\n" });
  });
  await page.goto("/");
  return { page, reports, errors, close: async () => { await context.close(); await browser.close(); } };
}
const state = (page: Page) => page.evaluate(() => (window as unknown as Harness).__modelChatVoice?.state);
const setHidden = (page: Page, hidden: boolean) => page.evaluate(value => (window as unknown as Harness).__setHidden(value), hidden);
const mics = (page: Page) => page.evaluate(() => (window as unknown as Harness).__streams.map(stream => stream.getAudioTracks()[0]?.readyState ?? "none"));
async function speaking(page: Page) {
  const button = page.getByRole("button", { name: "Voice chat", exact: true });
  await expect(button).toBeEnabled({ timeout: 30_000 });
  await button.click();
  await expect.poll(() => state(page), { timeout: 30_000 }).toBe("speaking");
}
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}

test("iPhone: hidden during an answer, only listening stops; the answer keeps speaking, and listening is back on return", async () => {
  const { page, reports, errors, close } = await open();
  await speaking(page);
  expect(await page.evaluate(() => (window as unknown as Harness).__sessionTypes)).toEqual(["play-and-record"]);
  await expect(page.getByRole("dialog", { name: "Voice chat" }).locator(".voice-away-note")).toHaveText(/answers keep speaking while Model Chat is in the background or the phone is locked/);
  expect(await page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe("Voice chat");
  await shot(page, "04-iphone-speaking-before-hide");
  await page.waitForTimeout(500);
  await setHidden(page, true);
  // The microphone is stopped; the answer isn't.
  expect(await mics(page)).toEqual(["ended"]);
  await page.waitForTimeout(2500);
  expect(await state(page)).toBe("speaking");
  await setHidden(page, false);
  // Back during the last sentence: the microphone is open again (talking interrupts as usual), and the answer finishes first.
  await expect.poll(() => mics(page)).toEqual(["ended", "live"]);
  await expect.poll(() => state(page), { timeout: 10_000 }).toBe("listening");
  await expect.poll(() => reports.length).toBe(1);
  expect(reports[0]).toMatchObject({ kind: "voice", kept: true, keepAlive: true, dropped: false, lockPause: false, states: "running", audioSession: true, sessionType: "play-and-record", device: "iphone" });
  expect(Number(reports[0].played)).toBeGreaterThan(2);
  expect(Number(reports[0].expected) - Number(reports[0].played)).toBeLessThan(0.5);
  await page.getByRole("button", { name: "End voice chat" }).click();
  // Voice chat closed: the audio session is back to the default.
  expect(await page.evaluate(() => (window as unknown as Harness).__sessionTypes)).toEqual(["play-and-record", "auto"]);
  expect(errors).toEqual([]);
  await close();
});

test("iPhone: an answer that finishes in the background waits for the page, then listens", async () => {
  const { page, reports, close } = await open();
  await speaking(page);
  await setHidden(page, true);
  await expect.poll(() => state(page), { timeout: 12_000 }).toBe("paused");
  await setHidden(page, false);
  await expect.poll(() => state(page), { timeout: 15_000 }).toBe("listening");
  expect(await mics(page)).toEqual(["ended", "live"]);
  await expect.poll(() => reports.length).toBe(1);
  expect(Number(reports[0].played)).toBeGreaterThan(4);
  await close();
});

test("iPhone: Pause on the lock screen stops the speaking; listening comes back on return", async () => {
  const { page, reports, close } = await open();
  await speaking(page);
  await setHidden(page, true);
  await page.waitForTimeout(800);
  await page.evaluate(() => (window as unknown as Harness).__media.pause());
  expect(await state(page)).toBe("paused");
  await page.waitForTimeout(1500);
  await setHidden(page, false);
  await expect.poll(() => state(page), { timeout: 15_000 }).toBe("listening");
  await expect.poll(() => reports.length).toBe(1);
  expect(reports[0]).toMatchObject({ kept: true, lockPause: true });
  expect(Number(reports[0].played)).toBeLessThan(2.5);
  await close();
});

test("iPhone without navigator.audioSession: hiding pauses voice chat and its answer as before", async () => {
  const { page, reports, close } = await open({ session: false });
  await speaking(page);
  await expect(page.getByRole("dialog", { name: "Voice chat" }).locator(".voice-away-note")).toHaveText(/listening pauses while Model Chat isn.t on screen/);
  await setHidden(page, true);
  expect(await state(page)).toBe("paused");
  await page.waitForTimeout(2200);
  await setHidden(page, false);
  await expect.poll(() => state(page), { timeout: 15_000 }).toBe("listening");
  await expect.poll(() => reports.length).toBe(1);
  expect(reports[0]).toMatchObject({ kept: false, audioSession: false });
  await close();
});

test("iPhone: Read aloud reads on in the background; Stop on the lock screen stops it", async () => {
  const { page, reports, close } = await open();
  await expect(page.getByRole("button", { name: "Voice chat", exact: true })).toBeEnabled({ timeout: 30_000 });
  // A chat with one answer to read (its saved messages come from the test).
  const account = await (await page.request.get("/api/account")).json() as { user: { id: string } };
  const { chat } = await (await page.request.post("/api/chats", { headers: { origin: "http://127.0.0.1:3211", "x-model-chat-subject": account.user.id } })).json() as { chat: { id: string } };
  const answer = randomUUID();
  await page.route(`**/api/chats/${chat.id}`, async route => {
    if (route.request().method() !== "GET") return route.continue();
    const detail = await (await route.fetch()).json() as { messages: unknown[] };
    const at = Date.now();
    detail.messages = [
      { id: randomUUID(), chatId: chat.id, role: "user", content: "Tell me a story.", model: "test-model", status: "complete", error: null, createdAt: at - 1000, reasoning: "" },
      { id: answer, chatId: chat.id, role: "assistant", content: "Once upon a time. There was a tone. The end.", model: "test-model", status: "complete", error: null, createdAt: at, reasoning: "" },
    ];
    return route.fulfill({ json: detail });
  });
  await page.route("**/api/chats/*/messages/*/speak", route => route.fulfill({ contentType: "application/x-ndjson",
    body: [0, 1, 2].map(index => JSON.stringify({ type: "speech", index, text: `Part ${index + 1}.`, pcm: SPEECH, sampleRate: 24_000 })).concat(JSON.stringify({ type: "done" })).join("\n") + "\n" }));
  await page.goto(`/?chat=${chat.id}`);
  await page.getByRole("button", { name: "Read aloud" }).click();
  await expect(page.getByRole("button", { name: "Stop reading" })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as Harness).__sessionTypes)).toEqual(["playback"]);
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe("Read aloud");
  await setHidden(page, true);
  await page.waitForTimeout(2500);
  // Still reading in the background; Stop on the lock screen ends it.
  await expect(page.getByRole("button", { name: "Stop reading" })).toBeVisible();
  await page.evaluate(() => (window as unknown as Harness).__media.stop());
  await expect(page.getByRole("button", { name: "Read aloud" })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as Harness).__sessionTypes)).toEqual(["playback", "auto"]);
  await setHidden(page, false);
  // Stopped from the lock screen while hidden: reported on return, with what played before the stop and nothing after it counted as due.
  await expect.poll(() => reports.length).toBe(1);
  expect(reports[0]).toMatchObject({ kind: "read", kept: true, lockPause: true, sessionType: "auto", sessionHide: "active", device: "iphone" });
  expect(Number(reports[0].played)).toBeGreaterThan(1.5);
  expect(Number(reports[0].expected) - Number(reports[0].played)).toBeLessThan(0.5);
  await close();
});

test("the host audits coming back from the background, with names and numbers only", async () => {
  const db = new Database(path.join(data, "model-chat.db"), { readonly: true });
  try {
    const user = db.prepare("SELECT id FROM user WHERE email=?").get(email) as { id: string };
    const rows = db.prepare("SELECT outcome,reason FROM app_audit WHERE subjectId=? AND action='voice.background' ORDER BY rowid").all(user.id) as { outcome: string; reason: string }[];
    expect(rows.length).toBeGreaterThanOrEqual(4);
    for (const row of rows) {
      expect(row.reason).toMatch(/^(voice|read) hidden=[\d.]+s played=[\d.]+s expected=[\d.]+s advanced=-?[\d.]+s kept=[01] states=[a-z,]+ audio=[\w-]+ dropped=[01] lockpause=[01] keepalive=[01] session=[01] type=[\w-]+ sstate=[\w-]+>[\w-]+ standalone=[01] device=(iphone|phone|computer)$/);
      expect(row.outcome).toBe("allowed");
    }
  } finally { db.close(); }
});
