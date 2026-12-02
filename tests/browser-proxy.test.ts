import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { startFilteringProxy } from "../lib/browser/proxy";
import { BlockedDestination, setNetworkTable } from "../lib/network-guard";
import { webAddress } from "../lib/browser/session";
import { keyCombo, remoteKey } from "../lib/browser/keys";

async function origin() {
  const hits: string[] = [];
  const server = http.createServer((request, response) => {
    hits.push(`${request.headers.host} ${request.url}`);
    if (request.url === "/redirect") { response.writeHead(302, { Location: "http://127.0.0.1:3210/" }).end(); return; }
    response.writeHead(200, { "Content-Type": "text/plain" }).end(`hello from ${request.url}`);
  });
  server.on("upgrade", (request, socket) => { hits.push(`upgrade ${request.url}`); socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"); });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { hits, port: (server.address() as AddressInfo).port, close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }) };
}
function viaProxy(proxy: number, url: string) {
  return new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const target = new URL(url);
    http.get({ host: "127.0.0.1", port: proxy, path: url, headers: { Host: target.host }, agent: false }, response => {
      let body = "";
      response.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => resolve({ status: response.statusCode || 0, body, headers: response.headers }));
    }).on("error", reject);
  });
}
function tunnel(proxy: number, authority: string) {
  return new Promise<{ status: number; socket: net.Socket }>((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port: proxy, method: "CONNECT", path: authority, agent: false });
    request.on("connect", (response, socket) => resolve({ status: response.statusCode || 0, socket }));
    request.on("response", response => resolve({ status: response.statusCode || 0, socket: response.socket }));
    request.on("error", reject);
    request.end();
  });
}
const readAll = (socket: net.Socket) => new Promise<string>(resolve => { let text = ""; socket.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("end", () => resolve(text)).on("close", () => resolve(text)); });

test("browser proxy: allowed hosts are reached at the address that was checked; refused hosts get a block page and are never contacted", async () => {
  const server = await origin();
  const blocked: string[] = [];
  // Stand-in for the network guard: one "public" name (pinned to the local test server), everything else refused.
  const proxy = await startFilteringProxy({ onBlocked: host => blocked.push(host) }, async host => {
    if (host === "public.example") return ["127.0.0.1"];
    throw new BlockedDestination(`${host} is on this PC, a private network or a VPN, which the browser never opens.`);
  });
  try {
    const page = await viaProxy(proxy.port, `http://public.example:${server.port}/hello?x=1`);
    assert.equal(page.status, 200);
    assert.equal(page.body, "hello from /hello?x=1");
    assert.deepEqual(server.hits, [`public.example:${server.port} /hello?x=1`]);

    // A redirect is passed back to the browser, whose next request is checked again.
    const redirect = await viaProxy(proxy.port, `http://public.example:${server.port}/redirect`);
    assert.equal(redirect.status, 302);
    const followed = await viaProxy(proxy.port, redirect.headers.location!);
    assert.equal(followed.status, 403);
    assert.match(followed.body, /doesn't open 127\.0\.0\.1/);

    const refused = await viaProxy(proxy.port, `http://intranet.example:${server.port}/secret`);
    assert.equal(refused.status, 403);
    assert.match(refused.body, /public internet sites only/);

    // HTTPS and WebSockets go through CONNECT: allowed hosts get a raw tunnel, refused ones a 403.
    const open = await tunnel(proxy.port, `public.example:${server.port}`);
    assert.equal(open.status, 200);
    const answer = readAll(open.socket);
    open.socket.write(`GET /through-tunnel HTTP/1.1\r\nHost: public.example\r\nConnection: close\r\n\r\n`);
    assert.match(await answer, /hello from \/through-tunnel/);
    const shut = await tunnel(proxy.port, `intranet.example:443`);
    assert.equal(shut.status, 403);
    shut.socket.destroy();

    // A plain ws:// upgrade in absolute form is checked too.
    const upgrade = await new Promise<number>((resolve, reject) => {
      const request = http.request({ host: "127.0.0.1", port: proxy.port, path: `http://intranet.example:${server.port}/socket`, headers: { Connection: "Upgrade", Upgrade: "websocket" }, agent: false });
      request.on("response", response => { resolve(response.statusCode || 0); response.resume(); });
      request.on("upgrade", response => resolve(response.statusCode || 0));
      request.on("error", reject);
      request.end();
    });
    assert.equal(upgrade, 403);

    assert.ok(server.hits.every(hit => !/secret|socket|intranet/.test(hit)), "refused hosts are never contacted");
    assert.deepEqual([...new Set(blocked)].sort(), ["127.0.0.1", "intranet.example"]);
  } finally { await proxy.close(); await server.close(); }
});

test("browser proxy with the network guard: this PC, private ranges, VPN-carried ranges and local names are refused", async () => {
  // Interface 6 is the internet adapter; interface 41 a VPN carrying 207.46.0.0/16.
  setNetworkTable(["0.0.0.0/0 6 gateway", "10.0.0.0/8 6 onlink", "207.46.0.0/16 41 onlink"], ["corp.example.com"]);
  const server = await origin();
  const blocked: string[] = [];
  const proxy = await startFilteringProxy({ onBlocked: host => blocked.push(host) });
  try {
    for (const url of [`http://127.0.0.1:${server.port}/`, `http://localhost:${server.port}/`, `http://[::1]:${server.port}/`, "http://10.1.2.3/", "http://192.168.0.1/",
      "http://169.254.169.254/latest/meta-data/", "http://100.64.0.1/", "http://207.46.13.1/", "http://build.corp.example.com/", "http://intranet/"]) {
      const result = await viaProxy(proxy.port, url);
      assert.equal(result.status, 403, url);
    }
    for (const authority of [`127.0.0.1:${server.port}`, "[::1]:443", "10.0.0.5:443", "207.46.13.1:443", "localhost:3210"]) {
      const result = await tunnel(proxy.port, authority);
      assert.equal(result.status, 403, authority);
      result.socket.destroy();
    }
    assert.deepEqual(server.hits, []);
    assert.ok(blocked.includes("207.46.13.1") && blocked.includes("build.corp.example.com"));
  } finally { await proxy.close(); await server.close(); setNetworkTable(null); }
});

test("the browser's address bar opens http and https only; words become a search", () => {
  assert.equal(webAddress("figma.com"), "https://figma.com/");
  assert.equal(webAddress("http://example.com/a?b=1"), "http://example.com/a?b=1");
  assert.equal(webAddress("localhost:3210"), "https://localhost:3210/");
  assert.equal(webAddress("127.0.0.1:3210/api"), "https://127.0.0.1:3210/api");
  assert.equal(webAddress("cow in paris"), "https://search.brave.com/search?q=cow%20in%20paris");
  for (const address of ["file:///C:/Windows/win.ini", "brave://settings", "chrome://version", "javascript:alert(1)", "data:text/html,hi", "view-source:https://example.com"]) {
    assert.throws(() => webAddress(address), /Only http and https/, address);
  }
  assert.throws(() => webAddress("https://user:pass@example.com/"), /embedded sign-in/);
});

test("live-view keys reach the page as real key presses, so shortcuts work; other layouts' characters are typed as text", () => {
  const key = (key: string, code: string, modifiers: Partial<Record<"ctrlKey" | "altKey" | "metaKey" | "shiftKey", boolean>> = {}) =>
    remoteKey({ key, code, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...modifiers });
  assert.deepEqual(key("v", "KeyV"), { kind: "key", key: "KeyV" });
  assert.deepEqual(key("A", "KeyA", { shiftKey: true }), { kind: "key", key: "Shift+KeyA" });
  assert.deepEqual(key(")", "Digit0", { shiftKey: true }), { kind: "key", key: "Shift+Digit0" });
  assert.deepEqual(key("=", "Equal", { ctrlKey: true }), { kind: "key", key: "Control+Equal" });
  assert.deepEqual(key(" ", "Space"), { kind: "key", key: "Space" });
  assert.deepEqual(key("Tab", "Tab", { shiftKey: true }), { kind: "key", key: "Shift+Tab" });
  assert.deepEqual(key("z", "KeyZ", { metaKey: true, shiftKey: true }), { kind: "key", key: "Meta+Shift+KeyZ" });
  assert.deepEqual(key("é", "Digit2"), { kind: "text", text: "é" }, "French keyboard");
  assert.deepEqual(key("@", "KeyQ", { ctrlKey: true, altKey: true }), { kind: "text", text: "@" }, "AltGr on a German keyboard");
  assert.deepEqual(key("ß", "Minus"), { kind: "text", text: "ß" });
  assert.equal(key("Shift", "ShiftLeft", { shiftKey: true }), null);
  assert.equal(key("Unidentified", ""), null);
  // The model's shortcuts become the same physical presses.
  for (const [combo, expected] of [["Shift+1", "Shift+Digit1"], ["Control+A", "Control+KeyA"], ["ctrl+a", "Control+KeyA"], ["!", "Shift+Digit1"], ["Control++", "Control+Shift+Equal"],
    ["Enter", "Enter"], ["Control+Shift+K", "Control+Shift+KeyK"], ["Meta+=", "Meta+Equal"], ["+", "Shift+Equal"], ["é", "é"], ["ArrowDown", "ArrowDown"]]) assert.equal(keyCombo(combo), expected, combo);
});