import { createServer } from "node:http";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import next from "next";
import env from "@next/env";
import { networkPolicy } from "../lib/network-policy.mjs";
import { readTunnelState } from "../lib/process-tools.mjs";
import { stableLinkOrigin } from "../lib/stable-link.mjs";
import { previewFor, proxyPreview, proxyPreviewUpgrade } from "../lib/preview-proxy.mjs";
import { takeCopilotToken } from "../lib/secret-env.mjs";

env.loadEnvConfig(process.cwd());
// The optional Copilot token moves into memory now, before anything can start a child process that would inherit it.
takeCopilotToken();
const portIndex = process.argv.indexOf("--port");
const port = Number(portIndex < 0 ? process.env.PORT || 3210 : process.argv[portIndex + 1]);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Port must be between 1024 and 65535.");
process.env.PORT = String(port);
process.env.MODEL_CHAT_SERVER_INSTANCE = String(process.pid);
const data = path.resolve(process.env.MODEL_CHAT_DATA_DIR || ".local");
if (process.argv.includes("--tunnel")) {
  // Adopt the separately running Quick Tunnel so the public origin survives app restarts.
  const tunnel = readTunnelState(path.join(data, "tunnel.json"), port);
  if (!tunnel) throw new Error("No running app-owned Cloudflare tunnel was found for this port. Run npm run tunnel.");
  process.env.MODEL_CHAT_TUNNEL_ORIGIN = tunnel.url;
}
const policy = networkPolicy(port, process.env.MODEL_CHAT_TUNNEL_ORIGIN);
process.env.MODEL_CHAT_ORIGIN = policy.origin;
const stableOrigin = stableLinkOrigin();
for (const name of ["public", ".next", ".next-candidate"]) {
  const webDirectory = path.resolve(name);
  if (data === webDirectory || data.startsWith(webDirectory + path.sep)) throw new Error("MODEL_CHAT_DATA_DIR must be outside public/ and build directories.");
}
mkdirSync(data, { recursive: true, mode: 0o700 });
const lock = path.join(data, "server.lock");
try {
  closeSync(openSync(lock, "wx", 0o600));
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  const previous = Number(readFileSync(lock, "utf8"));
  if (!Number.isInteger(previous) || previous <= 0) throw new Error("Invalid .local/server.lock; verify no app is running before removing this file.");
  let running = true;
  try { process.kill(previous, 0); } catch (failure) { if (failure.code === "ESRCH") running = false; else throw failure; }
  if (running) throw new Error("Model Chat is already running with this data directory. Stop it before restarting.");
  unlinkSync(lock);
  closeSync(openSync(lock, "wx", 0o600));
}
writeFileSync(lock, String(process.pid));
process.once("exit", () => {
  try { if (readFileSync(lock, "utf8") === String(process.pid)) unlinkSync(lock); }
  catch (error) { if (error.code !== "ENOENT") console.error("Could not release app lock:", error.message); }
});
const app = next({ dev: process.argv.includes("--dev"), hostname: "127.0.0.1", port });
await app.prepare();
takeCopilotToken();
const handler = app.getRequestHandler();
const publicHost = new URL(policy.origin).host;
const localHost = new URL(policy.localOrigin).host;
// Headers Cloudflare and cloudflared add to every proxied request; a genuine local browser sends none of them.
const FORWARDING_HEADERS = ["cf-connecting-ip", "cf-ray", "cf-visitor", "cdn-loop", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded"];
// Only this launcher decides whether a request is local or came through the tunnel; the app trusts nothing else.
function serve(req, res, expectedOrigin, via) {
  const pageNavigation = req.method === "GET" && req.url.split("?")[0] === "/" && req.headers["sec-fetch-mode"] === "navigate";
  if ((req.headers.origin && req.headers.origin !== expectedOrigin) || (req.headers["sec-fetch-site"] === "cross-site" && !pageNavigation)) {
    res.writeHead(403, { "Content-Type": "text/plain" }).end("Open Model Chat at " + expectedOrigin);
    return;
  }
  req.headers["x-model-chat-via"] = via;
  req.headers["x-model-chat-ip"] = "127.0.0.1";
  if (via === "tunnel") res.setHeader("Strict-Transport-Security", "max-age=86400");
  handler(req, res);
}
const server = createServer((req, res) => {
  const local = ["127.0.0.1", "::ffff:127.0.0.1", "::1"].includes(req.socket.remoteAddress);
  delete req.headers["x-model-chat-via"];
  const preview = local && !FORWARDING_HEADERS.some(name => req.headers[name] !== undefined) ? previewFor(req.headers.host, port) : null;
  if (preview) { proxyPreview(req, res, preview); return; }
  if (local && policy.tunnelMode && req.headers.host === localHost) {
    if (req.method === "GET" && req.url === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end('{"ok":true}');
    } else if (FORWARDING_HEADERS.some(name => req.headers[name] !== undefined)) {
      res.writeHead(403, { "Content-Type": "text/plain" }).end("Use the temporary HTTPS link for remote access.");
    } else {
      // The owner's own browser on this computer: the same app, plus owner-only features such as coding mode.
      serve(req, res, policy.localOrigin, "local");
    }
    return;
  }
  if (local && policy.tunnelMode && req.headers.host === publicHost && req.headers["x-forwarded-proto"] !== "https") {
    if (["GET", "HEAD"].includes(req.method) && req.url.startsWith("/")) {
      res.writeHead(308, { Location: policy.origin + req.url, "Cache-Control": "no-store" }).end();
    } else {
      res.writeHead(403, { "Content-Type": "text/plain" }).end("HTTPS is required for remote access.");
    }
    return;
  }
  if (local && policy.tunnelMode && req.method === "GET" && req.url.split("?")[0] === "/api/link-status" && req.headers.host === publicHost) {
    // Constant liveness answer for the shareable-link page: no cookies are read and nothing changes.
    // Only that page's origin may read it cross-origin; every other route keeps the checks below.
    const headers = { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Vary: "Origin" };
    if (stableOrigin && req.headers.origin === stableOrigin) headers["Access-Control-Allow-Origin"] = stableOrigin;
    res.writeHead(200, headers).end('{"ok":true}');
    return;
  }
  if (!local || req.headers.host !== publicHost) {
    res.writeHead(403, { "Content-Type": "text/plain" }).end("Open Model Chat at " + process.env.MODEL_CHAT_ORIGIN);
    return;
  }
  serve(req, res, policy.origin, policy.tunnelMode ? "tunnel" : "local");
});
server.requestTimeout = 0;
// WebSockets are only proxied for coding-mode previews (for example a dev server's hot reload); nothing else upgrades.
server.on("upgrade", (req, socket, head) => {
  const local = ["127.0.0.1", "::ffff:127.0.0.1", "::1"].includes(req.socket.remoteAddress);
  const preview = local && !FORWARDING_HEADERS.some(name => req.headers[name] !== undefined) ? previewFor(req.headers.host, port) : null;
  if (preview) proxyPreviewUpgrade(req, socket, head, preview);
  else socket.destroy();
});
server.setTimeout(120_000, socket => socket.destroy());
server.headersTimeout = 15_000;
server.on("error", error => { console.error(error.message); process.exit(1); });
const statePath = path.join(data, "app-state.json");
const stopPath = path.join(data, "app-stop.json");
let startedAt = "";
server.listen(port, "127.0.0.1", () => {
  startedAt = new Date().toISOString();
  writeFileSync(statePath, JSON.stringify({ pid: process.pid, port, origin: policy.origin, tunnel: policy.tunnelMode, startedAt }, null, 2), { mode: 0o600 });
  console.log(`Model Chat ready: ${process.env.MODEL_CHAT_ORIGIN}`);
});
process.once("exit", () => {
  try { if (JSON.parse(readFileSync(statePath, "utf8")).pid === process.pid) unlinkSync(statePath); }
  catch (error) { if (error.code !== "ENOENT") console.error("Could not remove app state:", error.message); }
});
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  globalThis.modelChatStopFileQueue?.();
  globalThis.modelChatStopVoiceWorkers?.();
  server.close();
  app.close().then(() => process.exit(0), error => { console.error(error.message); process.exit(1); });
  setTimeout(() => process.exit(0), 3000).unref();
}
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, shutdown);
// Windows cannot deliver SIGTERM to a detached process, so the owner commands request a graceful stop by file.
setInterval(() => {
  if (!startedAt || !existsSync(stopPath)) return;
  try { const request = JSON.parse(readFileSync(stopPath, "utf8")); if (request.pid === process.pid && request.startedAt === startedAt) shutdown(); }
  catch { /* Ignore a partially written or foreign stop request. */ }
}, 1000).unref();
