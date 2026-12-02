import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";

/** The Windows clipboard (text and HTML), so the test can put a canary on it and give the owner theirs back afterwards. */
const winClipboard = {
  run(script: string) {
    const result = spawnSync("powershell.exe", ["-NoProfile", "-STA", "-Command", `Add-Type -AssemblyName System.Windows.Forms; ${script}`], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    if (result.status !== 0) throw new Error(result.error?.message || result.stderr);
    return result.stdout.trim();
  },
  save() {
    return JSON.parse(this.run("$c=[System.Windows.Forms.Clipboard]; @{ text = $c::GetText('UnicodeText'); html = $c::GetText('Html') } | ConvertTo-Json -Compress")) as { text: string; html: string };
  },
  set(text: string) { this.run(`[System.Windows.Forms.Clipboard]::SetText([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text).toString("base64")}')))`); },
  get() { return this.run("[System.Windows.Forms.Clipboard]::GetText('UnicodeText')"); },
  restore(saved: { text: string; html: string }) {
    const decode = (value: string) => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value || "").toString("base64")}'))`;
    this.run(`$d = New-Object System.Windows.Forms.DataObject; $t = ${decode(saved.text)}; $h = ${decode(saved.html)}; if ($t) { $d.SetText($t, 'UnicodeText') }; if ($h) { $d.SetText($h, 'Html') }; [System.Windows.Forms.Clipboard]::SetDataObject($d, $true)`);
  },
};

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
  let savedClipboard: { text: string; html: string } | undefined;
  const a = await openBrowser("user-a", "a@example.test", store, (action, outcome, reason) => audit.push(`${action} ${outcome} ${reason}`), signal);
  try {
    // The processes Model Chat started use its own profile folder; the owner's Brave profile is never on their command line.
    const commandLines = () => process.platform === "win32"
      ? spawnSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='brave.exe'\" | ForEach-Object CommandLine"], { encoding: "utf8", windowsHide: true }).stdout
      : spawnSync("ps", ["-axww", "-o", "command="], { encoding: "utf8" }).stdout;
    const ours = commandLines().split(/\r?\n/).filter(line => line.includes(data));
    assert.ok(ours.length > 1, "Brave runs with Model Chat's profile");
    assert.ok(ours.every(line => !/BraveSoftware[\\/]Brave-Browser[\\/]User Data/i.test(line)), "never the owner's own profile");
    // Brave's sandbox stays on (Playwright would add --no-sandbox), and neither the unsafe SwiftShader fallback nor disabled phishing protection is used.
    for (const flag of ["--no-sandbox", "--enable-unsafe-swiftshader", "--disable-client-side-phishing-detection"]) {
      assert.ok(ours.every(line => !line.includes(flag)), `no ${flag}`);
    }
    if (process.platform === "win32") {
      // Brave's own report: every renderer is locked down at Untrusted integrity and the GPU process runs at Low.
      const report = await a.context.newPage();
      try {
        await report.goto("chrome://sandbox", { waitUntil: "load" });
        await report.waitForTimeout(1500);
        const rows = (await report.locator("body").innerText()).split("\n").filter(line => /\t(Renderer|GPU)\t/.test(line));
        const renderers = rows.filter(line => /\tRenderer\t/.test(line));
        assert.ok(renderers.length > 0, rows.join("\n"));
        assert.ok(renderers.every(line => /\tLockdown\t/.test(line) && /Untrusted/.test(line)), renderers.join("\n"));
        assert.ok(rows.some(line => /\tGPU\t/.test(line) && /Low/.test(line)), rows.join("\n"));
      } finally { await report.close(); }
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

    // The host's clipboard never reaches a page: not by paste keys from the live view or the model, nor by the clipboard API.
    // Brave keeps its own clipboard, which works within the browser and never changes the host's.
    const { createBrowserTools } = await import("../lib/browser/tools");
    const modelTools = createBrowserTools({ session: async () => a, signal });
    const press = modelTools.find(tool => tool.name === "browser_press")!, modelClick = modelTools.find(tool => tool.name === "browser_click")!;
    const call = (tool: typeof press, args: unknown) => (tool.handler as (args: unknown, invocation: unknown) => Promise<unknown>)(args, {});
    const preparePastePage = async (page: typeof a.page) => {
      await page.goto("https://example.com/", { waitUntil: "load" });
      await page.evaluate(() => {
        document.body.innerHTML = `<textarea id="paste" style="position:absolute;left:100px;top:100px;width:400px;height:80px"></textarea>
          <button id="read" style="position:absolute;left:100px;top:250px;width:200px;height:40px">read</button>`;
        const log: string[] = (window as unknown as { pasteLog: string[] }).pasteLog = [];
        document.addEventListener("paste", event => log.push(`paste:${event.clipboardData?.getData("text") ?? ""}`));
        document.getElementById("read")!.onclick = () => navigator.clipboard.readText().then(text => log.push(`read:${text}`), error => log.push(`read-error:${error.name}`));
      });
    };
    const seen = async (page: typeof a.page) => { await page.waitForTimeout(500); return `${await page.inputValue("#paste")}|${(await page.evaluate(() => (window as unknown as { pasteLog: string[] }).pasteLog)).join(",")}`; };
    if (process.platform === "win32") {
      const secret = `MC-CANARY-${randomUUID()}`;
      savedClipboard = winClipboard.save();
      winClipboard.set(secret);
      assert.equal(winClipboard.get(), secret);
      await preparePastePage(a.page);
      for (const key of ["Control+KeyV", "Control+v", "Control+Shift+KeyV", "Shift+Insert", "Meta+KeyV"]) {
        await a.page.fill("#paste", "");
        await a.input({ kind: "click", x: 300 / 1280, y: 140 / 800 });
        await a.input({ kind: "key", key });
      }
      await a.input({ kind: "click", x: 200 / 1280, y: 270 / 800 });
      a.setControl("model");
      for (const key of ["Control+V", "ctrl+v", "Control+Shift+V", "Shift+Insert", "Meta+V"]) {
        await a.page.focus("#paste");
        await call(press, { key });
      }
      await call(modelClick, { x: 200, y: 270 });
      const observed = await seen(a.page);
      assert.ok(!observed.includes(secret), `the host clipboard reached the page: ${observed}`);
      assert.match(observed, /read-error:NotAllowedError/);
      assert.match(observed, /paste:/, "paste keys did reach the page (with nothing on its clipboard)");
      // Copy and paste inside the browser work, and leave the host's clipboard alone.
      await a.page.evaluate(() => { const field = document.getElementById("paste") as HTMLTextAreaElement; field.value = "COPIED-INSIDE"; field.focus(); field.select(); });
      await call(press, { key: "Control+C" });
      await a.page.evaluate(() => { const field = document.getElementById("paste") as HTMLTextAreaElement; field.value = ""; field.focus(); });
      await call(press, { key: "Control+V" });
      assert.equal(await a.page.inputValue("#paste"), "COPIED-INSIDE");
      assert.equal(winClipboard.get(), secret, "the page never changes the host clipboard");
      // Give the owner their clipboard back straight away (finally covers a failure above).
      winClipboard.restore(savedClipboard);
      savedClipboard = undefined;
    }

    // Under the sandbox: the live view gets frames, a page's download is saved to the account's own area (programs refused),
    // a popup opens as a tab at the live view's size, and passkey requests go to the empty virtual authenticator.
    a.setControl("model");
    await a.page.goto("https://example.com/", { waitUntil: "load" });
    const frame = await new Promise<{ type: string; data?: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no live-view frame")), 15_000);
      const stop = a.subscribe(event => { if (event.type === "frame") { clearTimeout(timer); stop(); resolve(event); } });
    });
    assert.ok((frame.data?.length ?? 0) > 1000, "a JPEG frame arrived");
    // A string, so the test runner adds no helper functions to the page's script.
    await a.page.evaluate(`
      document.body.innerHTML = '<button id="save" style="position:absolute;left:50px;top:50px;width:150px;height:40px">save</button>'
        + '<button id="exe" style="position:absolute;left:50px;top:120px;width:150px;height:40px">exe</button>'
        + '<button id="pop" style="position:absolute;left:50px;top:190px;width:150px;height:40px">pop</button>';
      function save(name, text) { var link = document.createElement("a"); link.href = URL.createObjectURL(new Blob([text], { type: "text/plain" })); link.download = name; link.click(); }
      document.getElementById("save").onclick = function () { save("notes.txt", "downloaded under the sandbox"); };
      document.getElementById("exe").onclick = function () { save("setup.exe", "MZ not really a program"); };
      document.getElementById("pop").onclick = function () { window.open("https://example.com/?popup=1", "_blank", "width=600,height=600"); };
    `);
    const saved = (name: string) => (readdirSync(store.media.root, { recursive: true }) as string[]).filter(file => path.basename(file) === name).map(file => path.join(store.media.root, file));
    await a.input({ kind: "click", x: 125 / 1280, y: 70 / 800 });
    for (let wait = 0; wait < 60 && !/Downloaded notes\.txt/.test(a.notice ?? ""); wait++) await new Promise(resolve => setTimeout(resolve, 250));
    assert.match(a.notice ?? "", /Downloaded notes\.txt to your Browser downloads folder/);
    const [notes] = saved("notes.txt");
    assert.match(notes, /[\\/]Browser downloads[\\/]notes\.txt$/);
    assert.equal(readFileSync(notes, "utf8"), "downloaded under the sandbox");
    await a.input({ kind: "click", x: 125 / 1280, y: 140 / 800 });
    for (let wait = 0; wait < 60 && !/setup\.exe/.test(a.notice ?? ""); wait++) await new Promise(resolve => setTimeout(resolve, 250));
    assert.match(a.notice ?? "", /setup\.exe wasn't saved: programs and scripts/);
    assert.deepEqual(saved("setup.exe"), [], "programs aren't downloaded");
    const sizedPopup = a.context.waitForEvent("page", { timeout: 10_000 });
    await a.input({ kind: "click", x: 125 / 1280, y: 210 / 800 });
    const popupTab = await sizedPopup;
    await popupTab.waitForLoadState("load");
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.deepEqual(popupTab.viewportSize(), { width: 1280, height: 800 });
    assert.equal(a.page, popupTab, "the popup becomes the live view's tab");
    assert.match(await popupTab.evaluate(() => `${innerWidth}x${innerHeight}`), /^1280x800$/);
    await popupTab.close();
    const passkey = await Promise.race([new Promise<string>(resolve => setTimeout(() => resolve("still waiting after 20 s"), 20_000)), a.page.evaluate(async () => {
      const started = Date.now();
      try {
        await navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32), timeout: 3000, userVerification: "preferred" } });
        return "resolved";
      } catch (error) { return `${(error as Error).name} after ${Math.round((Date.now() - started) / 1000)}s`; }
    })]);
    assert.match(passkey, /^NotAllowedError after [0-9]s$/, passkey);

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
    // Without the unsafe SwiftShader fallback, Windows draws WebGL with its own software renderer (WARP) on this GPU-less PC.
    if (process.platform === "win32") assert.doesNotMatch(webgl!.renderer, /SwiftShader/);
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
      if (process.platform === "win32") {
        // What account A copied stays in account A's browser.
        await preparePastePage(b.page);
        await b.page.focus("#paste");
        await b.input({ kind: "key", key: "Control+KeyV" });
        assert.doesNotMatch(await seen(b.page), /COPIED-INSIDE|MC-CANARY/);
      }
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
    if (savedClipboard) winClipboard.restore(savedClipboard);
    if (process.platform === "win32") {
      // Only the processes started for this test (by their profile folder) may still be running; none should be.
      const left = spawnSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='brave.exe'\" | ForEach-Object CommandLine"], { encoding: "utf8", windowsHide: true }).stdout;
      assert.ok(!left.includes(data), "Model Chat's Brave processes have exited");
    }
    for (let attempt = 0; attempt < 10 && existsSync(data); attempt++) { try { rmSync(data, { recursive: true, force: true }); } catch { await new Promise(resolve => setTimeout(resolve, 500)); } }
  }
});
