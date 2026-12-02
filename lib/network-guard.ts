import { spawn, spawnSync } from "node:child_process";
import { promises as dns } from "node:dns";
import { isIP } from "node:net";
import { isPublicAddress } from "./page-reader";

/**
 * Which internet destinations Model Chat's own outbound tools (the remote browser and deep research's page reader) may reach.
 * An address must be public (not loopback, private, link-local, CGNAT, reserved or this PC's own) AND reached through this
 * PC's default internet route. Addresses that the route table sends anywhere else, such as into a VPN, are refused: a corporate
 * VPN often routes public-looking address ranges to internal services, and those must stay out of reach. Names under this PC's
 * DNS search suffixes, single-label names and local-only names are refused before they are resolved.
 */
interface Route { family: 4 | 6; prefix: bigint; length: number; interfaceIndex: number; gateway: boolean }
interface Table { routes: Route[]; defaults: { 4: Set<number>; 6: Set<number> }; suffixes: string[]; at: number }
const LOCAL_SUFFIXES = ["localhost", "local", "localdomain", "internal", "intranet", "lan", "home.arpa", "corp", "gbl", "test", "invalid", "example", "onion"];
const REFRESH_MS = 60_000;
const state = globalThis as typeof globalThis & { modelChatNetworkTable?: Table; modelChatNetworkRefresh?: Promise<void> };

function toBigInt(address: string): { family: 4 | 6; value: bigint } | null {
  const family = isIP(address);
  if (family === 4) return { family: 4, value: address.split(".").reduce((sum, part) => (sum << 8n) + BigInt(Number(part)), 0n) };
  if (family !== 6) return null;
  let text = address.toLowerCase().split("%")[0];
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = text.slice(0, -dotted[0].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const front = head ? head.split(":") : [];
  const back = tail === undefined ? null : tail ? tail.split(":") : [];
  const groups = back === null ? front : [...front, ...Array(8 - front.length - back.length).fill("0"), ...back];
  return { family: 6, value: groups.reduce((sum, group) => (sum << 16n) + BigInt(parseInt(group || "0", 16)), 0n) };
}
const bits = (family: 4 | 6) => family === 4 ? 32 : 128;

const WINDOWS_QUERY = "$ErrorActionPreference='SilentlyContinue';$r=Get-NetRoute|Select-Object DestinationPrefix,InterfaceIndex,NextHop;"
  + "$s=@((Get-DnsClientGlobalSetting).SuffixSearchList)+@(Get-DnsClient|ForEach-Object ConnectionSpecificSuffix);"
  + "@{routes=$r;suffixes=@($s|Where-Object {$_})}|ConvertTo-Json -Compress -Depth 4";
function parseWindows(output: string): Table {
  const data = JSON.parse(output) as { routes: { DestinationPrefix: string; InterfaceIndex: number; NextHop: string }[] | null; suffixes: string[] | null };
  const routes: Route[] = [];
  for (const item of data.routes ?? []) {
    const [address, size] = item.DestinationPrefix.split("/");
    const parsed = toBigInt(address);
    if (!parsed) continue;
    routes.push({ ...parsed, prefix: parsed.value, length: Number(size), interfaceIndex: item.InterfaceIndex, gateway: !/^(0\.0\.0\.0|::)$/.test(item.NextHop) });
  }
  return table(routes, data.suffixes ?? []);
}
function table(routes: Route[], suffixes: string[]): Table {
  const defaults = { 4: new Set<number>(), 6: new Set<number>() };
  for (const route of routes) if (route.length === 0 && route.gateway) defaults[route.family].add(route.interfaceIndex);
  routes.sort((a, b) => b.length - a.length);
  return { routes, defaults, suffixes: [...new Set(suffixes.map(item => item.toLowerCase().replace(/^\.|\.$/g, "")).filter(Boolean))], at: Date.now() };
}
/** The route table and DNS suffixes, read once (about a second) and refreshed in the background at most once a minute, so a VPN that connects later is noticed. */
function currentTable(): Table | null {
  const cached = state.modelChatNetworkTable;
  if (cached && cached.at === Number.MAX_SAFE_INTEGER) return cached;
  if (process.platform !== "win32") return null;
  if (cached && Date.now() - cached.at > REFRESH_MS) void refreshTable();
  if (cached) return cached;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_QUERY], { windowsHide: true, encoding: "utf8", timeout: 30_000 });
  try { state.modelChatNetworkTable = parseWindows(result.stdout); }
  catch { throw new Error("Model Chat couldn't read this PC's network routes, so it won't open outside addresses."); }
  return state.modelChatNetworkTable;
}
function refreshTable() {
  return state.modelChatNetworkRefresh ||= new Promise<void>(resolve => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_QUERY], { windowsHide: true });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    const done = () => { state.modelChatNetworkRefresh = undefined; resolve(); };
    child.on("close", () => {
      try { state.modelChatNetworkTable = parseWindows(output); } catch { /* Keep the previous table. */ }
      done();
    });
    child.on("error", done);
  });
}
/** Reads the route table without blocking, if it hasn't been read yet (call before the first check). */
export async function loadNetworkTable() {
  if (process.platform === "win32" && !state.modelChatNetworkTable) await refreshTable();
}
/** For tests: replace the table (routes as "prefix/length interfaceIndex gateway|onlink"). */
export function setNetworkTable(routes: string[] | null, suffixes: string[] = []) {
  if (!routes) { state.modelChatNetworkTable = undefined; return; }
  state.modelChatNetworkTable = table(routes.map(line => {
    const [prefix, index, kind] = line.split(" ");
    const [address, size] = prefix.split("/");
    const parsed = toBigInt(address)!;
    return { family: parsed.family, prefix: parsed.value, length: Number(size), interfaceIndex: Number(index), gateway: kind === "gateway" };
  }), suffixes);
  state.modelChatNetworkTable.at = Number.MAX_SAFE_INTEGER;
}

/** True when this PC reaches the address through its default internet route (not a VPN, local network or other interface). */
export function internetRouted(address: string, current = currentTable()) {
  if (!current) return true;
  const parsed = toBigInt(address.replace(/^\[|\]$/g, ""));
  if (!parsed) return false;
  // IPv4-mapped IPv6 addresses travel as IPv4.
  const mapped = parsed.family === 6 && parsed.value >> 32n === 0xffffn ? { family: 4 as const, value: parsed.value & 0xffffffffn } : parsed;
  const width = bits(mapped.family);
  for (const route of current.routes) {
    if (route.family !== mapped.family) continue;
    const shift = BigInt(width - route.length);
    if (route.length && (route.prefix >> shift) !== (mapped.value >> shift)) continue;
    // The most specific route decides: the default route, or a gatewayed route on the default route's own interface.
    return current.defaults[mapped.family].has(route.interfaceIndex) && route.gateway;
  }
  return false;
}
/** A public address that this PC reaches through its default internet route. */
export function allowedDestination(address: string) {
  return isPublicAddress(address) && internetRouted(address);
}
/** Names that never leave this PC or its networks: localhost, single labels, local-only suffixes and this PC's DNS search suffixes. */
export function blockedHostname(host: string, current = currentTable()) {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(name)) return false;
  if (!name.includes(".")) return true;
  const suffixes = [...LOCAL_SUFFIXES, ...(current?.suffixes ?? [])];
  return suffixes.some(suffix => name === suffix || name.endsWith(`.${suffix}`));
}
export class BlockedDestination extends Error {}
/** Resolves a host and returns its addresses only if the name and every address are allowed. */
export async function resolveDestination(host: string) {
  await loadNetworkTable();
  const literal = host.replace(/^\[|\]$/g, "");
  if (blockedHostname(literal)) throw new BlockedDestination(`${host} is a local or private network name.`);
  const addresses = isIP(literal) ? [literal] : (await dns.lookup(literal, { all: true, verbatim: true }).catch(() => { throw new BlockedDestination(`${host} could not be found.`); })).map(item => item.address);
  if (!addresses.length) throw new BlockedDestination(`${host} could not be found.`);
  if (addresses.some(address => !allowedDestination(address))) throw new BlockedDestination(`${host} is on this PC, a private network or a VPN, which the browser never opens.`);
  return addresses;
}
