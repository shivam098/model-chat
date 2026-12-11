import { test, expect, chromium, type Browser, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { signUp } from "./accounts";
import { pcmOf, silence, wav } from "./voice-audio";

/**
 * Opt-in: Dictate with this PC's real speech engine (Whisper large-v3-turbo in the listening workers), at phone size in Edge with its
 * fake microphone playing the FLEURS clips: English, Hindi (written in Devanagari) and Hinglish end up in the message box. Needs the
 * voice setup in .local (npm run setup:voice); no Copilot request is made. Run it on its own:
 *
 *   $env:MODEL_CHAT_VOICE_E2E = '1'; npx playwright test tests/browser/voice-dictation.spec.ts
 */
test.skip(process.env.MODEL_CHAT_VOICE_E2E !== "1", "Set MODEL_CHAT_VOICE_E2E=1 to dictate with the real local speech engine.");

const data = process.env.MODEL_CHAT_TEST_DATA_DIR!;
const work = path.join(data, "voice-dictation");
const shots = process.env.DICTATION_SCREENS_DIR;
const email = `voice-dictation-${randomUUID()}@example.test`;
const password = "Test-only password! 66120";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
let storage: Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["storageState"]>>;

test.beforeAll(async () => {
  // The test server gets this computer's voice setup for these tests only (removed afterwards, so later tests see none).
  copyFileSync(path.resolve(".local", "voice-config.json"), path.join(data, "voice-config.json"));
  const browser = await chromium.launch({ channel: "msedge" });
  const context = await browser.newContext({ baseURL: "http://127.0.0.1:3211" });
  await signUp(await context.newPage(), email, password);
  storage = await context.storageState();
  await browser.close();
});
test.afterAll(() => { rmSync(path.join(data, "voice-config.json"), { force: true }); });

async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}
/** Dictates the recording into an empty message box and returns what came out, and how long writing it out took after it stopped. */
async function dictate(name: string, parts: Buffer[]) {
  const browser = await chromium.launch({ channel: "msedge", args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${wav(work, name, parts)}%noloop`] });
  try {
    const context = await browser.newContext({ baseURL: "http://127.0.0.1:3211", storageState: storage, permissions: ["microphone"],
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, userAgent: ANDROID });
    const page = await context.newPage();
    await page.goto("/");
    const button = page.getByRole("button", { name: "Dictate", exact: true });
    await expect(button).toBeEnabled({ timeout: 30_000 });
    // Only this PC's engine: the browser's speech service would show its privacy note first.
    await expect(button).toHaveAttribute("title", /on Model Chat's computer/, { timeout: 30_000 });
    let stopped = 0;
    page.on("request", request => { if (request.url().endsWith("/dictate")) stopped = Date.now(); });
    await button.click();
    await expect(page.locator(".dictation-bar").getByRole("status")).toHaveText(/^Listening/, { timeout: 30_000 });
    await expect(page.locator(".dictation-bar")).toHaveCount(0, { timeout: 90_000 });
    const text = await page.locator("#message").inputValue();
    await shot(page, `real-${name}`);
    return { text, ms: Date.now() - stopped };
  } finally { await browser.close(); }
}

test("English, Hindi and Hinglish speech is written out by this PC's engine and goes into the message box", async () => {
  test.setTimeout(5 * 60_000);
  const english = await dictate("en", [pcmOf("en.wav", 3.73), silence(5)]);
  expect(english.text).toMatch(/dinosaurs/i);
  expect(english.text).toMatch(/feathers/i);
  const hindi = await dictate("hi", [pcmOf("hi.wav", 4.73), silence(5)]);
  expect(hindi.text).toContain("सरकार");
  expect(hindi.text).toContain("देशों");
  expect(hindi.text).not.toMatch(/[A-Za-z]{3,}/);
  const hinglish = await dictate("hinglish", [pcmOf("hinglish.wav", 3.61), silence(5)]);
  expect(hinglish.text).toMatch(/meeting/i);
  expect(hinglish.text).toMatch(/please/i);
  expect(hinglish.text).toMatch(/[\u0900-\u097F]/);
  console.log(`Dictated: ${JSON.stringify({ english, hindi, hinglish })}`);
  const db = new Database(path.join(data, "model-chat.db"), { readonly: true });
  try {
    const user = db.prepare("SELECT id FROM user WHERE email=?").get(email) as { id: string };
    const rows = db.prepare("SELECT action,reason FROM app_audit WHERE subjectId=? AND action IN ('voice.start','voice.stop','voice.dictation') ORDER BY rowid").all(user.id) as { action: string; reason: string }[];
    expect(rows.filter(row => row.action === "voice.start").map(row => row.reason)).toEqual(["opened dictation", "opened dictation", "opened dictation"]);
    expect(rows.filter(row => row.action === "voice.dictation" && / heard=1 .*engine=local$/.test(row.reason))).toHaveLength(3);
    expect(rows.filter(row => row.action === "voice.stop")).toHaveLength(3);
  } finally { db.close(); }
});
