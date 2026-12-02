import { test, expect, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { Store } from "../../lib/store";
import { AccessService } from "../../lib/access";
import { selectModel, openAccount } from "./helpers";

// Real Brave on the public internet plus one real Copilot turn, so it's opt-in.
test.skip(process.env.MODEL_CHAT_BRAVE_E2E !== "1", "Set MODEL_CHAT_BRAVE_E2E=1 to run the real browser flow (needs Brave, internet and one Copilot turn).");

const password = "Test-only password! 48291";
const shots = process.env.BROWSER_SCREENS_DIR;
async function shot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}
async function signUp(page: Page, address: string) {
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account", exact: true }).click();
  await page.getByLabel("Email", { exact: true }).fill(address);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Start with a question or a file" })).toBeVisible();
}
async function signIn(page: Page, address: string) {
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill(address);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Start with a question or a file" })).toBeVisible();
}
const panel = (page: Page) => page.getByRole("complementary", { name: "Browser" });
/** The live view has drawn a real page (many distinct colours), not just a blank frame. */
async function drawn(page: Page) {
  await expect.poll(async () => panel(page).locator("canvas").evaluate(node => {
    const canvas = node as HTMLCanvasElement;
    const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
    const colours = new Set<number>();
    for (let index = 0; index < pixels.length; index += 4 * 97) colours.add((pixels[index] << 16) | (pixels[index + 1] << 8) | pixels[index + 2]);
    return colours.size;
  }), { timeout: 30_000 }).toBeGreaterThan(3);
}
async function go(page: Page, address: string) {
  const bar = panel(page).getByLabel("Address");
  await bar.fill(address);
  await bar.press("Enter");
}

test("browser: live view on desktop and phone, address bar, take-over and hand-back, close and reopen, one real model turn, none while acting", async ({ page, browser }) => {
  test.setTimeout(10 * 60_000);
  const data = process.env.MODEL_CHAT_TEST_DATA_DIR!;
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  const ownerEmail = `owner-${randomUUID()}@example.test`;
  await signUp(page, ownerEmail);

  // The Browser switch opens the panel and starts this account's own Brave.
  await page.getByRole("button", { name: "Browser", exact: true }).click();
  await expect(page.getByRole("button", { name: "Browser", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(panel(page).getByRole("status").filter({ hasText: "Ready" })).toBeVisible({ timeout: 60_000 });
  await expect(panel(page).locator("canvas")).toBeVisible();
  await go(page, "example.com");
  await expect(panel(page).getByRole("tab", { name: "Example Domain" })).toBeVisible({ timeout: 30_000 });
  await drawn(page);
  await expect(panel(page).getByLabel("Address")).toHaveValue("example.com");
  // Using the address bar is the user's own input, so the user is in control until they hand it back.
  await expect(panel(page).getByRole("status").filter({ hasText: "You're in control" })).toBeVisible();
  await panel(page).getByRole("button", { name: "Hand back" }).click();
  await expect(panel(page).getByRole("status").filter({ hasText: "Ready" })).toBeVisible();
  await panel(page).getByRole("button", { name: "Take over" }).click();
  await expect(panel(page).getByRole("status").filter({ hasText: "You're in control" })).toBeVisible();
  await panel(page).getByRole("button", { name: "Hand back" }).click();
  await expect(panel(page).getByRole("status").filter({ hasText: "Ready" })).toBeVisible();
  await panel(page).locator("canvas").click({ position: { x: 40, y: 40 } });
  await expect(panel(page).getByRole("status").filter({ hasText: "You're in control" })).toBeVisible();
  // A refused address shows why, in the page and in the panel.
  await go(page, "127.0.0.1:3210");
  await expect(panel(page).locator(".browser-notice")).toContainText("Blocked", { timeout: 20_000 });
  await go(page, "http://localhost:3211/");
  await expect(panel(page).locator(".browser-notice")).toContainText("Blocked localhost", { timeout: 20_000 });
  await go(page, "example.com");
  await expect(panel(page).getByRole("tab", { name: "Example Domain" })).toBeVisible({ timeout: 30_000 });
  await expect(panel(page).getByRole("button", { name: "Hand back" })).toBeVisible();
  await shot(page, "01-desktop-live-view");

  // One real turn, sent while the user is still in control: sending hands the browser to the model, which opens a public page and reads it.
  const models = (await (await page.request.get("/api/models")).json()).models as { id: string }[];
  const model = models.find(item => item.id === (process.env.MODEL_CHAT_BROWSER_MODEL || "gpt-6-luna"))?.id || models[0].id;
  await selectModel(page, model);
  await page.getByLabel("Message", { exact: true }).fill("Use the browser: open https://www.wikipedia.org and tell me, in one short sentence, what the large heading on that page says.");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(panel(page).getByRole("status").filter({ hasText: "Model is using it" })).toBeVisible({ timeout: 120_000 });
  await shot(page, "02-model-using-the-browser");
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible({ timeout: 300_000 });
  const reply = page.locator(".message.assistant").last();
  await expect(reply).toContainText(/Wikipedia/i);
  await expect(panel(page).getByRole("tab", { name: /Wikipedia/ })).toBeVisible();
  await drawn(page);
  await shot(page, "03-model-reply-with-browser");

  // Close keeps the profile; Open starts it again.
  await panel(page).getByRole("button", { name: "Close the browser" }).click();
  await expect(panel(page).getByText("The browser is closed.")).toBeVisible();
  await panel(page).getByRole("button", { name: "Open the browser" }).click();
  await expect(panel(page).getByRole("status").filter({ hasText: "Ready" })).toBeVisible({ timeout: 60_000 });

  // Account & connection explains the browser and offers Clear browser data.
  const account = await openAccount(page);
  await expect(account.getByRole("heading", { name: "Browser" })).toBeVisible();
  await expect(account.getByText(/public internet sites only/)).toBeVisible();
  await expect(account.getByRole("button", { name: "Clear browser data" })).toBeVisible();
  await page.keyboard.press("Escape");

  // Phone: the same account, full-screen live view, tap takes over, Drag and Keyboard are offered.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
  const mobile = await phone.newPage();
  try {
    await signIn(mobile, ownerEmail);
    await mobile.getByRole("button", { name: "Browser", exact: true }).click();
    await expect(panel(mobile).getByRole("status").filter({ hasText: /Ready|You're in control/ })).toBeVisible({ timeout: 60_000 });
    await go(mobile, "en.wikipedia.org/wiki/Paris");
    await expect(panel(mobile).getByRole("tab", { name: /Paris/ })).toBeVisible({ timeout: 30_000 });
    await drawn(mobile);
    const box = (await panel(mobile).boundingBox())!;
    expect(box.width).toBeGreaterThan(380);
    await panel(mobile).locator("canvas").tap({ position: { x: 20, y: 20 } });
    await expect(panel(mobile).getByRole("status").filter({ hasText: "You're in control" })).toBeVisible();
    await expect(panel(mobile).getByRole("button", { name: "Drag" })).toBeVisible();
    await panel(mobile).getByRole("button", { name: "Keyboard" }).click();
    await expect(panel(mobile).getByLabel("Type into the browser")).toBeVisible();
    await shot(mobile, "04-phone-live-view");
  } finally { await phone.close(); }

  // Another account has its own, empty browser.
  const other = await browser.newContext();
  const bob = await other.newPage();
  const bobEmail = `bob-${randomUUID()}@example.test`;
  try {
    await signUp(bob, bobEmail);
    await bob.getByRole("button", { name: "Browser", exact: true }).click();
    await expect(panel(bob).getByRole("status").filter({ hasText: "Ready" })).toBeVisible({ timeout: 60_000 });
    await expect(panel(bob).getByLabel("Address")).toHaveValue("");
    await expect(panel(bob).getByRole("tab", { name: /Paris|Wikipedia|Example/ })).toHaveCount(0);
    const bobId = (await (await bob.request.get("/api/account")).json()).user.id as string;

    // Acting as another user: no Browser switch, and the browser API refuses.
    const db = new Database(path.join(data, "model-chat.db"));
    try { new AccessService(new Store(db)).setRoleLocally(ownerEmail, "superuser"); } finally { db.close(); }
    await page.reload();
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("button", { name: "Users & audit", exact: true }).click();
    await page.getByLabel("Search users by name or email").fill(bobEmail);
    await page.locator(".admin-user").filter({ hasText: bobEmail }).getByRole("button", { name: "Act as user", exact: true }).click();
    await expect(page.locator(".acting-banner")).toContainText(bobEmail);
    await expect(page.getByRole("button", { name: "Browser", exact: true })).toHaveCount(0);
    await expect(panel(page)).toHaveCount(0);
    expect((await page.request.get("/api/browser", { headers: { "x-model-chat-subject": bobId } })).status()).toBe(403);
    expect((await page.request.post("/api/browser/start", { headers: { "x-model-chat-subject": bobId } })).status()).toBe(403);
  } finally { await other.close(); }

  // Audit: starts and visited domains, never typed text or page content.
  const db = new Database(path.join(data, "model-chat.db"), { readonly: true });
  try {
    const rows = db.prepare("SELECT action, outcome, reason FROM app_audit WHERE action LIKE 'browser.%'").all() as { action: string; outcome: string; reason: string }[];
    expect(rows.some(row => row.action === "browser.start")).toBe(true);
    expect(rows.some(row => row.action === "browser.navigate" && row.reason === "example.com")).toBe(true);
    expect(rows.some(row => row.action === "browser.blocked" && row.reason === "127.0.0.1")).toBe(true);
    expect(rows.some(row => row.action === "browser.request" && row.outcome === "denied")).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/Wikipedia|large heading/);
  } finally { db.close(); }
  expect(errors).toEqual([]);
});
