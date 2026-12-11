import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";
import { Store } from "../../lib/store";
import { AccessService } from "../../lib/access";
import { UploadStore } from "../../lib/upload-store";
import { mediaDay } from "../../lib/media-store";
import { signUpRequest } from "./accounts";

// The media folder from the browser: an upload lands in the chat's folder, a file moved there shows as missing until Rescan
// finds it, and a deleted chat's files are kept under Deleted chats and listed in the index. No model calls.
const origin = "http://127.0.0.1:3211";
const shots = process.env.MEDIA_SCREENS_DIR;
const models = [{ id: "gpt-6-luna", name: "GPT-6 Luna", vision: true, multiplier: 1, levels: ["none", "low", "medium", "high", "xhigh", "max"] }];
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, `${name}.png`), animations: "disabled" });
}
const data = () => process.env.MODEL_CHAT_TEST_DATA_DIR!;
const media = (relative: string) => path.join(data(), "media", ...relative.split("/"));
function withStore<T>(operation: (store: Store, db: Database.Database) => T) {
  expect(path.basename(data())).toMatch(/^browser-test-/);
  const db = new Database(path.join(data(), "model-chat.db"));
  try { return operation(new Store(db), db); } finally { db.close(); }
}
const storagePath = (id: string) => withStore((_, db) => (db.prepare("SELECT storagePath FROM app_file WHERE id=?").get(id) as { storagePath: string }).storagePath);

test("uploads land in the chat's media folder; moved files show as missing until a rescan; deleted chats keep their files", async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/models", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ models, authenticated: true }) }));
  await page.setViewportSize({ width: 1280, height: 900 });
  const email = `media-${randomUUID().slice(0, 8)}@example.test`;
  const signup = await signUpRequest(page.request, { email, password: "Synthetic media test pass! 7719" }, origin);
  expect(signup.status()).toBe(200);
  const owner = (await signup.json()).user as { id: string };

  // An upload through the message box.
  await page.goto("/");
  const notes = Buffer.from("Trip budget: 1,200 EUR\nHotel: 4 nights\n");
  await page.locator('input[type="file"]').setInputFiles({ name: "trip notes.txt", mimeType: "text/plain", buffer: notes });
  const chip = page.locator(".pending-files .file-chip.file-job.ready").filter({ hasText: "trip notes.txt" });
  await expect(chip).toBeVisible({ timeout: 60_000 });
  const uploadChat = new URL(page.url()).searchParams.get("chat") || withStore((_, db) => (db.prepare("SELECT chatId FROM app_file WHERE name='trip notes.txt'").get() as { chatId: string }).chatId);
  const upload = withStore((_, db) => db.prepare("SELECT id,storagePath,length(bytes) inline FROM app_file WHERE chatId=?").get(uploadChat) as { id: string; storagePath: string; inline: number });
  const created = withStore(store => store.chat(owner.id, uploadChat).createdAt);
  expect(upload.storagePath).toBe(`${email}/${mediaDay(created)} New chat/trip notes.txt`);
  expect(upload.inline).toBe(0);
  expect(readFileSync(media(upload.storagePath)).equals(notes)).toBe(true);
  const download = await page.request.get(`/api/chats/${uploadChat}/files/${upload.id}`);
  expect(Buffer.from(await download.body()).equals(notes)).toBe(true);

  // A reply with a generated picture and a generated file, in its own chat.
  const picture = await sharp({ create: { width: 640, height: 400, channels: 3, background: { r: 240, g: 150, b: 60 } } }).png().toBuffer();
  const { chatId, pictureId } = withStore((store, db) => {
    const session = db.prepare("SELECT id FROM session WHERE userId=?").get(owner.id) as { id: string };
    const own = new AccessService(store).resolve(owner.id, session.id);
    const chat = store.createChat(owner.id);
    const turn = store.beginTurn(owner.id, chat.id, "Sunset sketch", "gpt-6-luna", []);
    const uploads = new UploadStore(store);
    const id = uploads.storeGenerated(own, chat.id, turn.assistant.id, { name: "sunset.png", extension: "png", bytes: picture, mimeType: "image/png", text: "[Generated]", notes: "Generated" }).id;
    uploads.storeGenerated(own, chat.id, turn.assistant.id, { name: "palette.txt", extension: "txt", bytes: Buffer.from("orange, gold"), mimeType: "text/plain", text: "[Generated]", notes: "Generated" });
    store.saveReply(owner.id, chat.id, turn.assistant.id, "Here's the sketch and its palette.", "complete");
    return { chatId: chat.id, pictureId: id };
  });
  const day = withStore(store => mediaDay(store.chat(owner.id, chatId).createdAt));
  const original = storagePath(pictureId);
  expect(original).toBe(`${email}/${day} Sunset sketch/sunset.png`);

  // Moved within the folder: the chat shows it as missing, with a rescan.
  mkdirSync(media(`${email}/Sorted`), { recursive: true });
  renameSync(media(original), media(`${email}/Sorted/orange sunset.png`));
  await page.goto(`/?chat=${chatId}`);
  const reply = page.locator(".message.assistant").last();
  const placeholder = reply.locator(".gen-image.placeholder");
  await expect(placeholder).toContainText("Missing from the media folder");
  await expect(placeholder.getByRole("button", { name: "Rescan media folder" })).toBeVisible();
  expect((await page.request.get(`/api/chats/${chatId}/files/${pictureId}`)).status()).toBe(410);
  await shot(page, "01-missing-desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  await placeholder.scrollIntoViewIfNeeded();
  await shot(page, "02-missing-mobile");
  await placeholder.getByRole("button", { name: "Rescan media folder" }).click();
  await expect(page.locator(".notice.success")).toContainText("Found 1 file moved within the media folder.");
  const image = reply.locator(".gen-image img").first();
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(640);
  expect(storagePath(pictureId)).toBe(`${email}/Sorted/orange sunset.png`);
  await shot(page, "03-found-again-mobile");
  await page.setViewportSize({ width: 1280, height: 900 });

  // Deleting the chat keeps its files: the folder moves to Deleted chats and the index lists them.
  await page.getByRole("button", { name: "Delete Sunset sketch" }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Delete/ }).click();
  await expect(page.getByRole("button", { name: "Delete Sunset sketch" })).toHaveCount(0);
  expect(readFileSync(media(`${email}/Deleted chats/${day} Sunset sketch/palette.txt`), "utf8")).toBe("orange, gold");
  expect(existsSync(media(`${email}/${day} Sunset sketch`))).toBe(false);
  expect(readFileSync(media(`${email}/Sorted/orange sunset.png`)).equals(picture)).toBe(true);
  await expect.poll(() => existsSync(media("index.csv")) ? readFileSync(media("index.csv"), "utf8") : "", { timeout: 30_000, intervals: [500, 1000, 2000] })
    .toMatch(new RegExp(`Sunset sketch,${day},Deleted chat,Generated,palette\\.txt`));
  const index = readFileSync(media("index.csv"), "utf8");
  expect(index).toContain(`Active,Uploaded,trip notes.txt,text/plain,${notes.length}`);
  expect(readFileSync(media("index.html"), "utf8")).toContain("Sunset sketch <em>(deleted chat)</em>");
  expect(errors).toEqual([]);
});
