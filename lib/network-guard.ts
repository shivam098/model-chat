import { spawn } from "node:child_process";
import { promises as dns } from "node:dns";
import { isIP } from "node:net";
import { isPublicAddress } from "./page-reader";

/**
 * Which internet destinations Model Chat's own outbound tools (the remote browser and deep research's page reader) may reach.
 * An address must be public (not loopback, private, link-local, CGNAT, reserved or this PC's own) AND reached through this
 * PC's default internet route. Addresses that the route table sends anywhere else, such as into a VPN, are refused: a corporate
 * VPN often routes public-looking address ranges to internal services, and those must stay out of reach. Names under this PC's
 * DNS search suffixes, single-label names and local-only names are refused before they are resolved.
 *
 * Windows reads the whole route table (Get-NetRoute); macOS asks the kernel for each address (`route -n get`) and compares the
 * interface with the default route's. The table is re-read when it is over a minute old, and every check waits for that read,
 * so a VPN that connects later is noticed by the very next check. If the routes can't be read, nothing outside is opened.
 * Other systems (Linux) check only that addresses are public.
 */
interface Route { family: 4 | 6; prefix: bigint; length: number; interfaceIndex: number; gateway: boolean }
interface MacRoutes { defaults: { 4: string | null; 6: string | null }; decisions: Map<string, boolean> }
interface Table { routes: Route[]; defaults: { 4: Set<number>; 6: Set<number> }; suffixes: string[]; at: number; mac?: MacRoutes }
type Runner = (command: string, args: string[]) => Promise<string>;
const LOCAL_SUFFIXES = ["localhost", "local", "localdomain", "internal", "intranet", "lan", "home.arpa", "corp", "gbl", "test", "invalid", "example", "onion"];
const REFRESH_MS = 60_000;
/** A table this old is refreshed in the background, so ordinary browsing seldom waits for the one-minute re-read. */
const EARLY_REFRESH_MS = 45_000;
const STATIC = Number.MAX_SAFE_INTEGER;
const UNREADABLE = "Model Chat couldn't read this PC's network routes, so it won't open outside addresses.";
const state = globalThis as typeof globalThis & {
  modelChatNetworkTable?: Table; modelChatNetworkRefresh?: Promise<void>; modelChatNetworkFailed?: boolean;
  modelChatNetworkSystem?: { platform: NodeJS.Platform; run: Runner };
};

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
/** IPv4-mapped IPv6 addresses travel as IPv4. */
function normalise(address: string) {
  const parsed = toBigInt(address.replace(/^\[|\]$/g, ""));
  if (!parsed) return null;
  return parsed.family === 6 && parsed.value >> 32n === 0xffffn ? { family: 4 as const, value: parsed.value & 0xffffffffn } : parsed;
}
const bits = (family: 4 | 6) => family === 4 ? 32 : 128;
const dottedQuad = (value: bigint) => [24n, 16n, 8n, 0n].map(shift => Number((value >> shift) & 255n)).join(".");

function run(command: string, args: string[]) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", errors = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${command} took too long.`)); }, 30_000);
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { errors += chunk; });
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", code => { clearTimeout(timer); if (code === 0) resolve(output); else reject(new Error(`${command} failed (${code}): ${errors.trim().slice(0, 200)}`)); });
  });
}
const system = () => state.modelChatNetworkSystem ?? { platform: process.platform, run };
const supported = (platform: NodeJS.Platform) => platform === "win32" || platform === "darwin";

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
  if (!routes.length) throw new Error("No routes.");
  return table(routes, data.suffixes ?? []);
}
function table(routes: Route[], suffixes: string[]): Table {
  const defaults = { 4: new Set<number>(), 6: new Set<number>() };
  for (const route of routes) if (route.length === 0 && route.gateway) defaults[route.family].add(route.interfaceIndex);
  routes.sort((a, b) => b.length - a.length);
  return { routes, defaults, suffixes: [...new Set(suffixes.map(item => item.toLowerCase().replace(/^\.|\.$/g, "")).filter(Boolean))], at: Date.now() };
}

/** `route -n get` output: the interface the kernel would use, and whether the route goes through a gateway. */
export function parseMacRoute(output: string) {
  const field = (name: string) => new RegExp(`^\\s*${name}:\\s*(\\S+)\\s*$`, "m").exec(output)?.[1] ?? null;
  return { interface: field("interface"), gateway: field("gateway") };
}
/** `scutil --dns` output: every "search domain[n] : name" line. */
export function parseMacSearchDomains(output: string) {
  return [...output.matchAll(/^\s*search domain\[\d+\]\s*:\s*(\S+)\s*$/gm)].map(match => match[1]);
}
async function readMac(runner: Runner): Promise<Table> {
  const defaultInterface = async (family: 4 | 6) => {
    try {
      const route = parseMacRoute(await runner("route", ["-n", "get", ...(family === 6 ? ["-inet6"] : []), "default"]));
      return route.interface && route.gateway ? route.interface : null;
    } catch { return null; } // No default route for this family: nothing of that family is reached.
  };
  const [v4, v6, dnsOutput] = await Promise.all([defaultInterface(4), defaultInterface(6), runner("scutil", ["--dns"])]);
  if (!v4 && !v6) throw new Error("No default route.");
  return { ...table([], parseMacSearchDomains(dnsOutput)), mac: { defaults: { 4: v4, 6: v6 }, decisions: new Map() } };
}
async function readTable(): Promise<Table> {
  const { platform, run: runner } = system();
  if (platform === "win32") return parseWindows(await runner("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_QUERY]));
  return readMac(runner);
}
function refreshTable() {
  return state.modelChatNetworkRefresh ||= readTable().then(next => {
    state.modelChatNetworkTable = next; state.modelChatNetworkFailed = false;
  }, () => {
    // Never keep deciding with routes that may be out of date: until a read succeeds, nothing outside is opened.
    state.modelChatNetworkTable = undefined; state.modelChatNetworkFailed = true;
  }).finally(() => { state.modelChatNetworkRefresh = undefined; });
}
/** Makes sure the routes are current before a check: read if missing, re-read (and wait) if over a minute old. */
export async function loadNetworkTable() {
  const current = state.modelChatNetworkTable;
  if (current?.at === STATIC || !supported(system().platform)) return;
  const age = current ? Date.now() - current.at : Infinity;
  if (age > REFRESH_MS) await refreshTable();
  else if (age > EARLY_REFRESH_MS) void refreshTable();
}
/** The routes for a synchronous check: null where routes aren't checked (Linux); "unreadable" refuses everything. */
function currentTable(): Table | "unreadable" | null {
  const cached = state.modelChatNetworkTable;
  if (cached?.at === STATIC) return cached;
  if (!supported(system().platform)) return null;
  return cached ?? "unreadable";
}

/** For tests: replace the table (routes as "prefix/length interfaceIndex gateway|onlink"); it never refreshes. */
export function setNetworkTable(routes: string[] | null, suffixes: string[] = []) {
  if (!routes) { state.modelChatNetworkTable = undefined; state.modelChatNetworkFailed = false; return; }
  state.modelChatNetworkTable = table(routes.map(line => {
    const [prefix, index, kind] = line.split(" ");
    const [address, size] = prefix.split("/");
    const parsed = toBigInt(address)!;
    return { family: parsed.family, prefix: parsed.value, length: Number(size), interfaceIndex: Number(index), gateway: kind === "gateway" };
  }), suffixes);
  state.modelChatNetworkTable.at = STATIC;
}
/** For tests: pretend to be another platform, with fake commands; the table is then read (and re-read) through them. */
export function setNetworkSystem(fake: { platform: NodeJS.Platform; run: Runner } | null) {
  state.modelChatNetworkSystem = fake ?? undefined;
  state.modelChatNetworkTable = undefined; state.modelChatNetworkFailed = false;
}
/** For tests: make the current table look this much older. */
export function ageNetworkTable(ms: number) {
  if (state.modelChatNetworkTable && state.modelChatNetworkTable.at !== STATIC) state.modelChatNetworkTable.at -= ms;
}

/** True when this PC reaches the address through its default internet route (not a VPN, local network or other interface). */
export function internetRouted(address: string, current = currentTable()) {
  if (current === null) return true;
  if (current === "unreadable") return false;
  const parsed = normalise(address);
  if (!parsed) return false;
  // macOS: decided per address by routeDecision(); an address not yet decided is refused.
  if (current.mac) return current.mac.decisions.get(`${parsed.family}:${parsed.value}`) === true;
  const width = bits(parsed.family);
  for (const route of current.routes) {
    if (route.family !== parsed.family) continue;
    const shift = BigInt(width - route.length);
    if (route.length && (route.prefix >> shift) !== (parsed.value >> shift)) continue;
    // The most specific route decides: the default route, or a gatewayed route on the default route's own interface.
    return current.defaults[parsed.family].has(route.interfaceIndex) && route.gateway;
  }
  return false;
}
/** macOS: asks the kernel which interface reaches the address; allowed only through the default route's interface, via a gateway. */
async function routeDecision(address: string, current: Table) {
  const parsed = normalise(address);
  const mac = current.mac;
  if (!parsed || !mac) return;
  const key = `${parsed.family}:${parsed.value}`;
  if (mac.decisions.has(key)) return;
  const expected = mac.defaults[parsed.family];
  let allowed = false;
  if (expected) {
    const target = parsed.family === 4 ? dottedQuad(parsed.value) : address.replace(/^\[|\]$/g, "").split("%")[0];
    try {
      const route = parseMacRoute(await system().run("route", ["-n", "get", ...(parsed.family === 6 ? ["-inet6"] : []), target]));
      allowed = route.interface === expected && Boolean(route.gateway) && !/^link#/.test(route.gateway!);
    } catch { allowed = false; } // No route at all.
  }
  if (mac.decisions.size > 5000) mac.decisions.clear();
  mac.decisions.set(key, allowed);
}
/** A public address that this PC reaches through its default internet route, using the routes as last read. */
export function allowedDestination(address: string) {
  return isPublicAddress(address) && internetRouted(address);
}
/** The same check after making sure the routes are current (and, on macOS, asking the kernel about this address). */
export async function checkDestination(address: string) {
  if (!isPublicAddress(address)) return false;
  await loadNetworkTable();
  const current = currentTable();
  if (current && current !== "unreadable") await routeDecision(address, current);
  return internetRouted(address, current);
}
/** Names that never leave this PC or its networks: localhost, single labels, local-only suffixes and this PC's DNS search suffixes. */
export function blockedHostname(host: string, current = currentTable()) {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(name)) return false;
  if (!name.includes(".")) return true;
  const suffixes = [...LOCAL_SUFFIXES, ...(current && current !== "unreadable" ? current.suffixes : [])];
  return suffixes.some(suffix => name === suffix || name.endsWith(`.${suffix}`));
}
export class BlockedDestination extends Error {}
/** Resolves a host and returns its addresses only if the name and every address are allowed. */
export async function resolveDestination(host: string) {
  await loadNetworkTable();
  if (currentTable() === "unreadable") throw new BlockedDestination(UNREADABLE);
  const literal = host.replace(/^\[|\]$/g, "");
  if (blockedHostname(literal)) throw new BlockedDestination(`${host} is a local or private network name.`);
  const addresses = isIP(literal) ? [literal] : (await dns.lookup(literal, { all: true, verbatim: true }).catch(() => { throw new BlockedDestination(`${host} could not be found.`); })).map(item => item.address);
  if (!addresses.length) throw new BlockedDestination(`${host} could not be found.`);
  for (const address of addresses) {
    if (!(await checkDestination(address))) {
      if (currentTable() === "unreadable") throw new BlockedDestination(UNREADABLE);
      throw new BlockedDestination(`${host} is on this PC, a private network or a VPN, which the browser never opens.`);
    }
  }
  return addresses;
}
