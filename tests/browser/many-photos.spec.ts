import { test, expect, type Page, type Route } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";
import { signUp, signUpRequest } from "./accounts";
import { selectModel } from "./helpers";

/**
 * P1: a message with many photos can be sent while they upload. The reply waits for them on the host (it survives a reload), starts
 * by itself, names the ones that never arrived, and Stop cancels the wait with the photos kept on the message.
 */
const SHOTS = process.env.MODEL_CHAT_P1_SHOTS || path.resolve("test-results", "many-photos");
mkdirSync(SHOTS, { recursive: true });
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(SHOTS, `${name}.png`), animations: "disabled" });

/** Small generated JPEGs (never anyone's photos), each a different colour with its number written on it. */
async function photos(count: number, size = 64) {
  return Promise.all(Array.from({ length: count }, async (_, index) => {
    const number = index + 1;
    const hue = Math.round(index * 360 / count);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size * 2}" height="${size}"><rect width="100%" height="100%" fill="hsl(${hue},70%,55%)"/>`
      + `<text x="50%" y="62%" font-family="Arial" font-size="${Math.round(size * 0.5)}" font-weight="700" text-anchor="middle" fill="#000">${number}</text></svg>`;
    return { name: `IMG_${String(number).padStart(4, "0")}.jpg`, mimeType: "image/jpeg", buffer: await sharp(Buffer.from(svg)).jpeg({ quality: 80 }).toBuffer() };
  }));
}
/** Holds upload parts until the test lets them through (a slow phone), counting how many are on their way at once. */
function throttle() {
  const state = { allowance: 0, inFlight: 0, maxInFlight: 0, waiting: [] as (() => void)[] };
  const allow = (count: number) => {
    state.allowance += count;
    while (state.allowance > 0 && state.waiting.length) { state.allowance--; state.waiting.shift()!(); }
  };
  const hold = async (route: Route) => {
    state.inFlight++; state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    if (state.allowance > 0) state.allowance--;
    else await new Promise<void>(resolve => state.waiting.push(resolve));
    state.inFlight--;
    await route.continue().catch(() => undefined);
  };
  return { state, allow, hold };
}
async function visionModel(page: Page, largest = false) {
  const models = (await (await page.request.get("/api/models")).json()).models as { id: string; name: string; vision?: boolean; maxImages?: number }[];
  const chosen = process.env.MODEL_CHAT_P1_MODEL ? models.find(model => model.id === process.env.MODEL_CHAT_P1_MODEL)
    : models.filter(model => model.vision && (model.maxImages ?? 0) >= (largest ? 1 : 2)).sort((a, b) => (a.maxImages ?? 0) - (b.maxImages ?? 0)).at(largest ? -1 : 0);
  expect(chosen, "a vision-capable model").toBeTruthy();
  return chosen!;
}

test("120 photos: Send while they upload; the reply waits on the host through a reload, Stop keeps the photos, and Retry carries all of them", async ({ page, browser }) => {
  test.setTimeout(240_000);
  await signUp(page, `photos-${randomUUID()}@example.test`, "Synthetic test-only pass! 5678");
  const model = await visionModel(page, true);
  await selectModel(page, model.id);
  const uploads = throttle();
  // One photo's first part hits a passing failure twice; the page tries again by itself with backoff.
  let flaky: string | undefined, flakyFailures = 0;
  await page.route("**/parts/*", async route => {
    const url = route.request().url();
    if (uploads.state.allowance > 0 && !flaky) flaky = url;
    if (url === flaky && flakyFailures < 2) { flakyFailures++; await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Synthetic passing failure." }) }); return; }
    await uploads.hold(route);
  });
  const message = page.getByLabel("Message", { exact: true });
  await message.fill("Describe these photos.");
  await page.locator('input[type="file"]').setInputFiles(await photos(120));
  // A hundred-odd photos read as one line in the message box (no hundred chips), and the box keeps up with typing.
  const summary = page.locator(".composer .file-summary");
  await expect(summary).toContainText("120 photos · 0 uploaded");
  await expect(page.locator(".composer .transfer")).toHaveCount(0);
  await expect.poll(() => uploads.state.inFlight).toBe(6);
  const typed = Date.now();
  await message.press("End"); await message.pressSequentially(" Thanks!");
  await expect(message).toHaveValue("Describe these photos. Thanks!");
  const typingMs = Date.now() - typed;
  expect(typingMs).toBeLessThan(5000);
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  await shot(page, "01-composer-120-photos-uploading");
  await summary.click();
  await expect(page.locator('.composer .transfer[data-active="true"]')).toHaveCount(6);
  await summary.click();

  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const userMessage = page.getByRole("article", { name: "Your message" }).last();
  const reply = page.getByRole("article", { name: "Assistant message" }).last();
  await expect(userMessage.locator(".file-summary")).toContainText("120 photos · 0 uploaded");
  await expect(reply).toContainText("Waiting for 120 of 120 photos to upload");
  await expect(reply.getByRole("button", { name: "Start without them" })).toBeVisible();
  await expect(summary).toHaveCount(0);
  await expect(message).toHaveValue("");
  await shot(page, "02-sent-reply-waiting");

  uploads.allow(30);
  await expect(reply).toContainText("Waiting for 90 of 120 photos to upload", { timeout: 30_000 });
  await expect(userMessage.locator(".file-summary")).toContainText("120 photos · 30 uploaded");
  expect(flakyFailures).toBe(2);
  expect(uploads.state.maxInFlight).toBeLessThanOrEqual(6);
  await shot(page, "03-reply-waiting-30-of-120");
  const chatId = new URL(page.url()).searchParams.get("chat")!;
  const saved = await (await page.request.get(`/api/chats/${chatId}`)).json() as { messages: { id: string; role: string; status: string }[]; attachments: { messageId: string | null; uploadComplete?: number }[] };
  const [sentMessage, waiting] = saved.messages.slice(-2);
  expect(waiting.status).toBe("streaming");
  expect(saved.attachments.filter(file => file.messageId === sentMessage.id)).toHaveLength(120);

  // A reload drops this page's uploads, but the reply keeps waiting on the host and the page shows it again.
  await page.reload();
  await expect(reply).toContainText("Waiting for 90 of 120 photos to upload", { timeout: 20_000 });
  await expect(reply.getByRole("button", { name: "Start without them" })).toBeVisible();
  await expect(userMessage.locator(".file-summary")).toContainText("120 photos · 30 uploaded");
  await shot(page, "04-after-reload-still-waiting");

  // Another account can't leave this message's photos out, read the chat, or stop its reply.
  const other = await browser.newContext({ baseURL: "http://127.0.0.1:3211" });
  try {
    expect((await signUpRequest(other.request, { email: `photos-other-${randomUUID()}@example.test`, password: "Another synthetic password! 6748" })).status()).toBe(200);
    expect((await other.request.post(`/api/chats/${chatId}/messages/${sentMessage.id}/leave-out`, { headers: { origin: "http://127.0.0.1:3211" } })).status()).toBe(404);
    expect((await other.request.get(`/api/chats/${chatId}`)).status()).toBe(404);
  } finally { await other.close(); }

  await page.getByRole("button", { name: "Stop reply", exact: true }).click();
  await expect(reply.locator(".message-status")).toContainText("Stopped while waiting for the attached files");
  await expect(reply.getByRole("button", { name: "Retry" })).toBeVisible();
  const stopped = await (await page.request.get(`/api/chats/${chatId}`)).json() as typeof saved;
  expect(stopped.messages.at(-1)!.status).toBe("cancelled");
  expect(stopped.attachments.filter(file => file.messageId === sentMessage.id)).toHaveLength(120);
  expect(stopped.attachments.filter(file => file.messageId === sentMessage.id && file.uploadComplete !== 0)).toHaveLength(30);
  await shot(page, "05-stopped-photos-kept");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await shot(page, "06-stopped-phone-size");
  await page.setViewportSize({ width: 1280, height: 720 });

  // Retry sends the message again as a new version with all 120 photos; the 90 nobody is sending any more are waited for again.
  await reply.getByRole("button", { name: "Retry" }).click();
  const retried = page.getByRole("article", { name: "Assistant message" }).last();
  await expect(retried).toContainText("Waiting for 90 of 120 photos to upload");
  await expect(page.getByRole("article", { name: "Your message" }).last().locator(".version-count")).toHaveText("2 / 2");
  await shot(page, "07-retry-waiting-again");
  await page.getByRole("button", { name: "Stop reply", exact: true }).click();
  await expect(retried.locator(".message-status")).toContainText("Stopped while waiting");
  const again = await (await page.request.get(`/api/chats/${chatId}`)).json() as { messages: { id: string; role: string; status: string }[]; attachments: { id: string; messageId: string | null; linkedMessageIds?: string[] }[] };
  const version = again.messages.at(-2)!;
  expect(version.id).not.toBe(sentMessage.id);
  expect(again.attachments.filter(file => file.linkedMessageIds?.includes(version.id))).toHaveLength(120);
  console.log(`[many-photos] typing 8 characters with 120 uploads pending took ${typingMs} ms; at most ${uploads.state.maxInFlight} parts in flight`);
});

test("a refused or empty file doesn't stop the rest; a start whose answer is lost isn't duplicated; files sent from another page aren't sent twice", async ({ page, context }) => {
  test.setTimeout(180_000);
  await signUp(page, `photos-edge-${randomUUID()}@example.test`, "Synthetic test-only pass! 5678");
  const model = await visionModel(page, true);
  await selectModel(page, model.id);
  const uploads = throttle();
  await page.route("**/parts/*", route => uploads.hold(route));
  // The first answer to the start is lost after the host has made the files' places; the page asks again with the same batch id.
  let starts = 0;
  await page.route("**/files/start", async route => {
    starts++;
    if (starts === 1) { await route.fetch(); await route.abort("connectionreset"); return; }
    await route.continue();
  });
  await page.locator('input[type="file"]').setInputFiles([...await photos(3), { name: "empty.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) }, { name: "tool.exe", mimeType: "application/octet-stream", buffer: Buffer.from("MZ") }]);
  await expect(page.locator(".notice")).toContainText("2 files not added");
  await expect(page.locator(".composer .transfer").filter({ hasText: "empty.txt" })).toContainText("This file is empty.");
  await expect(page.locator('.composer .transfer[data-active="true"]')).toHaveCount(3);
  expect(starts).toBe(2);
  const chatId = new URL(page.url()).searchParams.get("chat")!;
  const listed = async () => (await (await page.request.get(`/api/chats/${chatId}/files`)).json()).attachments as { id: string; name: string; messageId: string | null }[];
  expect((await listed()).map(file => file.name).sort(), "One place per photo: the repeated start made no second set").toEqual(["IMG_0001.jpg", "IMG_0002.jpg", "IMG_0003.jpg"]);
  await shot(page, "08-refused-files-named");
  // A photo removed while it waits to upload is gone from the host at once, so nothing sent meanwhile can take it.
  await page.getByRole("button", { name: "Remove transfer IMG_0003.jpg", exact: true }).click();
  await expect.poll(async () => (await listed()).map(file => file.name).sort()).toEqual(["IMG_0001.jpg", "IMG_0002.jpg"]);

  // Another page of the same account sends a message with these photos while this page is still uploading them.
  const other = await context.newPage();
  await other.goto(`/?chat=${chatId}`);
  await selectModel(other, model.id);
  await other.getByLabel("Message", { exact: true }).fill("Sent from the other page.");
  await other.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(other.getByRole("article", { name: "Assistant message" }).last()).toContainText("Waiting for 2 of 2 photos to upload");
  await other.getByRole("button", { name: "Stop reply", exact: true }).click();
  await expect(other.getByRole("article", { name: "Assistant message" }).last().locator(".message-status")).toContainText("Stopped while waiting");
  const sentWith = (await listed()).filter(file => file.messageId).map(file => file.name).sort();
  expect(sentWith).toEqual(["IMG_0001.jpg", "IMG_0002.jpg"]);
  await other.close();

  // This page's next message doesn't take them again (the host would refuse it); it carries no files.
  const submissions: { fileIds: string[] }[] = [];
  await page.route("**/messages", async route => {
    submissions.push(route.request().postDataJSON());
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "Synthetic test stops before billable generation." }) });
  });
  await page.getByLabel("Message", { exact: true }).fill("Next question.");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.locator(".notice")).toContainText("Synthetic test stops");
  expect(submissions).toHaveLength(1);
  expect(submissions[0].fileIds).toEqual([]);
  await expect(page.locator('.composer .transfer[data-active="true"]')).toHaveCount(0);
  uploads.allow(1000);
});

test("12 photos on a model with a small image limit: sent while uploading, one fails, the reply starts by itself and names it", async ({ page }) => {
  test.skip(process.env.MODEL_CHAT_P1_REAL !== "1", "Set MODEL_CHAT_P1_REAL=1 to run one real overflow reply (a few Copilot requests).");
  test.setTimeout(420_000);
  await signUp(page, `photos-real-${randomUUID()}@example.test`, "Synthetic test-only pass! 5678");
  const model = await visionModel(page);
  await selectModel(page, model.id);
  const uploads = throttle();
  const names = new Map<string, string>();
  await page.route("**/files/start", async route => {
    const response = await route.fetch();
    const body = await response.json() as { fileIds: string[] };
    const sent = route.request().postDataJSON() as { files: { name: string }[] };
    sent.files.forEach((file, index) => names.set(body.fileIds[index], file.name));
    await route.fulfill({ response, json: body });
  });
  // IMG_0007.jpg can't be uploaded: its parts are refused, so the page gives up on it and the reply goes ahead without it.
  await page.route("**/parts/*", async route => {
    const fileId = route.request().url().split("/files/")[1].split("/")[0];
    if (names.get(fileId) === "IMG_0007.jpg") { await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "Synthetic refused upload." }) }); return; }
    await uploads.hold(route);
  });
  await page.getByLabel("Message", { exact: true }).fill("Each photo shows a large number on a coloured background. List every photo as 'number: colour', one per line, in order.");
  await page.locator('input[type="file"]').setInputFiles(await photos(12, 240));
  await expect.poll(() => uploads.state.inFlight).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const reply = page.getByRole("article", { name: "Assistant message" }).last();
  await expect(reply).toContainText(/Waiting for 1[0-2] of 12 photos to upload/);
  await shot(page, "11-real-waiting");
  const started = Date.now();
  uploads.allow(1000);
  const stages: string[] = [];
  const poll = setInterval(() => { void reply.locator(".pending-reply, .tool-stage").first().textContent({ timeout: 500 }).then(text => { if (text && stages.at(-1) !== text) stages.push(text); }).catch(() => undefined); }, 200);
  try {
    await expect(reply.locator(".files-note")).toContainText("IMG_0007.jpg", { timeout: 120_000 });
    await expect(reply.locator(".markdown")).not.toBeEmpty({ timeout: 300_000 });
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeVisible({ timeout: 300_000 });
  } finally { clearInterval(poll); }
  const chatId = new URL(page.url()).searchParams.get("chat")!;
  const saved = await (await page.request.get(`/api/chats/${chatId}`)).json() as { messages: { status: string; content: string; filesNote?: string }[] };
  const last = saved.messages.at(-1)!;
  expect(last.status).toBe("complete");
  expect(last.filesNote).toContain("IMG_0007.jpg");
  const db = new Database(path.join(process.env.MODEL_CHAT_TEST_DATA_DIR!, "model-chat.db"), { readonly: true });
  let analyses = 0;
  try { analyses = (db.prepare("SELECT count(*) n FROM app_image_analysis a JOIN app_file f ON f.id=a.fileId WHERE f.chatId=?").get(chatId) as { n: number }).n; } finally { db.close(); }
  await shot(page, "12-real-answered");
  console.log(`[many-photos real] model=${model.id} maxImages=${model.maxImages} seconds=${Math.round((Date.now() - started) / 1000)} analysesSaved=${analyses}`);
  console.log(`[many-photos real] stages=${JSON.stringify(stages)}`);
  console.log(`[many-photos real] filesNote=${last.filesNote}`);
  console.log(`[many-photos real] reply=${JSON.stringify(last.content.slice(0, 600))}`);
});
