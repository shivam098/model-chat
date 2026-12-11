import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

/**
 * Accounts for the browser tests. The server allows 5 sign-ups a minute (lib/auth.ts) and the whole suite signs up more often than
 * that, so a refused attempt waits out the minute and tries again (twice at most), extending the test's time limit to match.
 */
const WAIT_MS = 61_000;
function waitOutTheMinute() {
  test.setTimeout(test.info().timeout + WAIT_MS + 30_000);
  return new Promise(resolve => setTimeout(resolve, WAIT_MS));
}

/** Creates an account through the sign-up form and waits for the signed-in app. */
export async function signUp(page: Page, email: string, password: string) {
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
    await waitOutTheMinute();
  }
}

/** Creates an account with the sign-up API (the request context's cookies sign it in); returns the final response. */
export async function signUpRequest(request: APIRequestContext, data: { email: string; password: string; name?: string }, origin = "http://127.0.0.1:3211") {
  for (let attempt = 0; ; attempt++) {
    const response = await request.post("/api/auth/sign-up/email", { headers: { origin }, data });
    if (response.status() !== 429 || attempt >= 2) return response;
    await waitOutTheMinute();
  }
}
