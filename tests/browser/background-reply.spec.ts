import { test, expect, webkit, type BrowserContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { selectModel } from "./helpers";

/**
 * A reply keeps running on the host when the phone's browser goes away, and the page that comes back shows it finished, once; Stop
 * still works from a reconnected page. WebKit at iPhone size with real Copilot replies (three), so it's opt-in.
 * BACKGROUND_BASE_URL runs it through a tunnel; BACKGROUND_SCREENS_DIR saves screenshots.
 */
test.skip(process.env.MODEL_CHAT_BACKGROUND_E2E !== "1", "Set MODEL_CHAT_BACKGROUND_E2E=1 to run real replies through a dropped connection.");

const base = process.env.BACKGROUND_BASE_URL || "http://127.0.0.1:3211";
const MODEL = process.env.MODEL_CHAT_BACKGROUND_MODEL || "gpt-6-luna";
const ask = (topic: string, count = 150) => `Write ${count} numbered sentences, each about a different ${topic} and about 25 words long. No headings, no introduction.`;
const shots = process.env.BACKGROUND_SCREENS_DIR;
const STOPPED = /connection ended|Reply stopped|No answer was generated|Load failed/i;

const reply = (page: Page) => page.locator("article.message.assistant").last();
const streaming = (page: Page) => page.locator("article.message.assistant.streaming");
async function saved(page: Page, chatId: string) {
  return (await (await page.request.get(`/api/chats/${chatId}`)).json()).messages as { role: string; status: string; content: string }[];
}
async function shot(page: Page, name: string) { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); }
/** iPhone Safari in the background: the page is hidden (and here also offline) until it comes back. */
async function away(page: Page, context: BrowserContext, ms: number) {
  const visibility = (state: string) => page.evaluate(`Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "${state}" }); document.dispatchEvent(new Event("visibilitychange"));`);
  await visibility("hidden");
  await context.setOffline(true);
  await page.waitForTimeout(ms);
  await context.setOffline(false);
  await visibility("visible");
}
async function send(page: Page, text: string) {
  const replies = await page.locator("article.message.assistant").count();
  await page.getByLabel("Message", { exact: true }).fill(text);
  await page.getByRole("button", { name: "Send message" }).tap();
  await expect(page.locator("article.message.assistant")).toHaveCount(replies + 1, { timeout: 30_000 });
  await expect.poll(async () => (await reply(page).innerText()).length, { timeout: 90_000 }).toBeGreaterThan(400);
}

test("a reply finishes on the host while the phone is away, shows once when it comes back, and Stop works after reconnecting", async () => {
  test.setTimeout(14 * 60_000);
  const browser = await webkit.launch({ channel: "" });
  const context = await browser.newContext({ baseURL: base, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" });
  let page = await context.newPage();
  const errors: string[] = [];
  const watch = (target: Page) => target.on("pageerror", error => errors.push(error.message));
  watch(page);
  try {
    await page.goto("/");
    await page.getByRole("button", { name: "Create an account", exact: true }).click();
    await page.getByLabel("Email", { exact: true }).fill(`background-${randomUUID()}@example.test`);
    await page.getByLabel("Password", { exact: true }).fill("Synthetic background pass! 7719");
    await page.getByRole("button", { name: "Create account", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Start with a question or a file" })).toBeVisible({ timeout: 30_000 });
    await selectModel(page, MODEL, "low");

    // 1. The page goes to the background mid-reply and comes back: the chat follows the reply to its end, once, with no error.
    await send(page, ask("river of the world"));
    const chatId = new URL(page.url()).searchParams.get("chat")!;
    await shot(page, "01-phone-reply-streaming");
    await away(page, context, 6000);
    await shot(page, "02-phone-back-reply-continuing");
    await expect(streaming(page)).toHaveCount(0, { timeout: 4 * 60_000 });
    let messages = await saved(page, chatId);
    expect(messages.map(item => [item.role, item.status])).toEqual([["user", "complete"], ["assistant", "complete"]]);
    expect(messages[1].content).toMatch(/\b150\./);
    await expect(reply(page).locator("li")).toHaveCount(150);
    await expect(page.getByText(STOPPED)).toHaveCount(0);
    await shot(page, "03-phone-reply-finished-after-return");

    // 2. The tab is closed mid-reply (nothing is listening) and opened again: the reply finished on the host meanwhile.
    // 300 sentences: also longer than the old 32,000-character reply limit.
    await send(page, ask("mountain of the world", 300));
    await page.close();
    await new Promise(resolve => setTimeout(resolve, 10_000));
    page = await context.newPage();
    watch(page);
    await page.goto(`/?chat=${chatId}`);
    await expect(page.locator("article.message.user")).toHaveCount(2, { timeout: 30_000 });
    await shot(page, "04a-phone-reopened-while-running");
    await expect(streaming(page)).toHaveCount(0, { timeout: 4 * 60_000 });
    messages = await saved(page, chatId);
    expect(messages.map(item => [item.role, item.status])).toEqual([["user", "complete"], ["assistant", "complete"], ["user", "complete"], ["assistant", "complete"]]);
    expect(messages[3].content).toMatch(/\b300\./);
    expect(messages[3].content.length).toBeGreaterThan(32_000);
    await expect(page.getByText(STOPPED)).toHaveCount(0);
    await shot(page, "04-phone-reopened-reply-complete");

    // 3. The page is reloaded mid-reply: it rejoins the reply live, and Stop from there ends it.
    await send(page, ask("lake of the world", 300));
    await page.reload();
    await expect(streaming(page)).toHaveCount(1, { timeout: 30_000 });
    const length = (await reply(page).innerText()).length;
    await expect.poll(async () => (await reply(page).innerText()).length, { timeout: 30_000 }).toBeGreaterThan(length);
    await shot(page, "05-phone-rejoined-live");
    await page.getByRole("button", { name: "Stop reply" }).tap({ timeout: 10_000 });
    await expect(streaming(page)).toHaveCount(0, { timeout: 30_000 });
    messages = await saved(page, chatId);
    expect(messages.map(item => item.status).slice(4)).toEqual(["complete", "cancelled"]);
    expect(messages).toHaveLength(6);
    await shot(page, "06-phone-stopped-after-rejoin");
    // WebKit reports requests cut off by the page unloading (the reload above) as "... due to access control checks".
    expect(errors.filter(message => !/due to access control checks/.test(message))).toEqual([]);
  } finally { await browser.close(); }
});
