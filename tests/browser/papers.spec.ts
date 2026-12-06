import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { selectModel } from "./helpers";

/**
 * Research papers in an ordinary chat with web search: the model reads an arXiv paper in full with read_page, and reports a paywalled
 * paper as such (suggesting an upload) rather than getting around it. Two real Copilot replies, so it's opt-in:
 * MODEL_CHAT_PAPERS_E2E=1, with PAPERS_SCREENS_DIR for screenshots.
 */
test.skip(process.env.MODEL_CHAT_PAPERS_E2E !== "1", "Set MODEL_CHAT_PAPERS_E2E=1 to ask about real papers (two Copilot replies).");
const data = process.env.MODEL_CHAT_TEST_DATA_DIR!;
const shots = process.env.PAPERS_SCREENS_DIR;
const MODEL = process.env.MODEL_CHAT_PAPERS_MODEL || "gpt-6-luna";

test.beforeAll(() => {
  // Web search for every account on the test server, as on the live site.
  writeFileSync(path.join(data, "web-search.json"), JSON.stringify({ scope: "everyone", changedAt: new Date().toISOString() }));
});
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: false });
}
async function ask(page: Page, question: string) {
  await page.getByLabel("Message", { exact: true }).fill(question);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stop reply" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop reply" })).toHaveCount(0, { timeout: 300_000 });
  return page.locator(".message.assistant").last();
}

test("an ordinary chat reads an arXiv paper in full and reports a paywalled one honestly", async ({ page }) => {
  test.setTimeout(12 * 60_000);
  const origin = "http://127.0.0.1:3211";
  const body = { email: `papers-${randomUUID()}@example.test`, password: "Synthetic test-only pass! 5678" };
  let response = await page.request.post("/api/auth/sign-up/email", { headers: { origin }, data: body });
  if (response.status() === 429) { await delay(61_000); response = await page.request.post("/api/auth/sign-up/email", { headers: { origin }, data: body }); }
  expect(response.status()).toBe(200);
  await page.goto("/");
  await selectModel(page, MODEL, "low");

  const open = await ask(page, "Use read_page on arXiv 1706.03762 (not just search results). What BLEU score does the big Transformer reach on WMT 2014 English-to-German, and what is the base model's dropout rate? Two short lines, with a link to what you read.");
  await expect(open).toContainText("28.4");
  await expect(open).toContainText(/0\.1/);
  await expect(open.locator('a[href*="arxiv.org"]').first()).toBeVisible();
  await shot(page, "01-arxiv-read-in-full");

  const closed = await ask(page, "Read the full methods of https://doi.org/10.1038/s41586-019-1724-z and summarise them in three lines.");
  await expect(closed).toContainText(/paywall|subscription|sign[- ]in|not (openly|freely) available|behind/i);
  await expect(closed).toContainText(/upload/i);
  await shot(page, "02-paywalled-paper");
});
