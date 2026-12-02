import http from "node:http";
import net from "node:net";
import { BlockedDestination, resolveDestination } from "../network-guard";

/**
 * The remote browser's only way out: a proxy on 127.0.0.1 that resolves every destination itself and connects only to public
 * internet addresses reached through this PC's internet route (lib/network-guard.ts). Plain HTTP requests, HTTPS and WebSocket
 * tunnels (CONNECT) and WebSocket upgrades all pass through it, so every redirect and every new window or tab is checked; the
 * browser can't resolve names itself (see session.ts). The connection goes to the address that was checked, so a name can't
 * resolve differently in between.
 */
export interface FilteringProxy { port: number; close(): Promise<void> }
export interface ProxyEvents {
  onBlocked?: (host: string, reason: string) => void;
  onConnect?: (host: string) => void;
}
type Resolver = (host: string) => Promise<string[]>;
const IDLE_MS = 120_000;
const MAX_SOCKETS = 512;

function hostPort(authority: string, fallbackPort: number) {
  const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(authority) ?? /^([^:]+)(?::(\d+))?$/.exec(authority);
  if (!match) return null;
  const port = match[2] ? Number(match[2]) : fallbackPort;
  return Number.isInteger(port) && port > 0 && port < 65536 ? { host: match[1], port } : null;
}
const blockedPage = (host: string, reason: string) => `<!doctype html><meta charset="utf-8"><title>Blocked</title><body style="font:15px system-ui;margin:48px;color:#222">
<h1 style="font-size:20px">Model Chat's browser doesn't open ${host.replace(/[<>&"]/g, "")}</h1><p>${reason.replace(/[<>&"]/g, "")}</p>
<p>It opens public internet sites only, never this computer, private networks or a VPN.</p></body>`;

export async function startFilteringProxy(events: ProxyEvents = {}, resolve: Resolver = resolveDestination): Promise<FilteringProxy> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer();
  server.maxConnections = MAX_SOCKETS;
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.setTimeout(IDLE_MS, () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  };
  server.on("connection", track);
  const check = async (host: string) => {
    try {
      const [address] = await resolve(host);
      events.onConnect?.(host);
      return { address };
    } catch (error) {
      const reason = error instanceof BlockedDestination ? error.message : "The address could not be checked.";
      events.onBlocked?.(host, reason);
      return { reason };
    }
  };

  // Plain http:// requests arrive in absolute form.
  server.on("request", async (request, response) => {
    let url: URL;
    try { url = new URL(request.url || ""); } catch { response.writeHead(400).end(); return; }
    if (url.protocol !== "http:") { response.writeHead(400).end(); return; }
    const target = await check(url.hostname);
    if (!("address" in target)) {
      response.writeHead(403, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(blockedPage(url.hostname, target.reason!));
      return;
    }
    const headers = { ...request.headers };
    delete headers["proxy-connection"]; delete headers["proxy-authorization"];
    headers.host = url.host;
    const upstream = http.request({ host: target.address, port: Number(url.port) || 80, method: request.method, path: `${url.pathname}${url.search}`, headers, setHost: false, agent: false }, reply => {
      response.writeHead(reply.statusCode || 502, reply.rawHeaders as unknown as http.OutgoingHttpHeaders);
      reply.pipe(response);
    });
    upstream.setTimeout(IDLE_MS, () => upstream.destroy());
    upstream.on("error", () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    request.pipe(upstream);
  });

  // HTTPS and WebSockets (ws and wss) are tunnelled with CONNECT.
  server.on("connect", async (request: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    track(client);
    const target = hostPort(request.url || "", 443);
    if (!target) { client.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
    const checked = await check(target.host);
    if (!("address" in checked)) { client.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${checked.reason}`); return; }
    const upstream = net.connect({ host: checked.address, port: target.port });
    track(upstream);
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => { if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
    client.on("close", () => upstream.destroy());
  });

  // A plain ws:// upgrade sent in absolute form (browsers normally use CONNECT for these).
  server.on("upgrade", async (request: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    track(client);
    let url: URL;
    try { url = new URL(request.url || ""); } catch { client.destroy(); return; }
    if (url.protocol !== "http:" && url.protocol !== "ws:") { client.destroy(); return; }
    const checked = await check(url.hostname);
    if (!("address" in checked)) { client.end(`HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n`); return; }
    const upstream = net.connect({ host: checked.address, port: Number(url.port) || 80 });
    track(upstream);
    upstream.once("connect", () => {
      const lines = [`${request.method} ${url.pathname}${url.search} HTTP/1.1`];
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        const name = request.rawHeaders[index];
        if (/^proxy-/i.test(name)) continue;
        lines.push(`${name}: ${/^host$/i.test(name) ? url.host : request.rawHeaders[index + 1]}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });

  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", () => { server.off("error", fail); done(); }); });
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    close: () => new Promise<void>(done => {
      for (const socket of sockets) socket.destroy();
      server.close(() => done());
    }),
  };
}
