import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";
import { Store } from "../../lib/store";
import { AccessService } from "../../lib/access";
import { UploadStore } from "../../lib/upload-store";
import { detectOutput } from "../../lib/code-tool";

/** Coding-mode project folders a test made in the system temp folder, removed after each test whether it passed or not. */
const projects: string[] = [];
const tempProject = (prefix: string) => { const folder = mkdtempSync(path.join(os.tmpdir(), prefix)); projects.push(folder); return folder; };
test.afterEach(() => { for (const folder of projects.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); });

// Images the model produced appear in the conversation like ChatGPT (large, full screen on click or tap, a download button),
// in chat and in coding mode, on desktop and mobile; no model calls. Set IMAGE_SCREENS_DIR to also save screenshots.
const origin = "http://127.0.0.1:3211";
const shots = process.env.IMAGE_SCREENS_DIR;
const models = [{ id: "gpt-6-luna", name: "GPT-6 Luna", vision: true, multiplier: 1, levels: ["none", "low", "medium", "high", "xhigh", "max"] }];
async function shot(page: Page, name: string, fullPage = false) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage, animations: "disabled" });
}
function withStore<T>(operation: (store: Store, db: Database.Database) => T) {
  const directory = process.env.MODEL_CHAT_TEST_DATA_DIR!;
  expect(path.basename(directory)).toMatch(/^browser-test-/);
  const db = new Database(path.join(directory, "model-chat.db"));
  try { return operation(new Store(db), db); } finally { db.close(); }
}
const chart = (background: string, bars: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">
  <rect width="640" height="400" fill="${background}"/><text x="32" y="48" font-family="Arial" font-size="26" fill="#222">Quarterly sales</text>
  ${[120, 210, 160, 260].map((h, i) => `<rect x="${70 + i * 140}" y="${360 - h}" width="90" height="${h}" rx="6" fill="${bars}"/>`).join("")}
  <line x1="40" y1="360" x2="610" y2="360" stroke="#555" stroke-width="2"/></svg>`);
function bmp(width: number, height: number) {
  const stride = Math.ceil(width * 3 / 4) * 4, buffer = Buffer.alloc(54 + stride * height);
  buffer.write("BM", 0, "latin1"); buffer.writeUInt32LE(buffer.length, 2); buffer.writeUInt32LE(54, 10); buffer.writeUInt32LE(40, 14);
  buffer.writeInt32LE(width, 18); buffer.writeInt32LE(height, 22); buffer.writeUInt16LE(1, 26); buffer.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = 54 + y * stride + x * 3;
    buffer[at] = 200; buffer[at + 1] = Math.round(255 * x / width); buffer[at + 2] = Math.round(255 * y / height);
  }
  return buffer;
}

test("generated images show in the conversation with a full-screen view and download, in chat and coding mode, on desktop and mobile", async ({ page, browser }) => {
  test.setTimeout(300_000);
  await page.route("**/api/models", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ models, authenticated: true }) }));
  await page.setViewportSize({ width: 1280, height: 900 });
  const email = `images-${randomUUID().slice(0, 8)}@example.test`;
  const signup = await page.request.post("/api/auth/sign-up/email", { headers: { origin }, data: { email, password: "Synthetic image test pass! 5521" } });
  expect(signup.status()).toBe(200);
  const owner = (await signup.json()).user as { id: string };
  const svg = chart("#ffffff", "#2f8f5b");
  const outputs: [string, Buffer][] = [
    ["sales.png", await sharp(chart("#ffffff", "#3b6fd8")).png().toBuffer()],
    ["photo.jpg", await sharp({ create: { width: 900, height: 600, channels: 3, background: { r: 230, g: 160, b: 90 } } }).jpeg().toBuffer()],
    ["spinner.gif", await sharp(chart("#fff8e1", "#e0a100")).gif().toBuffer()],
    ["badge.webp", await sharp(chart("#f3e8ff", "#7c4dff")).webp().toBuffer()],
    ["logo.svg", svg],
    ["legacy.bmp", bmp(320, 200)],
    ["scan.tiff", await sharp(chart("#eef6ff", "#2266aa")).tiff().toBuffer()],
    ["hero.avif", await sharp(chart("#e8fff1", "#11aa55")).avif().toBuffer()],
    ["phone.heic", Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1heic", "latin1")],
    ["notes.txt", Buffer.from("Not an image")],
  ];
  const ids: Record<string, string> = {};
  const chatId = withStore((store, db) => {
    const session = db.prepare("SELECT id FROM session WHERE userId=?").get(owner.id) as { id: string };
    const own = new AccessService(store).resolve(owner.id, session.id);
    const chat = store.createChat(owner.id);
    const turn = store.beginTurn(owner.id, chat.id, "Make a chart in every image format you can.", "gpt-6-luna", [], "max");
    const uploads = new UploadStore(store);
    for (const [name, bytes] of outputs) {
      const detected = detectOutput(name, bytes);
      if ("blocked" in detected) throw new Error(`blocked ${name}`);
      ids[name] = uploads.storeGenerated(own, chat.id, turn.assistant.id, { name, extension: detected.extension, bytes, mimeType: detected.mimeType, text: "[Generated]", notes: "Generated" }).id;
    }
    store.saveReply(owner.id, chat.id, turn.assistant.id, "Here is the chart in each format.", "complete");
    return chat.id;
  });
  await page.goto(`/?chat=${chatId}`);
  const reply = page.locator("article.message.assistant").last();
  await expect(reply).toContainText("Here is the chart in each format.");
  const shown = ["sales.png", "photo.jpg", "spinner.gif", "badge.webp", "logo.svg", "legacy.bmp", "scan.tiff", "hero.avif"];
  for (const name of shown) {
    const image = reply.locator(`img[alt="${name}"]`);
    await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth), { message: name }).toBeGreaterThan(0);
    expect((await image.boundingBox())!.width, `${name} is shown at a good size`).toBeGreaterThan(250);
  }
  // Images get no download chip of their own; a format the chat can't draw gets a placeholder with its download; other files keep their chip.
  await expect(reply.locator(".sent-files")).toContainText("notes.txt");
  for (const name of shown) await expect(reply.locator(".sent-files")).not.toContainText(name);
  const heic = reply.getByRole("figure", { name: "phone.heic (can't be shown here)" });
  await expect(heic).toContainText("This image can't be shown here.");
  await expect(heic.getByRole("link", { name: "Download phone.heic" })).toHaveAttribute("href", `/api/chats/${chatId}/files/${ids["phone.heic"]}`);
  // The SVG shows as a drawn PNG; its download is the original SVG.
  const drawn = await page.request.get(`/api/chats/${chatId}/files/${ids["logo.svg"]}/preview`);
  expect(drawn.headers()["content-type"]).toBe("image/png");
  expect(drawn.headers()["content-security-policy"]).toContain("sandbox");
  await expect(reply.getByRole("link", { name: "Download logo.svg" })).toHaveAttribute("href", `/api/chats/${chatId}/files/${ids["logo.svg"]}`);
  const original = await page.request.get(`/api/chats/${chatId}/files/${ids["logo.svg"]}`);
  expect(Buffer.from(await original.body()).equals(svg)).toBe(true);
  expect(original.headers()["content-disposition"]).toMatch(/^attachment;/);
  await reply.locator('img[alt="sales.png"]').scrollIntoViewIfNeeded();
  await shot(page, "images-inline-desktop");

  // Full screen: click opens it, with download and close; Escape closes and returns focus.
  await reply.getByRole("button", { name: "Open sales.png full size" }).click();
  const viewer = page.getByRole("dialog", { name: "sales.png" });
  await expect(viewer).toBeVisible();
  await expect(viewer.getByRole("link", { name: "Download sales.png" })).toHaveAttribute("href", `/api/chats/${chatId}/files/${ids["sales.png"]}`);
  const big = (await viewer.locator('img[alt="sales.png"]').boundingBox())!;
  expect(big.width).toBeGreaterThan(900);
  await shot(page, "images-fullscreen-desktop");
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect(reply.getByRole("button", { name: "Open sales.png full size" })).toBeFocused();

  // Phone: images fit the width, the download button is always visible, and a tap opens full screen.
  const phone = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, storageState: await page.context().storageState() });
  const mobile = await phone.newPage();
  await mobile.route("**/api/models", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ models, authenticated: true }) }));
  await mobile.goto(`/?chat=${chatId}`);
  const mobileReply = mobile.locator("article.message.assistant").last();
  const mobileImage = mobileReply.locator('img[alt="sales.png"]');
  await expect.poll(() => mobileImage.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await mobileImage.scrollIntoViewIfNeeded();
  await expect(mobileReply.getByRole("link", { name: "Download sales.png" })).toBeVisible();
  await shot(mobile, "images-inline-mobile");
  await mobileReply.getByRole("button", { name: "Open sales.png full size" }).tap();
  await expect(mobile.getByRole("dialog", { name: "sales.png" })).toBeVisible();
  await shot(mobile, "images-fullscreen-mobile");
  await mobile.getByRole("button", { name: "Close image" }).tap();
  await expect(mobile.getByRole("dialog", { name: "sales.png" })).toHaveCount(0);
  await phone.close();

  // Coding mode: images a command made in the project, an image file the model wrote, and an older Simulator screenshot card.
  const project = tempProject("model-chat-images-code-");
  mkdirSync(path.join(project, "out"), { recursive: true });
  mkdirSync(path.join(project, ".modelchat", "screenshots"), { recursive: true });
  writeFileSync(path.join(project, "out", "chart.png"), await sharp(chart("#ffffff", "#d0453b")).png().toBuffer());
  writeFileSync(path.join(project, "logo.svg"), svg);
  writeFileSync(path.join(project, ".modelchat", "screenshots", "sim.png"), await sharp({ create: { width: 390, height: 844, channels: 3, background: { r: 240, g: 240, b: 245 } } }).png().toBuffer());
  const codeChat = withStore(store => {
    new AccessService(store).setRoleLocally(email, "superuser");
    const chat = store.createChat(owner.id, { projectPath: project });
    const turn = store.beginTurn(owner.id, chat.id, "Plot the sales and add a logo.", "gpt-6-luna", []);
    store.addCodeEvent(owner.id, chat.id, turn.assistant.id, "command", { tool: "powershell", command: "python plot.py", status: "done", output: "Saved out/chart.png", projectImages: ["out/chart.png"] });
    store.addCodeEvent(owner.id, chat.id, turn.assistant.id, "file", { tool: "create", path: "logo.svg", action: "Created", status: "done", diff: "--- /dev/null\n+++ b/logo.svg\n@@ -0,0 +1 @@\n+<svg …/>" });
    store.addCodeEvent(owner.id, chat.id, turn.assistant.id, "command", { tool: "bash", command: "./ios.sh run", status: "done", output: "Screenshot saved", images: ["sim.png"] });
    store.saveReply(owner.id, chat.id, turn.assistant.id, "Plotted the sales and added logo.svg.", "complete");
    return chat.id;
  });
  await page.goto(`/?chat=${codeChat}`);
  for (const name of ["chart.png", "logo.svg", "sim.png"]) await expect.poll(() => page.locator(`.code-card img[alt="${name}"]`).evaluate(element => (element as HTMLImageElement).naturalWidth), { message: name }).toBeGreaterThan(0);
  await expect(page.locator(".code-card").getByRole("link", { name: "Download chart.png" })).toHaveAttribute("href", /image\?path=out%2Fchart\.png&download=1$/);
  const svgDownload = await page.request.get(`/api/code/chats/${codeChat}/image?path=logo.svg&download=1`);
  expect(Buffer.from(await svgDownload.body()).equals(svg)).toBe(true);
  expect((await page.request.get(`/api/code/chats/${codeChat}/image?path=..%2Fsecret.png`)).status()).toBe(404);
  await page.locator('.code-card img[alt="chart.png"]').scrollIntoViewIfNeeded();
  await shot(page, "images-code-cards-desktop");
  await page.getByRole("button", { name: "Workspace" }).click();
  const panel = page.getByRole("complementary", { name: "Project workspace" });
  await expect(panel.getByRole("tab", { name: /Changes/ })).toHaveAttribute("aria-selected", "true");
  for (const name of ["chart.png", "logo.svg", "sim.png"]) await expect.poll(() => panel.locator(`img[alt="${name}"]`).evaluate(element => (element as HTMLImageElement).naturalWidth), { message: `Changes: ${name}` }).toBeGreaterThan(0);
  await shot(page, "images-code-changes-desktop");
  // Another account can't load any of it.
  const other = await browser.newContext({ baseURL: origin });
  try {
    expect((await other.request.post("/api/auth/sign-up/email", { headers: { origin }, data: { email: `images-other-${randomUUID().slice(0, 8)}@example.test`, password: "Another image test pass! 9134" } })).status()).toBe(200);
    expect((await other.request.get(`/api/chats/${chatId}/files/${ids["logo.svg"]}/preview`)).status()).toBe(404);
    expect([403, 404]).toContain((await other.request.get(`/api/code/chats/${codeChat}/image?path=out%2Fchart.png`)).status());
  } finally { await other.close(); }
});
