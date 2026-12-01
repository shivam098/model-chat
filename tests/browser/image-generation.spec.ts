import { test, expect, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Store } from "../../lib/store";
import { AccessService } from "../../lib/access";
import { selectModel } from "./helpers";

// Real Copilot image generation (one picture and one edit, each a chat turn plus an image-model call), so it's opt-in.
test.skip(process.env.MODEL_CHAT_IMAGE_E2E !== "1", "Set MODEL_CHAT_IMAGE_E2E=1 to make one real picture and one edit with Copilot's image model.");

const password = "Test-only password! 48291";
const shots = process.env.IMAGE_GEN_SCREENS_DIR;
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}
async function ask(page: Page, text: string, stages: string[]) {
  await page.getByLabel("Message", { exact: true }).fill(text);
  await page.getByRole("button", { name: "Send message" }).click();
  const seen = page.getByText(/Generating an image|Editing the image/).first();
  try { await seen.waitFor({ timeout: 120_000 }); stages.push(await seen.innerText()); } catch { /* The stage can pass between polls. */ }
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible({ timeout: 360_000 });
  return page.locator(".message.assistant").last();
}
async function shownImage(reply: ReturnType<Page["locator"]>) {
  const image = reply.locator(".gen-image img").first();
  await expect(image).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBeGreaterThan(256);
  return image;
}

test("a real picture and an edit with Copilot's image model, shown in the chat and saved once in the media folder", async ({ page }) => {
  test.setTimeout(20 * 60_000);
  const data = process.env.MODEL_CHAT_TEST_DATA_DIR!;
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  const email = `images-${randomUUID().slice(0, 8)}@example.test`;
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account", exact: true }).click();
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Start with a question or a file" })).toBeVisible();
  let db = new Database(path.join(data, "model-chat.db"));
  try { new AccessService(new Store(db)).setRoleLocally(email, "superuser"); } finally { db.close(); }
  await page.reload();
  expect((await (await page.request.get("/api/web-status")).json()).enabled).toBe(true);
  const models = (await (await page.request.get("/api/models")).json()).models as { id: string; vision: boolean; multiplier?: number }[];
  const vision = models.filter(model => model.vision).sort((a, b) => (a.multiplier ?? 99) - (b.multiplier ?? 99));
  const model = vision.find(item => item.id === (process.env.MODEL_CHAT_IMAGE_MODEL || "gpt-6-luna")) ?? vision[0];
  expect(model, "a vision-capable model is needed to edit the picture").toBeTruthy();
  await selectModel(page, model.id);

  const stages: string[] = [];
  const first = await ask(page, "Make me a picture of a cow in Paris, with the Eiffel Tower behind it.", stages);
  const picture = await shownImage(first);
  await first.scrollIntoViewIfNeeded();
  await shot(page, "01-cow-in-paris-desktop");
  await picture.click();
  await expect(page.locator(".lightbox-image")).toBeVisible();
  await shot(page, "02-full-screen-desktop");
  await page.keyboard.press("Escape");

  const second = await ask(page, "Now make the cow purple. Keep everything else the same.", stages);
  await shownImage(second);
  await second.scrollIntoViewIfNeeded();
  await shot(page, "03-edited-purple-cow-desktop");

  // Saved once: each picture is a generated file of its reply, in the chat's media folder, with no copy in the database.
  const chatId = new URL(page.url()).searchParams.get("chat")!;
  db = new Database(path.join(data, "model-chat.db"), { readonly: true });
  let rows: { id: string; name: string; storagePath: string; contentHash: string; inline: number; chunks: number; stage: string; role: string }[];
  let audit: { action: string; reason: string }[];
  try {
    rows = db.prepare(`SELECT f.id,f.name,f.storagePath,f.contentHash,length(f.bytes) inline,(SELECT count(*) FROM app_file_chunk c WHERE c.fileId=f.id) chunks,j.stage,m.role
      FROM app_file f JOIN app_file_job j ON j.fileId=f.id JOIN app_message m ON m.id=f.messageId WHERE f.chatId=? ORDER BY f.createdAt`).all(chatId) as typeof rows;
    audit = db.prepare("SELECT action,reason FROM app_audit WHERE action IN ('image.generate','image.usage','code.run') ORDER BY id").all() as typeof audit;
  } finally { db.close(); }
  console.log(JSON.stringify({ model: model.id, stages, files: rows.map(row => ({ name: row.name, path: row.storagePath, stage: row.stage })), audit }, null, 2));
  expect(rows.length).toBeGreaterThanOrEqual(2);
  for (const row of rows) {
    expect(row.role).toBe("assistant");
    expect(row.stage).toBe("Created with Copilot image generation");
    expect(row.inline + row.chunks).toBe(0);
    const file = path.join(data, "media", ...row.storagePath.split("/"));
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file).subarray(0, 4).toString("hex")).toMatch(/^(89504e47|ffd8ff|52494646)/);
  }
  expect(rows[0].storagePath.startsWith(`${email}/`)).toBe(true);
  expect(audit.filter(row => row.action === "image.generate").map(row => row.reason)).toEqual(expect.arrayContaining(["generated", "edited"]));
  expect(audit.filter(row => row.action === "image.usage" && / AI credits/.test(row.reason)).length, "Each picture's cost is recorded").toBeGreaterThanOrEqual(2);
  expect(rows.map(row => row.name)).toEqual(["cow-in-paris-eiffel-tower.png", "cow-purple-edited.png"]);
  expect(audit.some(row => row.action === "code.run"), "Pictures come from the image model, not the code runner").toBe(false);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const firstMobile = page.locator(".message.assistant").first();
  await shownImage(firstMobile);
  await firstMobile.scrollIntoViewIfNeeded();
  await shot(page, "04-cow-in-paris-mobile");
  const secondMobile = page.locator(".message.assistant").last();
  await shownImage(secondMobile);
  await secondMobile.scrollIntoViewIfNeeded();
  await shot(page, "05-edited-purple-cow-mobile");
  await secondMobile.locator(".gen-image-open").first().click();
  await expect(page.locator(".lightbox-image")).toBeVisible();
  await shot(page, "06-full-screen-mobile");
  await page.keyboard.press("Escape");
  expect(errors).toEqual([]);
});
