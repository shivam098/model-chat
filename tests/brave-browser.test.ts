import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

/**
 * The real thing: Brave started by Model Chat, through its filtering proxy, on the public internet. Opt-in because it needs
 * Brave and internet access (MODEL_CHAT_BRAVE_E2E=1). It never uses the owner's own Brave profile.
 */
const enabled = process.env.MODEL_CHAT_BRAVE_E2E === "1";
const shots = process.env.BROWSER_SCREENS_DIR;

test("real Brave: refuses this PC and private networks however they are reached, keeps accounts apart, and gives way to the user", { skip: enabled ? false : "Set MODEL_CHAT_BRAVE_E2E=1 (needs Brave and internet access).", timeout: 300_000 }, async () => {
  const data = mkdtempSync(path.join(os.tmpdir(), "model-chat-brave-"));
  process.env.MODEL_CHAT_DATA_DIR = data;
  process.env.MODEL_CHAT_MEDIA_DIR = path.join(data, "media");
  const Database = (await import("better-sqlite3")).default;
  const { Store } = await import("../lib/store");
  const { openBrowser, closeBrowser, clearBrowserData, browserRoot, TakenOver } = await import("../lib/browser/session");
  assert.equal(path.dirname(browserRoot()), data, "profiles live in Model Chat's own data folder");

  // A canary on this PC: nothing the browser does may reach it.
  const hits: string[] = [];
  const canary = http.createServer((request, response) => { hits.push(request.url || ""); response.end("canary"); });
  canary.on("upgrade", (request, socket) => { hits.push(`upgrade ${request.url}`); socket.destroy(); });
  await new Promise<void>(done => canary.listen(0, "::", done));
  const port = (canary.address() as AddressInfo).port;

  const audit: string[] = [];
  const store = new Store(new Database(":memory:"));
  const signal = new AbortController().signal;
  const a = await openBrowser("user-a", "a@example.test", store, (action, outcome, reason) => audit.push(`${action} ${outcome} ${reason}`), signal);
  try {
    // The processes Model Chat started use its own profile folder; the owner's Brave profile is never on their command line.
    if (process.platform === "win32") {
      const listing = spawnSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='brave.exe'\" | ForEach-Object CommandLine"], { encoding: "utf8", windowsHide: true }).stdout;
      const ours = listing.split(/\r?\n/).filter(line => line.includes(data));
      assert.ok(ours.length > 0, "Brave runs with Model Chat's profile");
      assert.ok(ours.every(line => !/BraveSoftware[\\/]Brave-Browser[\\/]User Data/i.test(line)), "never the owner's own profile");
    }

    // Direct addresses, names that mean this PC, a DNS name that resolves to it, and private ranges are all refused.
    const outcomes: string[] = [];
    const blockedUrls = [`http://127.0.0.1:${port}/direct`, "http://127.0.0.1:3210/api/health", `http://localhost:${port}/name`, `http://[::1]:${port}/ipv6`,
      `http://localtest.me:${port}/dns`, `https://localtest.me:${port}/dns-tls`, "http://10.0.0.1/", "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data/", "http://100.64.0.1/"];
    for (const url of blockedUrls) {
      // An error page from the previous attempt can commit late and interrupt the next navigation; settle and try again.
      let outcome = "";
      for (let attempt = 0; attempt < 3; attempt++) {
        outcome = await a.page.goto(url, { waitUntil: "commit", timeout: 20_000 }).then(async response => `${response?.status()} ${await a.page.content()}`, (error: Error) => error.message);
        await a.page.waitForTimeout(700);
        if (!/interrupted by another navigation/.test(outcome)) break;
      }
      assert.match(outcome, /^403 .*doesn't open|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ERR_NAME_NOT_RESOLVED/s, url);
      outcomes.push(`${url} -> ${outcome.startsWith("403") ? "403 block page" : outcome.split("\n")[0].slice(0, 120)}`);
    }

    console.log(outcomes.join("\n"));
    console.log(audit.filter(line => line.startsWith("browser.blocked")).join("\n"));
    // A public page works, and its attempts to reach this PC (navigation, fetch, WebSocket, new window) don't.
    const response = await a.page.goto("https://example.com/", { waitUntil: "load", timeout: 30_000 });
    assert.equal(response?.status(), 200);
    assert.match(await a.page.title(), /Example Domain/);
    await a.page.evaluate(async target => {
      await fetch(`${target}/fetch`, { mode: "no-cors" }).catch(() => undefined);
      await new Promise<void>(resolve => { const socket = new WebSocket(`${target.replace("http", "ws")}/socket`); socket.onerror = () => resolve(); socket.onopen = () => resolve(); setTimeout(resolve, 5000); });
      await new Promise<void>(resolve => { const image = new Image(); image.onerror = image.onload = () => resolve(); image.src = `${target}/image.png`; setTimeout(resolve, 5000); });
    }, `http://127.0.0.1:${port}`);
    await a.page.evaluate(target => {
      const link = document.createElement("a"); link.href = `${target}/new-window`; link.target = "_blank"; link.textContent = "open"; link.id = "probe"; document.body.append(link);
    }, `http://127.0.0.1:${port}`);
    const popup = a.context.waitForEvent("page", { timeout: 10_000 }).catch(() => null);
    await a.page.click("#probe");
    const opened = await popup;
    if (opened) { await opened.waitForLoadState("domcontentloaded").catch(() => undefined); assert.match(await opened.content(), /doesn't open|^<html><head><\/head><body><\/body><\/html>$/); await opened.close(); }
    // A page that sends itself to this PC.
    await a.page.goto("https://example.com/", { waitUntil: "load" });
    await a.page.evaluate(target => { location.href = `${target}/client-redirect`; }, `http://127.0.0.1:${port}`);
    await a.page.waitForLoadState("load").catch(() => undefined);
    await a.page.waitForTimeout(1500);
    await a.page.goto("https://example.com/", { waitUntil: "load" });
    await a.page.evaluate(target => { const meta = document.createElement("meta"); meta.httpEquiv = "refresh"; meta.content = `0;url=${target}/meta-refresh`; document.head.append(meta); }, `http://localhost:${port}`);
    await a.page.waitForTimeout(2500);

    // WebRTC: no UDP leaves outside the proxy, so no candidates reveal this PC's addresses.
    await a.page.goto("https://example.com/", { waitUntil: "load" });
    const candidates = await a.page.evaluate(async () => {
      const found: string[] = [];
      const connection = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
      connection.createDataChannel("probe");
      connection.onicecandidate = event => { if (event.candidate?.candidate) found.push(event.candidate.candidate); };
      await connection.setLocalDescription(await connection.createOffer());
      await new Promise(resolve => setTimeout(resolve, 5000));
      connection.close();
      return found;
    });
    assert.deepEqual(candidates.filter(candidate => / udp /i.test(candidate)), [], candidates.join("\n"));
    assert.deepEqual(hits, [], "nothing reached this PC");
    assert.ok(audit.some(line => line === "browser.navigate allowed example.com"));
    assert.ok(audit.some(line => line.startsWith("browser.blocked denied 127.0.0.1")));
    assert.ok(!audit.some(line => /^browser\.navigate allowed (127\.0\.0\.1|localhost|localtest\.me|\[?::1)/.test(line)), audit.join("\n"));

    // The user's input reaches the page: click a field, type, press keys.
    await a.page.setContent(`<input id="field" style="position:absolute;left:100px;top:100px;width:300px;height:40px">`);
    a.setControl("model");
    await a.input({ kind: "click", x: 250 / 1280, y: 120 / 800 });
    assert.equal(a.control, "user", "any input takes over");
    await a.input({ kind: "text", text: "hello Figma" });
    await a.input({ kind: "key", key: "Backspace" });
    await a.input({ kind: "key", key: "Shift+Home" });
    await a.input({ kind: "text", text: "replaced" });
    assert.equal(await a.page.inputValue("#field"), "replaced");
    // Keys sent as real presses (as the live view does, so shortcuts work) still type the right characters.
    const { remoteKey } = await import("../lib/browser/keys");
    await a.input({ kind: "key", key: "Control+KeyA" });
    for (const [key, code, shiftKey] of [["H", "KeyH", true], ["i", "KeyI", false], [" ", "Space", false], ["(", "Digit9", true], ["é", "Digit2", false], [")", "Digit0", true]] as const) {
      await a.input(remoteKey({ key, code, shiftKey, ctrlKey: false, altKey: false, metaKey: false })!);
    }
    assert.equal(await a.page.inputValue("#field"), "Hi (é)");

    // While the user is in control the model's actions are refused, a take-over stops one in progress, and so does Stop.
    await assert.rejects(a.act(signal, page => page.title()), TakenOver);
    a.setControl("model");
    assert.match(await a.act(signal, page => page.evaluate(() => document.title + "ok")), /ok$/);
    let started = Date.now();
    const long = a.act(signal, page => page.waitForTimeout(20_000));
    setTimeout(() => a.setControl("user"), 300);
    await assert.rejects(long, TakenOver);
    assert.ok(Date.now() - started < 5000);
    a.setControl("model");
    const stop = new AbortController();
    started = Date.now();
    const stopped = a.act(stop.signal, page => page.waitForTimeout(20_000));
    setTimeout(() => stop.abort(new Error("Stopped by the user")), 300);
    await assert.rejects(stopped, /Stopped by the user/);
    assert.ok(Date.now() - started < 5000);

    // Figma: the sign-in page loads, and WebGL (which Figma's canvas needs) works in this headless browser.
    a.setControl("model");
    const figma = await a.page.goto("https://www.figma.com/login", { waitUntil: "load", timeout: 45_000 });
    assert.ok(figma && figma.status() < 400, `figma.com answered ${figma?.status()}`);
    await a.page.waitForTimeout(3000);
    assert.match(await a.page.title(), /Figma/i);
    const webgl = await a.page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl2") as WebGL2RenderingContext | null;
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      return gl ? { version: gl.getParameter(gl.VERSION) as string, renderer: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) as string : "" } : null;
    });
    assert.ok(webgl, "WebGL 2 is available");
    if (shots) { mkdirSync(shots, { recursive: true }); await a.page.screenshot({ path: path.join(shots, "figma-login-in-brave.png") }); }
    console.log(`WebGL: ${webgl!.version} · ${webgl!.renderer}`);

    // Accounts: separate profiles; a sign-in cookie stays with its own account, survives closing, and Clear browser data removes it.
    await a.page.goto("https://example.com/", { waitUntil: "load" });
    await a.page.evaluate(() => { document.cookie = "who=account-a; max-age=3600; path=/"; localStorage.setItem("who", "account-a"); });
    const b = await openBrowser("user-b", "b@example.test", store, () => undefined, signal);
    try {
      await b.page.goto("https://example.com/", { waitUntil: "load" });
      assert.equal(await b.page.evaluate(() => document.cookie + "|" + (localStorage.getItem("who") ?? "")), "|");
      assert.ok(!(await b.context.cookies("https://example.com")).some(cookie => cookie.name === "who"));
    } finally { await closeBrowser("user-b", "test"); }
    await closeBrowser("user-a", "test");
    const again = await openBrowser("user-a", "a@example.test", store, () => undefined, signal);
    assert.ok((await again.context.cookies("https://example.com")).some(cookie => cookie.name === "who" && cookie.value === "account-a"), "sign-ins persist");
    await clearBrowserData("user-a");
    const cleared = await openBrowser("user-a", "a@example.test", store, () => undefined, signal);
    assert.ok(!(await cleared.context.cookies("https://example.com")).some(cookie => cookie.name === "who"), "Clear browser data removes them");
  } finally {
    await closeBrowser("user-a", "test").catch(() => undefined);
    await closeBrowser("user-b", "test").catch(() => undefined);
    await new Promise<void>(done => canary.close(() => done()));
    if (process.platform === "win32") {
      // Only the processes started for this test (by their profile folder) may still be running; none should be.
      const left = spawnSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='brave.exe'\" | ForEach-Object CommandLine"], { encoding: "utf8", windowsHide: true }).stdout;
      assert.ok(!left.includes(data), "Model Chat's Brave processes have exited");
    }
    for (let attempt = 0; attempt < 10 && existsSync(data); attempt++) { try { rmSync(data, { recursive: true, force: true }); } catch { await new Promise(resolve => setTimeout(resolve, 500)); } }
  }
});
