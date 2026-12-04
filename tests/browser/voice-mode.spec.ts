import { test, expect, chromium, type Browser, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chooseThinking, modelButton } from "./helpers";
import { Store } from "../../lib/store";

/**
 * Voice mode end to end with Chromium's fake microphone and camera: real local speech (Whisper and Kokoro on this PC) and real
 * Copilot replies, so it's opt-in. VOICE_BASE_URL runs it through a tunnel (with VOICE_SERVER_DATA_DIR naming that server's data
 * folder); VOICE_LATENCY_RUNS=1 adds the latency runs (desktop and phone size, six spoken turns each).
 */
test.skip(process.env.MODEL_CHAT_VOICE_E2E !== "1", "Set MODEL_CHAT_VOICE_E2E=1 to run real voice turns (local speech plus Copilot).");

const base = process.env.VOICE_BASE_URL || "http://127.0.0.1:3211";
const serverData = process.env.VOICE_SERVER_DATA_DIR || process.env.MODEL_CHAT_TEST_DATA_DIR!;
const fixtures = path.resolve("tests", "fixtures", "voice");
const work = path.join(serverData, "voice-e2e");
const shots = process.env.VOICE_SCREENS_DIR;
const MODEL = process.env.MODEL_CHAT_VOICE_MODEL || "gpt-6-luna";
const password = "Test-only password! 48291";

/**
 * 16 kHz mono 16-bit PCM of a fixture WAV at an ordinary speaking level (peak about −4 dBFS). The FLEURS English clip was recorded
 * at about −65 dBFS, below what a microphone with gain control delivers, so after a loud turn the fake microphone was barely heard.
 */
const pcmOf = (file: string) => {
  const bytes = readFileSync(file);
  const data = bytes.subarray(bytes.indexOf("data") + 8);
  const samples = new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length - (data.length % 2)));
  let peak = 1;
  for (const value of samples) peak = Math.max(peak, Math.abs(value));
  const gain = 0.6 * 32_767 / peak;
  return Buffer.from(Int16Array.from(samples, value => Math.round(value * gain)).buffer);
};
const silence = (seconds: number) => Buffer.alloc(Math.round(seconds * 16_000) * 2);
function wav(name: string, parts: Buffer[]) {
  // Capture starts a moment after the voice view opens, so every recording begins with silence.
  const data = Buffer.concat([silence(1.5), ...parts]);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + data.length, 4); header.write("WAVE", 8); header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(data.length, 40);
  mkdirSync(work, { recursive: true });
  const file = path.join(work, `${name}.wav`);
  writeFileSync(file, Buffer.concat([header, data]));
  return file;
}
/** A spoken question, made with the app's own local voice (24 kHz) and resampled to 16 kHz for the fake microphone. */
async function said(text: string) {
  const { speak } = await import("../../lib/voice/worker");
  const speech = await speak(text, "female-1", 1);
  const source = Buffer.from(speech.pcm, "base64");
  const input = new Int16Array(source.buffer, source.byteOffset, source.length / 2);
  const output = new Int16Array(Math.floor(input.length * 16_000 / speech.sampleRate));
  for (let index = 0; index < output.length; index++) {
    const at = index * speech.sampleRate / 16_000, low = Math.floor(at), high = Math.min(low + 1, input.length - 1);
    output[index] = Math.round(input[low] + (input[high] - input[low]) * (at - low));
  }
  return Buffer.from(output.buffer);
}
async function launch(audio: string, camera = true) {
  return chromium.launch({ channel: "msedge", args: [
    "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${audio}%noloop`,
    ...(camera ? [`--use-file-for-fake-video-capture=${path.join(fixtures, "camera.y4m")}`] : []), "--autoplay-policy=no-user-gesture-required",
  ] });
}
async function open(browser: Browser, phone = false) {
  const context = await browser.newContext({ baseURL: base, permissions: ["microphone", "camera"],
    ...(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 } : { viewport: { width: 1440, height: 900 } }) });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account", exact: true }).click();
  await page.getByLabel("Email", { exact: true }).fill(`voice-${randomUUID()}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Start with a question or a file" })).toBeVisible({ timeout: 30_000 });
  // A fast model that can see images, at Low thinking.
  await modelButton(page).click();
  const menu = page.getByRole("dialog", { name: "Model and thinking" });
  await menu.locator("label.model-option").filter({ has: page.locator(`input[name="model"][value="${MODEL}"]`) }).click();
  await chooseThinking(page, "low");
  if (await menu.count()) await page.keyboard.press("Escape");
  return { page, errors };
}
type Turn = { turn?: string; outcome?: string; text?: string; language?: string; speechEnd?: number; turnEnd?: number; finishSent?: number; transcript?: number; firstDelta?: number; firstSpeechReceived?: number; firstAudioStart?: number; timing?: Record<string, number | boolean> };
const turns = (page: Page) => page.evaluate(() => ((window as unknown as { __modelChatVoice?: { turns: unknown[] } }).__modelChatVoice?.turns ?? []) as Turn[]);
const finished = (list: Turn[]) => list.filter(turn => turn.outcome && turn.outcome !== "dropped");
async function waitForTurns(page: Page, count: number, timeout = 120_000) {
  await expect.poll(async () => finished(await turns(page)).length, { timeout, intervals: [500] }).toBeGreaterThanOrEqual(count);
  return finished(await turns(page));
}
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}
const voiceDialog = (page: Page) => page.getByRole("dialog", { name: "Voice chat" });
async function startVoice(page: Page) {
  await page.getByRole("button", { name: "Voice chat", exact: true }).click();
  await expect(voiceDialog(page)).toBeVisible();
  await expect(voiceDialog(page).getByRole("status").first()).toHaveText(/Listening/, { timeout: 60_000 });
}

test.beforeAll(() => {
  // The test server's own data folder gets this computer's voice setup, and web search for every account as on the live site.
  copyFileSync(path.resolve(".local", "voice-config.json"), path.join(serverData, "voice-config.json"));
  writeFileSync(path.join(serverData, "web-search.json"), JSON.stringify({ scope: "everyone", changedAt: new Date().toISOString() }));
});
test.afterAll(async () => { (await import("../../lib/voice/worker")).stopVoiceWorkers(); });

test("voice mode: English and Hinglish turns are heard, answered aloud and saved; the camera's picture reaches a vision model", async () => {
  test.setTimeout(6 * 60_000);
  const fixture = JSON.parse(readFileSync(path.join(fixtures, "fixtures.json"), "utf8")) as { audio: { file: string; mustContain: string[] }[] };
  const question = await said("What word and number can you see on my camera?");
  const audio = wav("conversation", [pcmOf(path.join(fixtures, "en.wav")), silence(28), pcmOf(path.join(fixtures, "hinglish.wav")), silence(28), question, silence(30)]);
  const browser = await launch(audio);
  try {
    const { page, errors } = await open(browser);
    await startVoice(page);
    await shot(page, "01-desktop-listening");
    let list = await waitForTurns(page, 1);
    expect(list[0].outcome).toBe("done");
    for (const word of fixture.audio[0].mustContain) expect(list[0].text).toContain(word);
    expect(list[0].language).toBe("en");
    expect(list[0].firstAudioStart).toBeGreaterThan(0);
    await shot(page, "02-desktop-after-english-turn");
    list = await waitForTurns(page, 2);
    expect(list[1].outcome).toBe("done");
    expect(list[1].language).toBe("hi");
    for (const word of fixture.audio[2].mustContain) expect(list[1].text).toContain(word);
    // Camera on before the third question.
    await voiceDialog(page).getByRole("button", { name: "Camera" }).click();
    await expect(voiceDialog(page).getByLabel("Your camera")).toBeVisible();
    await shot(page, "03-desktop-camera");
    list = await waitForTurns(page, 3, 150_000);
    expect(list[2].outcome).toBe("done");
    await voiceDialog(page).getByRole("button", { name: "End voice chat" }).click();
    await expect(voiceDialog(page)).toHaveCount(0);
    // The chat holds three spoken turns (marked) and the camera picture as an attachment of the third.
    const replies = page.locator(".message.assistant");
    await expect(replies).toHaveCount(3);
    await expect(page.locator(".message.user .voice-mark")).toHaveCount(3);
    await expect(replies.nth(2)).toContainText(/BANANA|banana|42/);
    await expect(page.locator(".file-chip, .image-tile, figure").filter({ hasText: /Camera .*\.jpg/ }).first()).toBeVisible();
    await shot(page, "04-desktop-chat-after-voice");
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
});

test("voice mode: talking over a reply interrupts it, and a dropped connection recovers for the next turn", async () => {
  test.setTimeout(5 * 60_000);
  const audio = wav("interrupt", [pcmOf(path.join(fixtures, "en.wav")), silence(1.2), await said("Actually, never mind. What is two plus two?"), silence(26), await said("And what is three plus three?"), silence(26), await said("Thank you, that is all for now."), silence(25)]);
  const browser = await launch(audio, false);
  try {
    const { page } = await open(browser, true);
    await startVoice(page);
    let list = await waitForTurns(page, 2);
    expect(list[0].outcome).toBe("cancelled");
    expect(list[1].outcome).toBe("done");
    await shot(page, "05-phone-after-interruption");
    // The network drops while the third turn is being answered, then comes back.
    const inFlight = async () => (await turns(page)).find(turn => turn.finishSent && !turn.outcome)?.turn;
    await expect.poll(inFlight, { timeout: 60_000 }).toBeTruthy();
    const dropped = await inFlight();
    await page.context().setOffline(true);
    await expect(voiceDialog(page).getByRole("status").first()).toHaveText(/Reconnecting/, { timeout: 20_000 });
    await shot(page, "06-phone-reconnecting");
    await page.waitForTimeout(3000);
    await page.context().setOffline(false);
    await expect(voiceDialog(page).getByRole("status").first()).toHaveText(/Listening/, { timeout: 60_000 });
    // The turn caught by the outage ends (saved as far as it got), and the next thing said is answered normally.
    await expect.poll(async () => (await turns(page)).find(turn => turn.turn === dropped)?.outcome, { timeout: 30_000 }).toBeTruthy();
    await expect.poll(async () => finished(await turns(page)).at(-1)?.text ?? "", { timeout: 90_000 }).toMatch(/thank/i);
    await expect.poll(async () => finished(await turns(page)).at(-1)?.outcome, { timeout: 60_000 }).toBe("done");
    // Spoken turns are in the chat; an interruption during transcription leaves no message, one during the answer keeps it as stopped.
    await voiceDialog(page).getByRole("button", { name: "End voice chat" }).click();
    await expect.poll(() => page.locator(".message.user .voice-mark").count(), { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  } finally { await browser.close(); }
});

test("read aloud speaks a reply with the host's voice and speed from voice settings, and stops", async () => {
  test.setTimeout(3 * 60_000);
  const browser = await launch(wav("silent", [silence(5)]), false);
  try {
    const { page, errors } = await open(browser);
    // A saved reply, made directly in the server's database (no Copilot request).
    const userId = (await (await page.request.get("/api/account")).json()).user.id as string;
    const chat = (await (await page.request.post("/api/chats", { headers: { origin: new URL(base).origin, "x-model-chat-subject": userId } })).json()).chat as { id: string };
    const db = new Database(path.join(serverData, "model-chat.db"));
    try {
      const store = new Store(db);
      const turn = store.beginTurn(userId, chat.id, "Tell me about Paris.", MODEL, []);
      store.saveReply(userId, chat.id, turn.assistant.id, "Paris is the capital of France. It sits on the Seine. Its museums are famous around the world. आज वहाँ धूप है।", "complete");
    } finally { db.close(); }
    await page.evaluate(`localStorage.setItem("modelchat:voice", JSON.stringify({ voice: "male-1", speed: 1.2 }))`);
    await page.goto(`/?chat=${chat.id}`);
    const button = page.getByRole("button", { name: "Read aloud" }).first();
    await expect(button).toBeEnabled();
    const request = page.waitForRequest(item => item.url().endsWith("/speak") && item.method() === "POST");
    const response = page.waitForResponse(item => item.url().endsWith("/speak"));
    await button.click();
    expect((await request).postDataJSON()).toEqual({ voice: "male-1", speed: 1.2 });
    expect((await response).status()).toBe(200);
    const stop = page.getByRole("button", { name: "Stop reading" });
    await expect(stop).toHaveAttribute("aria-pressed", "true");
    await page.waitForTimeout(1500);
    await stop.click();
    await expect(page.getByRole("button", { name: "Read aloud" }).first()).toHaveAttribute("aria-pressed", "false");
    // Account & connection offers the same voice and speed as voice chat's settings.
    await page.getByRole("button", { name: /Account & connection/ }).first().click();
    await expect(page.getByLabel("Voice for Read aloud and voice chat")).toHaveValue("male-1");
    await page.getByLabel("Voice for Read aloud and voice chat").scrollIntoViewIfNeeded();
    await shot(page, "10-desktop-read-aloud-voice-setting");
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
});
test("voice mode: a pause mid-sentence starts the reply early, but talking on cancels it; only the whole sentence is answered and saved", async () => {
  test.setTimeout(5 * 60_000);
  // Speech with the voice's own lead-in and tail removed, so the gap between the two halves is exactly as long as intended.
  const trim = (pcm: Buffer) => {
    const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length));
    let start = 0, end = samples.length;
    while (start < end && Math.abs(samples[start]) < 300) start++;
    while (end > start && Math.abs(samples[end - 1]) < 300) end--;
    return Buffer.from(samples.slice(start, end).buffer);
  };
  // 0.75 s: past the 0.35 s pause (the reply starts early) but short of the 1 s that ends a turn.
  const audio = wav("pause-mid-sentence", [trim(await said("My favourite colour is")), silence(0.75), trim(await said("blue. What does that say about me, in one sentence?")),
    silence(28), pcmOf(path.join(fixtures, "en.wav")), silence(30)]);
  const browser = await launch(audio, false);
  try {
    const { page, errors } = await open(browser);
    await startVoice(page);
    const list = (await waitForTurns(page, 2, 150_000)).slice(0, 2);
    writeFileSync(path.join(work, "speculation.json"), JSON.stringify(list.map(turn => ({ text: turn.text, outcome: turn.outcome, timing: turn.timing })), null, 2));
    expect(list.map(turn => turn.outcome)).toEqual(["done", "done"]);
    expect(list[0].text).toMatch(/favou?rite colou?r is\W*blue/i);
    // At least the speculative reply begun at the final pause; the one begun mid-sentence was cancelled and isn't the answer.
    expect(list[0].timing?.speculative).toBe(true);
    expect(Number(list[0].timing?.speculations)).toBeGreaterThanOrEqual(1);
    expect(list[1].timing?.speculative).toBe(true);
    await voiceDialog(page).getByRole("button", { name: "End voice chat" }).click();
    // Exactly two spoken turns in the chat: no message from the cancelled early start, no duplicate.
    await expect(page.locator(".message.user")).toHaveCount(2);
    await expect(page.locator(".message.assistant")).toHaveCount(2);
    await expect(page.locator(".message.user").first()).toContainText(/blue/i);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
});

for (const phone of [false, true]) {
  test(`voice latency (${phone ? "phone size" : "desktop"}): end of speech to first audio over six turns`, async () => {
    test.skip(process.env.VOICE_LATENCY_RUNS !== "1", "Set VOICE_LATENCY_RUNS=1 for the latency runs.");
    test.setTimeout(8 * 60_000);
    const english = pcmOf(path.join(fixtures, "en.wav")), hindi = pcmOf(path.join(fixtures, "hi.wav"));
    const audio = wav(`latency-${phone ? "phone" : "desktop"}`, [english, silence(28), hindi, silence(28), english, silence(28), hindi, silence(28), english, silence(28), hindi, silence(30)]);
    const browser = await launch(audio, false);
    try {
      const { page } = await open(browser, phone);
      await startVoice(page);
      if (phone) await shot(page, "07-phone-listening");
      const list = (await waitForTurns(page, 6, 6 * 60_000)).slice(0, 6);
      const rows = list.map(turn => ({
        outcome: turn.outcome, language: turn.language,
        endOfTurn: Math.round(turn.turnEnd! - turn.speechEnd!), transcript: Math.round(turn.transcript! - turn.turnEnd!),
        firstToken: Math.round(turn.firstDelta! - turn.transcript!), firstSpeech: Math.round(turn.firstAudioStart! - turn.firstDelta!),
        total: Math.round(turn.firstAudioStart! - turn.speechEnd!), server: turn.timing,
      }));
      writeFileSync(path.join(work, `latency-${phone ? "phone" : "desktop"}.json`), JSON.stringify({ base, rows }, null, 2));
      console.log(JSON.stringify(rows));
      expect(rows.every(row => row.outcome === "done")).toBe(true);
    } finally { await browser.close(); }
  });
}

/** Screenshots of every state of the voice view, desktop and phone (one spoken turn each). */
for (const phone of [false, true]) {
  test(`voice screens (${phone ? "phone" : "desktop"})`, async () => {
    test.skip(!shots || process.env.VOICE_SCREEN_RUNS !== "1", "Set VOICE_SCREENS_DIR and VOICE_SCREEN_RUNS=1 for the screenshots.");
    test.setTimeout(4 * 60_000);
    const name = phone ? "phone" : "desktop";
    const audio = wav(`screens-${name}`, [silence(7), await said("Tell me one interesting fact about Paris, in two sentences."), silence(40)]);
    const browser = await launch(audio);
    try {
      const { page } = await open(browser, phone);
      await page.getByRole("button", { name: "Voice chat", exact: true }).click();
      await shot(page, `${name}-01-connecting`);
      await expect(voiceDialog(page).getByRole("status").first()).toHaveText(/Listening/, { timeout: 60_000 });
      await shot(page, `${name}-02-listening`);
      await voiceDialog(page).getByRole("button", { name: "Voice settings" }).click();
      await shot(page, `${name}-03-settings`);
      await voiceDialog(page).getByRole("button", { name: "Close voice settings" }).click();
      await voiceDialog(page).getByRole("button", { name: "Camera" }).click();
      await page.waitForTimeout(2500);
      await shot(page, `${name}-04-camera`);
      const state = () => page.evaluate(() => (window as unknown as { __modelChatVoice?: { state: string } }).__modelChatVoice?.state);
      await expect.poll(state, { timeout: 60_000, intervals: [100] }).toBe("thinking");
      await shot(page, `${name}-05-thinking`);
      await expect.poll(state, { timeout: 60_000, intervals: [100] }).toBe("speaking");
      await page.waitForTimeout(600);
      await shot(page, `${name}-06-speaking`);
      await expect.poll(state, { timeout: 90_000 }).toBe("listening");
      await voiceDialog(page).getByRole("button", { name: "Mute" }).click();
      await shot(page, `${name}-07-muted`);
      await voiceDialog(page).getByRole("button", { name: "Mute" }).click();
      // The page goes to the background (screen locked, app switched): voice mode pauses and says so on return.
      await page.evaluate(() => { Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true }); document.dispatchEvent(new Event("visibilitychange")); });
      await page.evaluate(() => { Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true }); document.dispatchEvent(new Event("visibilitychange")); });
      await expect(voiceDialog(page).getByRole("status").first()).toHaveText(/Paused/, { timeout: 10_000 });
      await shot(page, `${name}-08-paused`);
      await voiceDialog(page).getByRole("button", { name: "End voice chat" }).click();
      await shot(page, `${name}-09-chat-after-voice`);
    } finally { await browser.close(); }
  });
}

/** Three accounts talking at once (two turns each): every turn is answered; the speech workers' CPU time is measured. */
test("voice: three accounts at once", async () => {
  test.skip(process.env.VOICE_CONCURRENCY !== "1", "Set VOICE_CONCURRENCY=1 for the concurrency run.");
  test.setTimeout(6 * 60_000);
  const english = pcmOf(path.join(fixtures, "en.wav")), hindi = pcmOf(path.join(fixtures, "hi.wav"));
  const cpu = () => process.platform === "win32" ? Number(spawnSync("powershell.exe", ["-NoProfile", "-Command",
    "(Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object { $_.CommandLine -like '*voice-worker*' } | ForEach-Object { (Get-Process -Id $_.ProcessId).TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum"], { encoding: "utf8", windowsHide: true }).stdout.trim() || 0) : 0;
  const chosen = (process.env.VOICE_SESSIONS || "0,1,2").split(",").map(Number);
  const sessions = await Promise.all(chosen.map(async index => {
    const browser = await launch(wav(`together-${index}`, [silence(index * 0.7), index % 2 ? hindi : english, silence(50), index % 2 ? english : hindi, silence(40)]), false);
    const { page } = await open(browser, index === 1);
    return { browser, page };
  }));
  try {
    const before = cpu();
    await Promise.all(sessions.map(({ page }) => page.getByRole("button", { name: "Voice chat", exact: true }).click()));
    const settled = await Promise.allSettled(sessions.map(({ page }) => waitForTurns(page, 2, 4 * 60_000)));
    const metricsNow = await Promise.all(sessions.map(({ page }) => page.evaluate(() => (window as unknown as { __modelChatVoice?: unknown }).__modelChatVoice)));
    writeFileSync(path.join(work, "concurrency-metrics.json"), JSON.stringify(metricsNow, null, 2));
    for (const [index, { page }] of sessions.entries()) await page.screenshot({ path: path.join(work, `concurrency-${index}.png`) });
    const failed = settled.find(result => result.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
    const results = settled.map(result => (result as PromiseFulfilledResult<Turn[]>).value);
    const used = cpu() - before;
    const rows = results.flatMap(list => list.slice(0, 2).map(turn => ({ outcome: turn.outcome, language: turn.language, total: Math.round(turn.firstAudioStart! - turn.speechEnd!), server: turn.timing })));
    writeFileSync(path.join(work, "concurrency.json"), JSON.stringify({ rows, speechWorkerCpuSeconds: used }, null, 2));
    console.log(JSON.stringify({ rows, speechWorkerCpuSeconds: used }));
    expect(rows.every(row => row.outcome === "done")).toBe(true);
  } finally { for (const { browser } of sessions) await browser.close(); }
});
