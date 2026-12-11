import { test, expect, chromium, type Browser, type Page, type Route } from "@playwright/test";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { signUp } from "./accounts";
import { pcmOf, silence, wav } from "./voice-audio";

/**
 * Dictate with this PC's speech engine, at phone size in Edge with its fake microphone playing real speech (the FLEURS clips): the
 * level meter and Stop while listening, stopping by itself after a pause or when nothing is heard, the words going in at the cursor,
 * and failures turned into messages. The host's voice endpoints are stubbed (the transcript is canned), so no speech engine or
 * Copilot is needed; tests/browser/voice-dictation.spec.ts does the same with the real engine (opt-in). The `voice.dictation` audit
 * rows go to the real server.
 */
const data = process.env.MODEL_CHAT_TEST_DATA_DIR!;
const work = path.join(data, "dictation");
const shots = process.env.DICTATION_SCREENS_DIR;
const email = `dictation-${randomUUID()}@example.test`;
const password = "Test-only password! 30958";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const HEARD = "many people think about dinosaurs";
let storage: Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["storageState"]>>;
type Call = { what: string; body: Record<string, unknown> | null; at: number };

test.beforeAll(async () => {
  const browser = await chromium.launch({ channel: "msedge" });
  const context = await browser.newContext({ baseURL: "http://127.0.0.1:3211" });
  await signUp(await context.newPage(), email, password);
  storage = await context.storageState();
  await browser.close();
});

/**
 * The app at phone size with `audio` as the microphone and the host's voice endpoints stubbed: a voice session, its audio chunks, and
 * the transcript (`dictate`, by default the canned HEARD). `voice: false` is a host without the speech engine.
 */
async function open(audio: string, options: { dictate?: (route: Route) => unknown; session?: (route: Route) => unknown; voice?: boolean; userAgent?: string; init?: () => void } = {}) {
  const browser = await chromium.launch({ channel: "msedge", args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${audio}%noloop`] });
  const context = await browser.newContext({ baseURL: "http://127.0.0.1:3211", storageState: storage, permissions: ["microphone"],
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, userAgent: options.userAgent ?? ANDROID });
  if (options.init) await context.addInitScript(options.init);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const calls: Call[] = [];
  const audits: { outcome: string; engine: string; heard: boolean; error: string | null }[] = [];
  page.on("request", request => { if (request.url().endsWith("/api/voice/dictation")) audits.push(JSON.parse(request.postData() || "{}")); });
  await page.route("**/api/voice", route => route.request().method() === "GET"
    ? route.fulfill({ json: options.voice === false ? { available: false, reason: "Not set up here.", voices: [], defaultVoice: null, webSearch: false }
      : { available: true, reason: null, voices: [{ id: "female-1", name: "Test voice", languages: ["en"], gender: "female" }], defaultVoice: "female-1", webSearch: false } })
    : route.continue());
  await page.route("**/api/models**", route => route.fulfill({ json: { models: [{ id: "test-model", name: "Test model", vision: true, multiplier: 1 }] } }));
  await page.route("**/api/voice/sessions**", route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const what = `${request.method()} ${pathname.replace(/[0-9a-f-]{36}/, ":id")}`;
    calls.push({ what, body: request.method() === "POST" && !pathname.endsWith("/audio") ? JSON.parse(request.postData() || "null") : null, at: Date.now() });
    if (what === "POST /api/voice/sessions") return options.session ? options.session(route) : route.fulfill({ json: { sessionId: randomUUID() } });
    if (what.endsWith("/dictate")) return options.dictate ? options.dictate(route) : route.fulfill({ json: { text: HEARD, language: "en", audioMs: 3000 } });
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Start with a question or a file" })).toBeVisible({ timeout: 30_000 });
  const close = async () => { await context.close(); await browser.close(); };
  return { page, calls, audits, errors, close };
}
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}
const composer = (page: Page) => page.locator("#message");
const dictate = (page: Page) => page.getByRole("button", { name: "Dictate", exact: true });
const bar = (page: Page) => page.locator(".dictation-bar");
const notice = (page: Page) => page.locator(".notice");
const count = (calls: Call[], what: string) => calls.filter(call => call.what === what).length;

test("Dictate on this PC: no privacy note, a level meter and Stop; a pause ends it and the words go in at the cursor", async () => {
  // Speech, then silence: it stops by itself 1.5 s after the speech.
  const { page, calls, audits, errors, close } = await open(wav(work, "speech-then-silence", [pcmOf("en.wav", 3.73), silence(6)]));
  try {
    await composer(page).fill("Before after");
    await composer(page).evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(7, 7));
    await dictate(page).click();
    await expect(page.getByRole("dialog", { name: "A quick note about dictation" })).toHaveCount(0);
    await expect(bar(page).getByRole("status")).toHaveText(/^Listening/, { timeout: 15_000 });
    await expect(bar(page).getByRole("button", { name: "Stop" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Stop dictation" })).toBeVisible();
    // The meter follows the speech.
    await expect.poll(() => bar(page).locator(".dictation-level").evaluate(node => Number(getComputedStyle(node).getPropertyValue("--level")) || 0), { timeout: 5_000 }).toBeGreaterThan(0.2);
    await shot(page, "01-dictating");
    await expect(composer(page)).toHaveValue(`Before ${HEARD} after`, { timeout: 20_000 });
    await expect(bar(page)).toHaveCount(0);
    const chunks = count(calls, "POST /api/voice/sessions/:id/audio");
    expect(chunks).toBeGreaterThan(10);
    expect(calls[0]).toMatchObject({ what: "POST /api/voice/sessions", body: { purpose: "dictation" } });
    const transcribe = calls.find(call => call.what.endsWith("/dictate"))!;
    expect(transcribe.body).toMatchObject({ seq: chunks - 1 });
    expect(typeof transcribe.body?.turn).toBe("string");
    await expect.poll(() => count(calls, "DELETE /api/voice/sessions/:id")).toBe(1);
    // About 1.5 s of silence after 3.7 s of speech, with a second of silence before it: about 6 s of audio, not the 10 s file.
    const seconds = (transcribe.at - calls[0].at) / 1000;
    expect(seconds).toBeGreaterThan(4);
    expect(seconds).toBeLessThan(9);
    await expect.poll(() => audits.length).toBe(1);
    expect(audits[0]).toMatchObject({ outcome: "ended", engine: "local", heard: true, error: null });
    await shot(page, "02-words-at-the-cursor");
    expect(errors).toEqual([]);
  } finally { await close(); }
});

test("Stop writes out what was said so far, at once", async () => {
  // Twelve seconds of speech with no pause long enough to end it.
  const { page, calls, close } = await open(wav(work, "long-speech", [pcmOf("en.wav", 3.73), pcmOf("hi.wav", 4.73), pcmOf("en.wav", 3.73), silence(4)]));
  try {
    await dictate(page).click();
    await expect(bar(page).getByRole("status")).toHaveText(/^Listening/, { timeout: 15_000 });
    await page.waitForTimeout(3000);
    await bar(page).getByRole("button", { name: "Stop" }).click();
    const stopped = Date.now();
    await expect(composer(page)).toHaveValue(HEARD, { timeout: 15_000 });
    const transcribe = calls.find(call => call.what.endsWith("/dictate"))!;
    expect(transcribe.at - stopped).toBeLessThan(2500);
    expect(Number(transcribe.body?.seq)).toBeLessThan(30);
  } finally { await close(); }
});

test("iPhone: leaving the page stops dictation and writes out what was said so far", async () => {
  const { page, calls, close } = await open(wav(work, "long-speech", [pcmOf("en.wav", 3.73), pcmOf("hi.wav", 4.73), pcmOf("en.wav", 3.73), silence(4)]), {
    userAgent: IPHONE,
    init: () => {
      let hidden = false;
      Object.defineProperty(Document.prototype, "visibilityState", { configurable: true, get() { return hidden ? "hidden" : "visible"; } });
      Object.assign(window, { setHidden: (value: boolean) => { hidden = value; document.dispatchEvent(new Event("visibilitychange")); } });
    },
  });
  try {
    await dictate(page).click();
    await expect(bar(page).getByRole("status")).toHaveText(/^Listening/, { timeout: 15_000 });
    await page.waitForTimeout(2500);
    await page.evaluate(() => (window as unknown as { setHidden(value: boolean): void }).setHidden(true));
    const hidden = Date.now();
    await expect.poll(() => calls.find(call => call.what.endsWith("/dictate"))?.at ?? 0).toBeGreaterThan(0);
    expect(calls.find(call => call.what.endsWith("/dictate"))!.at - hidden).toBeLessThan(2500);
    await page.evaluate(() => (window as unknown as { setHidden(value: boolean): void }).setHidden(false));
    await expect(composer(page)).toHaveValue(HEARD);
  } finally { await close(); }
});

test("nothing but silence: it stops after 8 s and says so, without writing anything out", async () => {
  const { page, calls, audits, close } = await open(wav(work, "silence", [silence(20)]));
  try {
    await dictate(page).click();
    await expect(bar(page).getByRole("status")).toHaveText(/^Listening/, { timeout: 15_000 });
    await expect(notice(page)).toContainText("Dictate didn't hear anything, so it stopped", { timeout: 15_000 });
    await expect(notice(page)).toContainText("use Voice chat: the waveform button beside Send");
    await expect(bar(page)).toHaveCount(0);
    expect(count(calls, "POST /api/voice/sessions/:id/dictate")).toBe(0);
    await expect.poll(() => count(calls, "DELETE /api/voice/sessions/:id")).toBe(1);
    await expect(composer(page)).toHaveValue("");
    await expect.poll(() => audits.length).toBe(1);
    expect(audits[0]).toMatchObject({ outcome: "ended", engine: "local", heard: false, error: "no-speech" });
    await shot(page, "03-heard-nothing");
  } finally { await close(); }
});

test("failures say what to do: the engine stopping, a server that isn't answering, a blocked microphone, an expired sign-in", async () => {
  const speech = wav(work, "speech-then-silence", [pcmOf("en.wav", 3.73), silence(6)]);
  {
    const { page, audits, close } = await open(speech, { dictate: route => route.fulfill({ status: 503, json: { error: "The local speech engine stopped (code 1)." } }) });
    try {
      await dictate(page).click();
      await expect(notice(page)).toContainText("The local speech engine stopped (code 1).", { timeout: 30_000 });
      await expect(bar(page)).toHaveCount(0);
      await expect.poll(() => audits.length).toBe(1);
      expect(audits[0]).toMatchObject({ outcome: "failed", engine: "local", error: "http_503" });
    } finally { await close(); }
  }
  {
    const { page, close } = await open(speech, { session: route => route.fulfill({ status: 502, contentType: "text/html", body: "<html><body>Bad gateway</body></html>" }) });
    try {
      await dictate(page).click();
      await expect(notice(page)).toContainText("Model Chat's server isn't answering", { timeout: 30_000 });
    } finally { await close(); }
  }
  {
    const { page, close } = await open(speech, { userAgent: IPHONE,
      init: () => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("Permission denied", "NotAllowedError")); } });
    try {
      await dictate(page).click();
      await expect(notice(page)).toContainText("The microphone is blocked for Model Chat. On iPhone: Settings › Apps › Safari");
      await expect(notice(page)).toContainText("tap the microphone again");
      await shot(page, "04-microphone-blocked");
    } finally { await close(); }
  }
  {
    // The microphone held by another app (Firefox reports this as AbortError): said, not swallowed as a cancel.
    const { page, audits, close } = await open(speech, { init: () => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("Starting audio failed", "AbortError")); } });
    try {
      await dictate(page).click();
      await expect(notice(page)).toContainText("The microphone is in use by another app");
      await expect.poll(() => audits.length).toBe(1);
      expect(audits[0]).toMatchObject({ outcome: "failed", engine: "local", error: "AbortError" });
    } finally { await close(); }
  }
  {
    const { page, close } = await open(speech, { session: route => route.fulfill({ status: 401, json: { error: "Sign in to continue." } }) });
    try {
      await dictate(page).click();
      await expect(page.getByLabel("Email", { exact: true })).toBeVisible({ timeout: 15_000 });
    } finally { await close(); }
  }
});

test("without this PC's speech engine, Dictate uses the browser's speech service after its privacy note", async () => {
  const { page, calls, close } = await open(wav(work, "silence", [silence(20)]), {
    voice: false,
    init: () => {
      class Quiet { lang = ""; interimResults = false; continuous = false; onresult = null; onerror = null; onend: (() => void) | null = null;
        start() { /* Listening. */ } stop() { this.onend?.(); } abort() { /* Nothing running. */ } }
      Object.assign(window, { SpeechRecognition: Quiet, webkitSpeechRecognition: Quiet });
    },
  });
  try {
    await dictate(page).click();
    await expect(page.getByRole("dialog", { name: "A quick note about dictation" })).toBeVisible();
    await page.getByRole("button", { name: "I understand" }).click();
    await dictate(page).click();
    await expect(page.getByRole("button", { name: "Stop dictation" })).toBeVisible();
    expect(calls).toEqual([]);
  } finally { await close(); }
});

test("the host audits each dictation with its engine, never what was said", async () => {
  const db = new Database(path.join(data, "model-chat.db"), { readonly: true });
  try {
    const user = db.prepare("SELECT id FROM user WHERE email=?").get(email) as { id: string };
    const rows = db.prepare("SELECT outcome,reason FROM app_audit WHERE subjectId=? AND action='voice.dictation' ORDER BY rowid").all(user.id) as { outcome: string; reason: string }[];
    expect(rows.map(row => row.reason.replace(/ ms=\d+/, ""))).toEqual(expect.arrayContaining([
      "ended error=- heard=1 standalone=0 device=phone engine=local",
      "ended error=no-speech heard=0 standalone=0 device=phone engine=local",
      "failed error=http_503 heard=0 standalone=0 device=phone engine=local",
    ]));
    for (const row of rows) expect(row.reason).not.toMatch(/dinosaur/i);
  } finally { db.close(); }
});
