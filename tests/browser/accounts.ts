import { expect, test, type Page } from "@playwright/test";

/**
 * Creates an account through the sign-up form. The server allows 5 sign-ups a minute (lib/auth.ts), and the whole browser suite
 * signs up more often than that, so a refused attempt waits out the minute and tries again. Call from beforeAll.
 */
export async function signUp(page: Page, email: string, password: string) {
  test.setTimeout(240_000);
  for (let attempt = 0; ; attempt++) {
    await page.goto("/");
    await page.getByRole("button", { name: "Create an account", exact: true }).click();
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Create account", exact: true }).click();
    const done = page.getByRole("heading", { name: "Start with a question or a file" });
    await expect(done.or(page.getByText("Too many requests"))).toBeVisible({ timeout: 30_000 });
    if (await done.isVisible()) return;
    if (attempt >= 2) throw new Error("Sign-up was still rate-limited after three attempts.");
    await page.waitForTimeout(61_000);
  }
}
