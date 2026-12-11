import { test, expect, webkit, chromium, request as api, type Browser, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { Store } from "../../lib/store";
import { signUpRequest } from "./accounts";

// Thinking levels chosen by touch at phone sizes, in WebKit and Chromium (Edge), without model calls. A tapped level must
// apply (including Max, which wraps to a second row), the tap must not fall through to whatever is behind the menu, the menu
// must fit on screen in landscape, the level must survive a reload, and a reply sent with it must show it.
// Set MOBILE_SCREENS_DIR to also save screenshots.
const origin = "http://127.0.0.1:3211";
const shots = process.env.MOBILE_SCREENS_DIR;
const models = [
  { id: "gpt-6-luna", name: "GPT-6 Luna", vision: true, multiplier: 1, levels: ["none", "low", "medium", "high", "xhigh", "max"] },
  { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", vision: true, multiplier: 1, levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "claude-opus-4.6", name: "Claude Opus 4.6", vision: true, multiplier: 1, levels: ["low", "medium", "high", "max"] },
];
const sizes: [number, number][] = [[320, 568], [375, 667], [390, 844], [430, 932], [844, 390], [932, 430]];
const engines: [string, () => Promise<Browser>][] = [["webkit", () => webkit.launch({ channel: "" })], ["chromium", () => chromium.launch({ channel: "msedge" })]];

async function prepare(page: Page) {
  await page.route("**/api/models", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ models, authenticated: true }) }));
  // Records clicks that land outside the open menu while a level is tapped (a tap falling through to the page).
  await page.addInitScript(() => {
    const state = window as unknown as { __stray: string[] };
    state.__stray = [];
    document.addEventListener("click", event => {
      const target = event.target as Element;
      if (!target.closest?.(".model-menu") && !target.closest?.(".model-pill")) state.__stray.push(target.tagName + (target.className ? `.${String(target.className).split(" ")[0]}` : ""));
    }, true);
  });
}
const pill = (page: Page) => page.getByRole("button", { name: /^Model: / });
const menu = (page: Page) => page.getByRole("dialog", { name: "Model and thinking" });
async function tapLevel(page: Page, level: string) {
  if (await menu(page).count() === 0) await pill(page).tap();
  await page.evaluate(() => { (window as unknown as { __stray: string[] }).__stray.length = 0; });
  await menu(page).locator(".thinking-levels label").filter({ has: page.locator(`input[value="${level}"]`) }).locator("span").tap();
  await expect(pill(page)).toHaveAttribute("data-thinking", level);
  await expect(menu(page)).toHaveCount(0);
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => (window as unknown as { __stray: string[] }).__stray), `a tap on ${level} fell through to the page`).toEqual([]);
}

test("thinking levels, including Max, can be chosen by touch on phones in WebKit and Chromium", async () => {
  test.setTimeout(900_000);
  const signer = await api.newContext({ baseURL: origin });
  const signup = await signUpRequest(signer, { email: `thinking-touch-${randomUUID().slice(0, 8)}@example.test`, password: "Synthetic touch test pass! 5521" }, origin);
  expect(signup.status()).toBe(200);
  const storageState = await signer.storageState();
  for (const [engine, launch] of engines) {
    const browser = await launch();
    try {
      for (const [width, height] of sizes) {
        const context = await browser.newContext({ baseURL: origin, viewport: { width, height }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, storageState });
        const page = await context.newPage();
        await prepare(page);
        await page.goto("/");
        await expect(pill(page)).toBeEnabled({ timeout: 30_000 });
        for (const model of models) {
          await pill(page).tap();
          await menu(page).locator("label.model-option").filter({ has: page.locator(`input[value="${model.id}"]`) }).tap();
          await expect(pill(page)).toHaveAttribute("data-model", model.id);
          // The whole menu, including the Thinking row, fits on screen (in landscape it is capped to the room above the button).
          const box = (await menu(page).boundingBox())!;
          expect(box.y, `${engine} ${width}x${height}: menu top`).toBeGreaterThanOrEqual(0);
          expect(box.y + box.height, `${engine} ${width}x${height}: menu bottom`).toBeLessThanOrEqual(height);
          for (const level of model.levels) await tapLevel(page, level);
          if (shots && model.levels.length === 6 && (width === 390 || width === 844)) {
            mkdirSync(shots, { recursive: true });
            await pill(page).tap();
            await page.waitForTimeout(400);
            await page.screenshot({ path: path.join(shots, `max-${engine}-${width}x${height}.png`), animations: "disabled" });
            await page.keyboard.press("Escape");
          }
        }
        await context.close();
      }

      // Max persists with the chat across a reload, and a reply sent with it says Max.
      const context = await browser.newContext({ baseURL: origin, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, storageState });
      const page = await context.newPage();
      await prepare(page);
      const chatId = (await (await context.request.post("/api/chats", { headers: { origin } })).json()).chat.id as string;
      await page.goto(`/?chat=${chatId}`);
      await expect(pill(page)).toBeEnabled({ timeout: 30_000 });
      await pill(page).tap();
      await menu(page).locator("label.model-option").filter({ has: page.locator('input[value="gpt-6-luna"]') }).tap();
      await tapLevel(page, "max");
      await expect.poll(async () => (await (await context.request.get(`/api/chats/${chatId}`)).json()).chat.thinking, { timeout: 15_000 }).toBe("max");
      await page.reload();
      await expect(pill(page)).toHaveAttribute("data-thinking", "max", { timeout: 30_000 });
      // The message goes out with Max (stopped before it reaches a model), and a saved reply at Max says so.
      let sent: Record<string, unknown> | null = null;
      await page.route(`**/api/chats/${chatId}/messages`, async route => {
        sent = route.request().postDataJSON();
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Stopped by the test before reaching a model." }) });
      });
      const composer = page.getByLabel("Message", { exact: true });
      await composer.tap();
      await composer.fill("Think about this as hard as you can.");
      await page.getByRole("button", { name: "Send message", exact: true }).tap();
      await expect.poll(() => sent).toMatchObject({ model: "gpt-6-luna", thinking: "max" });
      await page.unroute(`**/api/chats/${chatId}/messages`);
      const owner = (await (await context.request.get("/api/account")).json()).user.id as string;
      const directory = process.env.MODEL_CHAT_TEST_DATA_DIR!;
      expect(path.basename(directory)).toMatch(/^browser-test-/);
      const db = new Database(path.join(directory, "model-chat.db"));
      try {
        const store = new Store(db);
        const turn = store.beginTurn(owner, chatId, "Think about this as hard as you can.", "gpt-6-luna", [], "max");
        store.saveReply(owner, chatId, turn.assistant.id, "Thought hard about it.", "complete");
      } finally { db.close(); }
      await page.reload();
      await expect(page.locator("article.message.assistant").last().locator(".thinking-tag")).toHaveText("Max");
      await context.close();
    } finally { await browser.close(); }
  }
});
