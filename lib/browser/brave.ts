import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Finds Brave, the only browser Model Chat drives: MODEL_CHAT_BRAVE_PATH, then the Windows App Paths registration, then the
 * standard install locations. Never falls back to Edge or Chrome (Edge here signs in to the owner's work account by policy).
 */
const state = globalThis as typeof globalThis & { modelChatBrave?: { path: string | null; at: number } };
function appPath() {
  for (const hive of ["HKLM", "HKCU"]) {
    const result = spawnSync("reg.exe", ["query", `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\brave.exe`, "/ve"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    const match = /REG_(?:EXPAND_)?SZ\s+(.+\.exe)/i.exec(result.stdout || "");
    if (match) return match[1].trim().replace(/^"|"$/g, "").replace(/%([^%]+)%/g, (_, name: string) => process.env[name] ?? "");
  }
  return null;
}
export function findBrave(): string | null {
  const cached = state.modelChatBrave;
  if (cached && Date.now() - cached.at < 60_000) return cached.path;
  const candidates = [
    process.env.MODEL_CHAT_BRAVE_PATH,
    ...(process.platform === "win32" ? [
      appPath(),
      path.join(process.env.ProgramFiles || "C:\\Program Files", "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    ] : process.platform === "darwin" ? [
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      process.env.HOME && path.join(process.env.HOME, "Applications", "Brave Browser.app", "Contents", "MacOS", "Brave Browser"),
    ] : ["/usr/bin/brave-browser", "/usr/bin/brave", "/opt/brave.com/brave/brave"]),
  ];
  const found = candidates.find((candidate): candidate is string => Boolean(candidate) && existsSync(candidate!)) ?? null;
  state.modelChatBrave = { path: found, at: Date.now() };
  return found;
}
export const INSTALL_BRAVE = "Install Brave to use the browser. Model Chat drives only Brave (brave.com/download), with its own profile for each account; it never uses your own Brave profile, Edge or Chrome.";
