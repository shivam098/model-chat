import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import JSZip from "jszip";
import sharp from "sharp";
import { pdf } from "../fixtures";
import { selectModel } from "./helpers";

/**
 * ZIP and HTML uploads in the browser: a ZIP with a PDF, a web page, a picture, a recording (transcribed on this PC when local media
 * processing is set up), a program and an archive inside it; and a saved web page on its own. ZIP_HTML_SCREENS_DIR saves screenshots;
 * ZIP_HTML_MODEL=1 also asks the model one question about them (one Copilot reply).
 */
const data = process.env.MODEL_CHAT_TEST_DATA_DIR!;
const shots = process.env.ZIP_HTML_SCREENS_DIR;
const media = existsSync(path.resolve(".local", "media-config.json"));
const fixtures = path.resolve("tests", "fixtures", "voice");
const spoken = (JSON.parse(readFileSync(path.join(fixtures, "fixtures.json"), "utf8")) as { audio: { file: string; mustContain: string[] }[] }).audio.find(item => item.file === "en.wav")!;
const notebook = `<!doctype html><html><head><title>Lab notebook</title><script>document.title = "RAN_SCRIPT"</script></head><body><main>
<h1>Lab notebook</h1><p>The calibration constant is HTML_CONST_7310.</p><p>Read <a href="https://arxiv.org/abs/1706.03762">the paper</a>.</p></main></body></html>`;

test.beforeAll(() => {
  // The test server's own data folder uses this computer's local transcription setup, as the live site does.
  if (media) copyFileSync(path.resolve(".local", "media-config.json"), path.join(data, "media-config.json"));
});

async function signUp(page: Page) {
  const origin = "http://127.0.0.1:3211";
  const body = { email: `zip-${randomUUID()}@example.test`, password: "Synthetic test-only pass! 5678" };
  let response = await page.request.post("/api/auth/sign-up/email", { headers: { origin }, data: body });
  if (response.status() === 429) { await delay(61_000); response = await page.request.post("/api/auth/sign-up/email", { headers: { origin }, data: body }); }
  expect(response.status()).toBe(200);
}
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}

test("a ZIP's files are read as separate uploads and listed; a saved web page gives its text and links, without running scripts", async ({ page }) => {
  test.setTimeout(6 * 60_000);
  const zip = new JSZip();
  zip.file("papers/report.pdf", pdf("ZIP PDF 4412"));
  zip.file("site/notebook.html", notebook);
  zip.file("pics/chart.png", await sharp({ create: { width: 64, height: 48, channels: 3, background: "teal" } }).png().toBuffer());
  zip.file("audio/interview.wav", readFileSync(path.join(fixtures, "en.wav")));
  zip.file("tools/setup.exe", "MZ fake program");
  const inner = new JSZip(); inner.file("deep.txt", "not opened");
  zip.file("old/backup.zip", await inner.generateAsync({ type: "nodebuffer" }));
  const bundle = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });

  await signUp(page);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Attach files", exact: true })).toBeEnabled();
  await page.locator('input[type="file"]').setInputFiles([
    { name: "bundle.zip", mimeType: "application/zip", buffer: bundle },
    { name: "notebook.html", mimeType: "text/html", buffer: Buffer.from(notebook) },
  ]);
  for (const name of ["bundle.zip", "notebook.html"]) await expect(page.getByRole("button", { name: `Preview extracted text for ${name}`, exact: true })).toBeEnabled({ timeout: 180_000 });
  await shot(page, "01-desktop-zip-and-html-ready");

  await page.getByRole("button", { name: "Preview extracted text for bundle.zip", exact: true }).click();
  const preview = page.getByRole("dialog", { name: "bundle.zip" });
  const text = preview.locator(".extracted-text");
  await expect(text).toContainText(/^ZIP archive with 6 files: [45] read, [12] not read\./);
  await expect(text).toContainText(/- tools\/setup\.exe \([^)]*\): a program or script; not opened/);
  await expect(text).toContainText(/- old\/backup\.zip \([^)]*\): an archive inside the archive; not opened/);
  await expect(text).toContainText("ZIP PDF 4412");
  await expect(text).toContainText("HTML_CONST_7310");
  await expect(text).toContainText("===== pics/chart.png =====");
  if (media) for (const word of spoken.mustContain) await expect(text).toContainText(word);
  else await expect(text).toContainText(/audio\/interview\.wav \([^)]*\): Local audio\/video processing is not configured/);
  await shot(page, "02-desktop-zip-contents");
  await preview.getByRole("button", { name: /Close/ }).first().click();

  await page.getByRole("button", { name: "Preview extracted text for notebook.html", exact: true }).click();
  const html = page.getByRole("dialog", { name: "notebook.html" });
  await expect(html.locator(".extracted-text")).toContainText(/^Title: Lab notebook/);
  await expect(html.locator(".extracted-text")).toContainText("Links (1):\n- the paper: https://arxiv.org/abs/1706.03762");
  await expect(html.locator(".extracted-text")).not.toContainText("RAN_SCRIPT");
  await expect(html).toContainText("Scripts aren't run");
  await shot(page, "03-desktop-html-preview");
  await html.getByRole("button", { name: /Close/ }).first().click();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Preview extracted text for bundle.zip", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "bundle.zip" }).locator(".extracted-text")).toContainText("ZIP archive with 6 files");
  await shot(page, "04-phone-zip-contents");
  await page.getByRole("dialog", { name: "bundle.zip" }).getByRole("button", { name: /Close/ }).first().click();
  await page.setViewportSize({ width: 1280, height: 800 });

  if (process.env.ZIP_HTML_MODEL !== "1") return;
  await selectModel(page, process.env.ZIP_HTML_MODEL_ID || "gpt-6-luna", "low");
  await page.getByLabel("Message", { exact: true }).fill("From the attachments only: what code is in the PDF inside bundle.zip, what calibration constant does notebook.html give, which files in the ZIP weren't read, and what is the recording about? Answer in four short lines.");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const reply = page.locator(".message.assistant").last();
  await expect(reply).toContainText("4412", { timeout: 180_000 });
  await expect(reply).toContainText("7310");
  await expect(reply).toContainText(/setup\.exe/);
  await expect(page.getByRole("button", { name: "Stop reply" })).toHaveCount(0, { timeout: 180_000 });
  await shot(page, "05-desktop-model-answer");
});
