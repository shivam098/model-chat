import { chromium, type BrowserContext, type CDPSession, type Download, type Page } from "playwright-core";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dataDirectory } from "../config";
import { AppError } from "../errors";
import { waitForMemory } from "../capacity";
import { detectOutput } from "../code-tool";
import { safeFileName } from "../safe-name";
import type { Store } from "../store";
import { UploadStore } from "../upload-store";
import { mediaSegment } from "../media-store";
import type { AccessContext } from "../access";
import { findBrave, INSTALL_BRAVE } from "./brave";
import { startFilteringProxy, type FilteringProxy } from "./proxy";

/**
 * One Brave browser per Model Chat account, driven through Playwright: its own profile in Model Chat's data folder (never the
 * owner's own Brave profile), headless (no windows on this PC), every request through the filtering proxy, and a live view
 * (screencast) that the account can watch and take over. Only processes this app started are ever stopped.
 */
export const VIEWPORT = { width: 1280, height: 800 };
const IDLE_MS = 10 * 60_000;
const BROWSER_MEMORY_MB = 700;
const DOWNLOAD_BYTES = 200 * 1024 * 1024;
const FRAME_MS = 150;
export type Control = "model" | "user";
export interface BrowserTab { index: number; title: string; url: string; active: boolean }
export interface BrowserState { running: boolean; url: string; title: string; tabs: BrowserTab[]; control: Control; acting: boolean; notice: string | null; viewport: typeof VIEWPORT }
export type BrowserEvent = { type: "frame"; data: string; width: number; height: number } | { type: "state"; state: BrowserState };
export type BrowserAudit = (action: string, outcome: "allowed" | "denied" | "error", reason: string) => void;
export interface ReplyBinding { chatId: string; messageId: string; access: Pick<AccessContext, "actor" | "subject" | "sessionId" | "delegationId">; onAttachments?: () => void }

export const browserRoot = () => path.join(dataDirectory, "browser");
const profileFor = (userId: string) => path.join(browserRoot(), userId.replace(/[^A-Za-z0-9_-]/g, "_"), "profile");

/** Brave's preferences for a new profile: no welcome page, prompts or side features, no saved passwords or autofill; Shields keep their defaults. */
function seedProfile(profile: string) {
  const preferences = path.join(profile, "Default", "Preferences");
  if (existsSync(preferences)) return;
  mkdirSync(path.dirname(preferences), { recursive: true });
  writeFileSync(preferences, JSON.stringify({
    browser: { check_default_browser: false, has_seen_welcome_page: true, show_home_button: false },
    brave: {
      rewards: { enabled: false, show_brave_rewards_button_in_location_bar: false },
      wallet: { show_wallet_icon_on_toolbar: false, default_wallet2: 1, default_solana_wallet: 1 },
      new_tab_page: { show_brave_news: false, show_rewards: false, show_brave_vpn: false, show_stats: false },
      today: { should_show_brave_today_widget: false, opted_in: false },
      ai_chat: { show_toolbar_button: false, context_menu_enabled: false, autocomplete_provider_enabled: false },
      brave_vpn: { show_button: false },
      show_side_panel_button: false,
    },
    credentials_enable_service: false,
    credentials_enable_autosignin: false,
    autofill: { profile_enabled: false, credit_card_enabled: false },
    translate: { enabled: false },
    webrtc: { ip_handling_policy: "disable_non_proxied_udp", multiple_routes_enabled: false, nonproxied_udp_enabled: false },
    download: { prompt_for_download: false },
    profile: { default_content_setting_values: { notifications: 2, geolocation: 2, media_stream_camera: 2, media_stream_mic: 2 } },
  }), { mode: 0o600 });
}
/** The user agent Brave sends in a normal window (headless mode would add "Headless"); automation itself stays visible to sites. */
const agents = new Map<string, string | undefined>();
/**
 * Keep Brave's popup blocker, Shields list updates and phishing protection, and leave out Playwright's --enable-unsafe-swiftshader:
 * without a GPU, WebGL uses Windows' own software renderer (WARP) instead. Shared with the page renderer (render.ts).
 */
export const BRAVE_IGNORED_DEFAULTS = ["--disable-popup-blocking", "--disable-component-update", "--disable-client-side-phishing-detection", "--enable-unsafe-swiftshader"];
/** Brave's command line: every connection leaves through the filtering proxy on `proxyPort`. Shared with the page renderer. */
export function braveArgs(proxyPort: number) {
  return [
    "--no-first-run", "--no-default-browser-check", "--disable-default-apps", "--mute-audio",
    `--proxy-server=http://127.0.0.1:${proxyPort}`,
    // Loopback goes through the proxy too (where it is refused), and the browser itself resolves no names: everything leaves through the proxy.
    "--proxy-bypass-list=<-loopback>",
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-quic",
    // No Windows integrated sign-in (Kerberos/NTLM) to any site.
    "--auth-server-allowlist=none.invalid", "--auth-negotiate-delegate-allowlist=none.invalid",
    "--disable-features=BraveRewards,AIChat,AIRewriter,BraveVPN,BraveNews,BraveWalletSolana,BraveWalletBitcoin,NativeBraveWallet,BraveSync,Translate,MediaRouter",
  ];
}
export function userAgent(executable: string) {
  if (agents.has(executable)) return agents.get(executable);
  let major = "";
  if (process.platform === "win32") {
    const result = spawnSync("powershell.exe", ["-NoProfile", "-Command", `(Get-Item '${executable.replace(/'/g, "''")}').VersionInfo.ProductVersion`], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
    major = /^(\d+)\./.exec(result.stdout.trim())?.[1] ?? "";
  } else {
    const result = spawnSync(executable, ["--version"], { encoding: "utf8", timeout: 15_000 });
    major = /(\d+)\.\d+\.\d+/.exec(result.stdout)?.[1] ?? "";
  }
  if (!major) { agents.set(executable, undefined); return undefined; }
  const platform = process.platform === "win32" ? "Windows NT 10.0; Win64; x64" : process.platform === "darwin" ? "Macintosh; Intel Mac OS X 10_15_7" : "X11; Linux x86_64";
  const agent = `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  agents.set(executable, agent);
  return agent;
}
/** Brave processes left by a previous run of this app (identified by the profile folder in their command line), stopped by PID. */
function stopStrayBrowsers() {
  if (process.platform !== "win32") return;
  const root = (browserRoot() + path.sep).replace(/'/g, "''");
  spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `Get-CimInstance Win32_Process -Filter "Name='brave.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${root}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
  { windowsHide: true, timeout: 30_000 });
}
const DANGEROUS = /\.(exe|dll|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|msi|msp|scr|lnk|hta|cpl|jar|reg|inf|sys|appx|appxbundle|msix|msixbundle|iso|img|vhd|vhdx|application|url|scf)$/i;

export class BrowserSession {
  context!: BrowserContext;
  page!: Page;
  control: Control = "model";
  acting = 0;
  notice: string | null = null;
  reply: ReplyBinding | null = null;
  lastUsed = Date.now();
  closed = false;
  private proxy!: FilteringProxy;
  private listeners = new Set<(event: BrowserEvent) => void>();
  private cdp: CDPSession | null = null;
  private screencasting = false;
  private lastFrame: { data: string; width: number; height: number } | null = null;
  private frameTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSent = 0;
  private lastDomain = "";
  private blocked: { host: string; at: number } | null = null;
  private takeover = new AbortController();
  private queue: Promise<unknown> = Promise.resolve();
  private stateTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(readonly userId: string, readonly email: string, private store: Store, private audit: BrowserAudit) {}

  async start(executable: string) {
    const profile = profileFor(this.userId);
    seedProfile(profile);
    this.proxy = await startFilteringProxy({
      onBlocked: (host, reason) => {
        const name = host.replace(/^\[|\]$/g, "").toLowerCase();
        // A page and its icon or retries refused together are recorded once.
        if (this.blocked?.host !== name || Date.now() - this.blocked.at > 5000) this.audit("browser.blocked", "denied", host.slice(0, 200));
        this.blocked = { host: name, at: Date.now() };
        this.setNotice(`Blocked ${host}: ${reason}`);
      },
    });
    try {
      this.context = await chromium.launchPersistentContext(profile, {
        executablePath: executable,
        headless: true,
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        locale: "en-US",
        acceptDownloads: true,
        userAgent: userAgent(executable),
        timeout: 60_000,
        // Playwright launches Chromium with --no-sandbox unless this is set: pages always run inside Brave's sandbox here.
        chromiumSandbox: true,
        ignoreDefaultArgs: BRAVE_IGNORED_DEFAULTS,
        args: braveArgs(this.proxy.port),
      });
    } catch (error) {
      await this.proxy.close();
      throw error;
    }
    this.context.setDefaultTimeout(15_000);
    this.context.on("page", page => { void this.adopt(page, true); });
    this.context.on("close", () => { void this.close("browser_exited"); });
    const first = this.context.pages()[0] ?? await this.context.newPage();
    for (const page of this.context.pages()) if (page !== first) await page.close().catch(() => undefined);
    await this.adopt(first, true);
    await first.goto("about:blank").catch(() => undefined);
    this.audit("browser.start", "allowed", "brave");
  }

  private async adopt(page: Page, activate: boolean) {
    // Popups (for example "Sign in with Google") open at their own window size; every tab uses the live view's size so input lines up.
    await page.setViewportSize(VIEWPORT).catch(() => undefined);
    page.on("download", download => { void this.download(download); });
    page.on("framenavigated", frame => {
      if (frame !== page.mainFrame()) return;
      try {
        const url = new URL(frame.url());
        const host = /^https?:$/.test(url.protocol) ? url.hostname : "";
        const refused = this.blocked && this.blocked.host === host.replace(/^\[|\]$/g, "").toLowerCase() && Date.now() - this.blocked.at < 10_000;
        // The proxy's "blocked" page for a refused address isn't a navigation to it.
        if (host && host !== this.lastDomain && !refused) { this.lastDomain = host; this.audit("browser.navigate", "allowed", host); }
      } catch { /* about:blank and similar. */ }
      this.stateChanged();
    });
    page.on("load", () => this.stateChanged());
    page.on("close", () => {
      if (this.closed || page !== this.page) { this.stateChanged(); return; }
      const remaining = this.context.pages().filter(item => !item.isClosed());
      if (remaining.length) void this.select(remaining[remaining.length - 1]);
      else void this.context.newPage().then(next => this.select(next)).catch(() => undefined);
    });
    // Passkey requests go to an empty virtual authenticator, so Windows Hello never opens on this PC.
    try { const session = await this.context.newCDPSession(page); await session.send("WebAuthn.enable", { enableUI: false }); } catch { /* Not every page target allows it. */ }
    if (activate) await this.select(page);
  }
  async select(page: Page) {
    if (this.closed) return;
    this.page = page;
    await page.bringToFront().catch(() => undefined);
    await this.restartScreencast();
    this.stateChanged();
  }
  private async restartScreencast() {
    if (this.cdp) { await this.cdp.send("Page.stopScreencast").catch(() => undefined); await this.cdp.detach().catch(() => undefined); this.cdp = null; }
    this.screencasting = false;
    if (!this.listeners.size || this.closed || this.page.isClosed()) return;
    const cdp = await this.context.newCDPSession(this.page);
    this.cdp = cdp;
    cdp.on("Page.screencastFrame", frame => {
      void cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined);
      this.lastFrame = { data: frame.data, width: frame.metadata.deviceWidth, height: frame.metadata.deviceHeight };
      this.flushFrame();
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height, everyNthFrame: 1 });
    this.screencasting = true;
  }
  /** At most one frame every 150 ms, always ending on the latest. */
  private flushFrame() {
    if (this.frameTimer) return;
    const wait = Math.max(0, FRAME_MS - (Date.now() - this.lastSent));
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null;
      this.lastSent = Date.now();
      if (this.lastFrame) this.emit({ type: "frame", ...this.lastFrame });
    }, wait);
  }
  private emit(event: BrowserEvent) { for (const listener of this.listeners) { try { listener(event); } catch { /* A viewer went away. */ } } }

  state(): BrowserState {
    const pages = this.closed ? [] : this.context.pages().filter(page => !page.isClosed());
    return {
      running: !this.closed, url: this.closed ? "" : this.page.url(), title: "", control: this.control, acting: this.acting > 0, notice: this.notice, viewport: VIEWPORT,
      tabs: pages.map((page, index) => ({ index, title: "", url: page.url(), active: page === this.page })),
    };
  }
  async fullState(): Promise<BrowserState> {
    const state = this.state();
    if (this.closed) return state;
    const pages = this.context.pages().filter(page => !page.isClosed());
    const titles = await Promise.all(pages.map(page => page.title().catch(() => "")));
    return { ...state, title: titles[pages.indexOf(this.page)] ?? "", tabs: state.tabs.map((tab, index) => ({ ...tab, title: titles[index] ?? "" })) };
  }
  stateChanged() {
    if (this.stateTimer || this.closed) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      void this.fullState().then(state => this.emit({ type: "state", state })).catch(() => undefined);
    }, 120);
  }
  setNotice(notice: string | null) { this.notice = notice; this.stateChanged(); }

  /** Live view subscription: the first viewer starts the screencast; every viewer gets the latest frame and state at once. */
  subscribe(listener: (event: BrowserEvent) => void) {
    this.listeners.add(listener);
    this.lastUsed = Date.now();
    if (!this.screencasting) void this.restartScreencast().catch(() => undefined);
    else if (this.lastFrame) listener({ type: "frame", ...this.lastFrame });
    void this.fullState().then(state => listener({ type: "state", state })).catch(() => undefined);
    return () => {
      this.listeners.delete(listener);
      this.lastUsed = Date.now();
      if (!this.listeners.size && this.cdp) { void this.cdp.send("Page.stopScreencast").catch(() => undefined); this.screencasting = false; }
    };
  }
  get viewers() { return this.listeners.size; }

  /** The user takes over: the model's browser tools stop until control is handed back. */
  setControl(control: Control) {
    if (control === this.control) return;
    this.control = control;
    if (control === "user") { this.takeover.abort(); this.takeover = new AbortController(); }
    this.stateChanged();
  }
  /** Runs one model action at a time, refused while the user is in control, and stopped by Stop or a take-over. */
  async act<T>(signal: AbortSignal, action: (page: Page) => Promise<T>): Promise<T> {
    if (this.closed) throw new AppError(409, "The browser was closed.");
    if (this.control === "user") throw new TakenOver();
    const run = async () => {
      signal.throwIfAborted();
      if (this.control === "user") throw new TakenOver();
      const stop = AbortSignal.any([signal, this.takeover.signal]);
      this.acting++; this.lastUsed = Date.now(); this.stateChanged();
      try {
        return await Promise.race([action(this.page), new Promise<never>((_, reject) => {
          if (stop.aborted) reject(this.control === "user" ? new TakenOver() : stop.reason);
          stop.addEventListener("abort", () => reject(this.control === "user" ? new TakenOver() : stop.reason), { once: true });
        })]);
      } finally { this.acting--; this.lastUsed = Date.now(); this.stateChanged(); }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }
  /** The user's own input from the live view; it takes control first. */
  async input(event: UserInput) {
    if (this.closed) throw new AppError(409, "The browser was closed.");
    this.setControl("user");
    this.lastUsed = Date.now();
    const page = this.page, mouse = page.mouse, keyboard = page.keyboard;
    const x = clamp(event.x ?? 0, 0, 1) * VIEWPORT.width, y = clamp(event.y ?? 0, 0, 1) * VIEWPORT.height;
    switch (event.kind) {
      case "move": await mouse.move(x, y); break;
      case "down": await mouse.move(x, y); await mouse.down({ button: event.button ?? "left" }); break;
      case "up": await mouse.move(x, y); await mouse.up({ button: event.button ?? "left" }); break;
      case "click": await mouse.click(x, y, { button: event.button ?? "left", clickCount: event.count ?? 1 }); break;
      case "wheel": await mouse.move(x, y); await mouse.wheel(clamp(event.dx ?? 0, -5000, 5000), clamp(event.dy ?? 0, -5000, 5000)); break;
      case "key": await keyboard.press(event.key!); break;
      case "text": await keyboard.insertText(event.text!); break;
    }
  }
  /** A typed address from the live view (http and https only). */
  async navigate(address: string) {
    this.setControl("user");
    const url = webAddress(address);
    await this.page.goto(url, { waitUntil: "commit", timeout: 30_000 }).catch(error => this.navigationError(error, url));
  }
  navigationError(error: unknown, url: string) {
    const message = error instanceof Error ? error.message : String(error);
    if (/ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED/.test(message) && this.notice?.includes(new URL(url).hostname)) throw new AppError(403, this.notice);
    if (/ERR_ABORTED/.test(message)) return;
    throw new AppError(502, `The page didn't open: ${message.split("\n")[0].replace(/^page\.goto: /, "").slice(0, 200)}`);
  }
  async tab(action: "select" | "close" | "new", index?: number) {
    const pages = this.context.pages().filter(page => !page.isClosed());
    if (action === "new") { const page = await this.context.newPage(); await this.select(page); return; }
    const page = pages[index ?? -1];
    if (!page) throw new AppError(404, "That tab doesn't exist.");
    if (action === "select") await this.select(page);
    else await page.close();
  }

  /** Downloads stay in the account's own area: in a reply, as one of its files; otherwise in the account's Browser downloads folder. */
  private async download(download: Download) {
    const name = safeFileName(download.suggestedFilename() || "download", "download").name;
    try {
      if (DANGEROUS.test(name)) throw new AppError(415, `${name} wasn't saved: programs and scripts aren't downloaded.`);
      const file = await download.path();
      if (!file || statSync(file).size > DOWNLOAD_BYTES) throw new AppError(413, `${name} wasn't saved: downloads are limited to ${DOWNLOAD_BYTES / 1024 ** 2} MB.`);
      const bytes = readFileSync(file);
      const detected = detectOutput(name, bytes);
      if ("blocked" in detected) throw new AppError(415, `${name} wasn't saved: programs and scripts aren't downloaded.`);
      const reply = this.reply;
      if (reply) {
        new UploadStore(this.store).storeGenerated(reply.access, reply.chatId, reply.messageId, { name, extension: detected.extension, bytes, mimeType: detected.mimeType, text: "[Downloaded in the browser]", notes: "Downloaded by Model Chat's browser.", stage: "Downloaded in the browser" });
        reply.onAttachments?.();
        this.setNotice(`Downloaded ${name} into this reply.`);
      } else {
        const folder = path.join(this.store.media.root, this.store.media.account() === "u.email" ? mediaSegment(this.email, 64, "account") : this.userId, "Browser downloads");
        mkdirSync(folder, { recursive: true });
        let target = path.join(folder, name);
        for (let copy = 2; existsSync(target); copy++) target = path.join(folder, name.replace(/(\.[^.]+)?$/, ext => ` (${copy})${ext}`));
        writeFileSync(target, bytes);
        this.setNotice(`Downloaded ${name} to your Browser downloads folder on the host.`);
      }
      this.audit("browser.download", "allowed", detected.mimeType);
    } catch (error) {
      await download.cancel().catch(() => undefined);
      this.audit("browser.download", "denied", error instanceof AppError ? `http_${error.status}` : "failed");
      this.setNotice(error instanceof AppError ? error.message : `${name} couldn't be downloaded.`);
    } finally { await download.delete().catch(() => undefined); }
  }

  async close(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.takeover.abort();
    if (this.frameTimer) clearTimeout(this.frameTimer);
    if (this.stateTimer) clearTimeout(this.stateTimer);
    await this.context?.close().catch(() => undefined);
    await this.proxy?.close().catch(() => undefined);
    this.emit({ type: "state", state: this.state() });
    this.listeners.clear();
    this.audit("browser.stop", "allowed", reason);
  }
}
export class TakenOver extends Error {
  constructor() { super("The user has taken control of the browser (for example to sign in). Stop using the browser now and ask them to tell you when they're done."); }
}
export interface UserInput { kind: "move" | "down" | "up" | "click" | "wheel" | "key" | "text"; x?: number; y?: number; button?: "left" | "right" | "middle"; count?: number; dx?: number; dy?: number; key?: string; text?: string }
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, Number.isFinite(value) ? value : 0));
/** http and https addresses only (a bare name gets https://, words become a Brave Search); file:, data:, brave: and every other scheme are refused. */
export function webAddress(input: string) {
  const text = input.trim();
  // "name:port" is a host and port, not a scheme.
  const scheme = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text);
  if (!scheme && (/\s/.test(text) || !/[.:]/.test(text))) return `https://search.brave.com/search?q=${encodeURIComponent(text)}`;
  let url: URL;
  try { url = new URL(scheme ? text : `https://${text}`); } catch { throw new AppError(400, "That isn't a web address."); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new AppError(400, "Only http and https addresses can be opened.");
  if (url.username || url.password) throw new AppError(400, "Addresses with embedded sign-in details aren't opened.");
  return url.toString();
}

const state = globalThis as typeof globalThis & { modelChatBrowsers?: Map<string, Promise<BrowserSession>>; modelChatBrowserSweep?: ReturnType<typeof setInterval>; modelChatBrowserStrays?: boolean };
const sessions = state.modelChatBrowsers ||= new Map<string, Promise<BrowserSession>>();
export function browserAvailability() {
  const executable = findBrave();
  return executable ? { available: true as const, executable } : { available: false as const, reason: INSTALL_BRAVE };
}
export async function existingBrowser(userId: string) {
  const session = await sessions.get(userId)?.catch(() => undefined);
  return session && !session.closed ? session : undefined;
}
/** The account's browser, started if needed. When this PC is short of memory, starting waits (Stop cancels it) instead of failing. */
export async function openBrowser(userId: string, email: string, store: Store, audit: BrowserAudit, signal: AbortSignal, onWaiting: () => void = () => undefined) {
  const running = await existingBrowser(userId);
  if (running) return running;
  const availability = browserAvailability();
  if (!availability.available) throw new AppError(503, availability.reason);
  if (!state.modelChatBrowserStrays) { state.modelChatBrowserStrays = true; stopStrayBrowsers(); }
  sweep();
  const starting = (async () => {
    const { release } = await waitForMemory(signal, onWaiting, {}, BROWSER_MEMORY_MB);
    const session = new BrowserSession(userId, email, store, audit);
    try { await session.start(availability.executable); return session; }
    catch (error) {
      audit("browser.start", "error", "launch_failed");
      throw error instanceof AppError ? error : new AppError(503, `Brave didn't start: ${error instanceof Error ? error.message.split("\n")[0].slice(0, 200) : "unknown error"}`);
    } finally { release(); }
  })();
  sessions.set(userId, starting);
  starting.catch(() => { if (sessions.get(userId) === starting) sessions.delete(userId); });
  const session = await starting;
  session.context.on("close", () => { if (sessions.get(userId) === starting) sessions.delete(userId); });
  return session;
}
export async function closeBrowser(userId: string, reason: string) {
  const session = await existingBrowser(userId);
  sessions.delete(userId);
  await session?.close(reason);
}
/** Closes the browser and deletes its profile (cookies, sign-ins, history and cache). Downloads already saved are kept. */
export async function clearBrowserData(userId: string) {
  await closeBrowser(userId, "cleared");
  const folder = path.dirname(profileFor(userId));
  for (let attempt = 0; attempt < 10 && existsSync(folder); attempt++) {
    try { rmSync(folder, { recursive: true, force: true }); }
    catch { await new Promise(resolve => setTimeout(resolve, 500)); }
  }
  if (existsSync(folder)) throw new AppError(409, "The browser's data couldn't be deleted yet because Brave is still closing. Try again in a moment.");
}
/** Closes browsers nobody has watched or used for 10 minutes (unless a reply is using one). */
function sweep() {
  if (state.modelChatBrowserSweep) return;
  state.modelChatBrowserSweep = setInterval(() => {
    for (const [userId, starting] of sessions) {
      void starting.then(session => {
        if (!session.closed && !session.viewers && !session.reply && !session.acting && Date.now() - session.lastUsed > IDLE_MS) {
          sessions.delete(userId);
          void session.close("idle");
        }
      }).catch(() => undefined);
    }
  }, 60_000);
  state.modelChatBrowserSweep.unref?.();
}
