// Thinking levels chosen by touch in real Mobile Safari (iPhone Simulator), driven through Apple's safaridriver.
// CI (macOS) starts Model Chat on 127.0.0.1:3211, boots a Simulator (SIM_UDID) and runs `safaridriver -p 4444`. A small proxy on
// 3300 supplies three model level sets (the runner has no Copilot sign-in) and forwards everything else to the app.
// EXPECT=pass fails the run unless every tapped level applies with no tap reaching the page behind; EXPECT=report only reports.
import http from "node:http";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const APP = 3211, PROXY = 3300, DRIVER = process.env.SAFARIDRIVER_URL || "http://127.0.0.1:4444";
const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";
const expectPass = (process.env.EXPECT || "pass") === "pass";
const models = [
  { id: "gpt-6-luna", name: "GPT-6 Luna", vision: true, multiplier: 1, levels: ["none", "low", "medium", "high", "xhigh", "max"] },
  { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", vision: true, multiplier: 1, levels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "claude-opus-4.6", name: "Claude Opus 4.6", vision: true, multiplier: 1, levels: ["low", "medium", "high", "max"] },
];

const proxy = http.createServer((request, response) => {
  if (request.url.startsWith("/api/models")) return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ models, authenticated: true }));
  const headers = { ...request.headers, host: `127.0.0.1:${APP}` };
  if (headers.origin) headers.origin = `http://127.0.0.1:${APP}`;
  if (headers.referer) headers.referer = headers.referer.replace(`:${PROXY}`, `:${APP}`);
  const upstream = http.request({ host: "127.0.0.1", port: APP, method: request.method, path: request.url, headers }, reply => { response.writeHead(reply.statusCode, reply.headers); reply.pipe(response); });
  upstream.on("error", () => response.writeHead(502).end());
  request.pipe(upstream);
});
await new Promise(resolve => proxy.listen(PROXY, "127.0.0.1", resolve));
const site = `http://127.0.0.1:${PROXY}`;

async function wd(method, path, body) {
  const response = await fetch(DRIVER + path, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${JSON.stringify(data.value ?? data).slice(0, 400)}`);
  return data.value;
}
const results = { device: null, tapMode: "touch", taps: [], failures: [] };
let session = null;
try {
  // An account, signed up through the proxy; its session cookie is handed to Safari.
  const signup = await fetch(`${site}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: site },
    body: JSON.stringify({ email: `safari-${randomUUID().slice(0, 8)}@example.test`, password: "Synthetic safari test pass! 5521" }) });
  if (!signup.ok) throw new Error(`sign-up ${signup.status}`);
  const cookies = signup.headers.getSetCookie().map(line => { const [pair] = line.split(";"); const at = pair.indexOf("="); return { name: pair.slice(0, at).trim(), value: pair.slice(at + 1) }; });

  const created = await wd("POST", "/session", { capabilities: { alwaysMatch: { browserName: "Safari", platformName: "iOS", "safari:useSimulator": true,
    ...(process.env.SIM_UDID ? { "safari:deviceUDID": process.env.SIM_UDID } : { "safari:deviceType": "iPhone" }) } } });
  session = created.sessionId;
  results.device = created.capabilities;
  const run = (script, ...args) => wd("POST", `/session/${session}/execute/sync`, { script, args });
  const find = async selector => (await wd("POST", `/session/${session}/element`, { using: "css selector", value: selector }))[ELEMENT];
  const exists = async selector => (await wd("POST", `/session/${session}/elements`, { using: "css selector", value: selector })).length > 0;
  async function tap(selector) {
    const id = await find(selector);
    if (results.tapMode === "touch") {
      try {
        await wd("POST", `/session/${session}/actions`, { actions: [{ type: "pointer", id: "finger", parameters: { pointerType: "touch" }, actions: [
          { type: "pointerMove", duration: 0, origin: { [ELEMENT]: id }, x: 0, y: 0 }, { type: "pointerDown", button: 0 }, { type: "pause", duration: 70 }, { type: "pointerUp", button: 0 }] }] });
        await wd("DELETE", `/session/${session}/actions`).catch(() => undefined);
        return;
      } catch (error) { results.tapMode = `click (touch actions failed: ${String(error.message).slice(0, 160)})`; }
    }
    await wd("POST", `/session/${session}/element/${id}/click`, {});
  }
  // Opens the menu with a touch tap on the model button; if that doesn't open it, records why and falls back to a WebDriver click.
  async function openMenu() {
    if (await exists(".model-menu")) return;
    await run("window.__order && (window.__order.length = 0);");
    await tap(".model-pill");
    for (let wait = 0; wait < 10 && !(await exists(".model-menu")); wait++) await delay(300);
    if (await exists(".model-menu")) return;
    results.pillDiagnostics ??= await run(`const b = document.querySelector('.model-pill').getBoundingClientRect(); const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return { pill: [b.left, b.top, b.width, b.height].map(Math.round), atCentre: top ? top.tagName + '.' + String(top.className).split(' ')[0] : null, scroll: [scrollX, scrollY], visual: window.visualViewport ? [visualViewport.offsetTop, visualViewport.height, visualViewport.scale] : null, order: (window.__order || []).join(' | ') };`);
    await wd("POST", `/session/${session}/element/${await find(".model-pill")}/click`, {});
    results.pillFallbackClicks = (results.pillFallbackClicks || 0) + 1;
    await until(() => exists(".model-menu"), "the model menu after a click");
  }
  async function until(check, what, ms = 30_000) {
    for (const end = Date.now() + ms; Date.now() < end; await delay(300)) if (await check()) return;
    throw new Error(`Timed out waiting for ${what}`);
  }

  await wd("POST", `/session/${session}/url`, { url: `${site}/api/health` });
  for (const cookie of cookies) await wd("POST", `/session/${session}/cookie`, { cookie: { ...cookie, path: "/", httpOnly: true } });
  await wd("POST", `/session/${session}/url`, { url: `${site}/` });
  await until(() => run("const b = document.querySelector('.model-pill'); return Boolean(b && !b.disabled);"), "the model button");
  results.viewport = await run("return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, ua: navigator.userAgent };");
  // Records, for each tap, the order of touch, click and the menu closing, and any click that lands outside the menu.
  await run(`
    const log = window.__order = [];
    const now = () => performance.now().toFixed(1);
    for (const type of ["touchstart", "touchend", "pointerup", "click"]) document.addEventListener(type, event => {
      const target = event.target;
      const where = target.closest && target.closest(".thinking-levels label") ? "level" : target.closest && target.closest(".model-menu") ? "menu" : target.closest && target.closest(".model-pill") ? "pill" : (target.tagName || "?") + "." + String(target.className || "").split(" ")[0];
      log.push(now() + " " + type + " " + where);
    }, true);
    new MutationObserver(records => { for (const record of records) for (const node of record.removedNodes) if (node.classList && node.classList.contains("model-menu")) log.push(now() + " menu-closed"); })
      .observe(document.body, { childList: true, subtree: true });`);
  const menuOpen = () => exists(".model-menu");
  // On a phone the open menu is a sheet over the model button, so it is closed with Escape (which the menu handles).
  const closeMenu = () => run("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));");
  for (const model of models) {
    await openMenu();
    await tap(`label.model-option:has(input[value="${model.id}"])`);
    await until(async () => (await run("return document.querySelector('.model-pill').dataset.model;")) === model.id, `model ${model.id}`);
    for (const level of model.levels) {
      await openMenu();
      await run("window.__order.length = 0;");
      await tap(`.thinking-levels label:has(input[value="${level}"]) span`);
      await delay(700);
      const state = await run("return { got: document.querySelector('.model-pill').dataset.thinking, open: Boolean(document.querySelector('.model-menu')), order: window.__order.join(' | ') };");
      const stray = state.order.split(" | ").filter(entry => / click /.test(entry) && !/ click (level|menu|pill)$/.test(entry));
      const ok = state.got === level && stray.length === 0;
      results.taps.push({ model: model.id, level, ...state, stray, ok });
      if (!ok) results.failures.push(`${model.id} ${level}: got ${state.got}${stray.length ? `, tap reached ${stray.join(", ")}` : ""}`);
      if (await menuOpen()) await closeMenu();
    }
  }
  // A screenshot of the menu with Max selected on the 6-level model.
  await openMenu();
  await tap('label.model-option:has(input[value="gpt-6-luna"])');
  await tap('.thinking-levels label:has(input[value="max"]) span');
  await delay(600);
  await openMenu();
  writeFileSync("mobile-safari-menu.png", Buffer.from(await wd("GET", `/session/${session}/screenshot`), "base64"));
} catch (error) {
  results.error = String(error.stack || error);
} finally {
  if (session) await wd("DELETE", `/session/${session}`).catch(() => undefined);
  proxy.close();
  writeFileSync("mobile-safari-results.json", JSON.stringify(results, null, 2));
  const applied = results.taps.filter(item => item.ok).length;
  console.log(`Mobile Safari (${results.viewport ? `${results.viewport.width}x${results.viewport.height}` : "?"}), taps via ${results.tapMode}: ${applied}/${results.taps.length} levels applied with no tap reaching the page.`);
  for (const item of results.taps) console.log(`${item.ok ? "ok  " : "FAIL"} ${item.model} ${item.level} -> ${item.got} :: ${item.order}`);
  if (results.pillDiagnostics) console.log(`Model button tap needed a click fallback ${results.pillFallbackClicks} time(s): ${JSON.stringify(results.pillDiagnostics)}`);
  if (results.error) console.log(`Error: ${results.error}`);
  if (expectPass && (results.error || results.failures.length || !results.taps.length)) process.exitCode = 1;
}
