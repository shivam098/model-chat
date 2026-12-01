import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PermissionRequest } from "@github/copilot-sdk";
import { Store } from "../lib/store";
import { AccessService } from "../lib/access";
import { dataDirectory } from "../lib/config";
import { applyDecision, emptyAllowances, gate } from "../lib/coding/policy";
import { classifyPath, createProject, mentionsBlocked, validateProjectPath } from "../lib/coding/paths";
import { projectImage, screenshot } from "../lib/coding/routes";
import { codingStatus, requireCoding } from "../lib/coding/access";
import { codingEnvironment, imagesSince, verifyCodingTools } from "../lib/coding/agent";

// macOS temp folders resolve under /private, which projects may not use.
const scratch = () => mkdtempSync(path.join(process.platform === "darwin" ? os.homedir() : os.tmpdir(), "model-chat-coding-test-"));
const shell = (command: string, extra: Partial<Record<string, unknown>> = {}) => ({
  kind: "shell", fullCommandText: command, intention: "test", commands: [{ identifier: command.split(" ")[0], readOnly: false }],
  possiblePaths: [], possibleUrls: [], hasWriteFileRedirection: false, canOfferSessionApproval: true, ...extra,
}) as unknown as PermissionRequest;

test("coding approvals: commands ask first, session approvals stay in the app and blocked locations are refused", () => {
  const project = scratch();
  try {
    const allowances = emptyAllowances();
    const first = gate(shell("npm test"), project, allowances);
    assert.equal(first.action, "ask");
    if (first.action !== "ask") return;
    assert.equal(first.card.sessionScope, "npm commands in this project");
    // The runtime only ever gets one-time approvals, so every later request still reaches this policy.
    assert.equal(applyDecision(first.card, "session", allowances).kind, "approve-once");
    assert.equal(gate(shell("npm run build"), project, allowances).action, "approve");
    assert.equal(gate(shell("node server.js"), project, allowances).action, "ask", "A different command still asks");
    assert.equal(gate(shell("npm run x", { possiblePaths: [path.join(os.homedir(), "elsewhere")] }), project, allowances).action, "ask", "Paths outside the project always ask");
    assert.equal(gate(shell("npm run x", { requestSandboxBypass: true }), project, allowances).action, "ask");
    assert.deepEqual(applyDecision(first.card, "deny", allowances).kind, "reject");

    for (const command of ["type .env", "Get-Content $env:USERPROFILE\\.ssh\\id_ed25519", "echo $env:COPILOT_SDK_AUTH_TOKEN", "gh auth token", `type "${path.join(dataDirectory, "model-chat.db")}"`, "cat ~/.git-credentials"]) {
      assert.equal(mentionsBlocked(command), true, command);
      assert.equal(gate(shell(command), project, allowances).action, "reject", command);
    }
    assert.equal(mentionsBlocked("node -e \"console.log(1)\" && copy .env.example .env.sample"), false);
    for (const command of ["Start-Process node server.js", "start node server.js", "nohup npm run dev &", "npm run dev &", "$job = Start-Job { node x }", "setsid node x"]) {
      assert.equal(gate(shell(command), project, allowances).action, "reject", command);
    }
    for (const command of ["npm start", "npm run start", "Start-Sleep -Seconds 2; node test.js", "npm install && npm test", "node server.js"]) {
      assert.notEqual(gate(shell(command), project, allowances).action, "reject", command);
    }

    const write = (fileName: string) => ({ kind: "write", fileName, diff: "+x", intention: "edit", canOfferSessionApproval: true }) as unknown as PermissionRequest;
    const edit = gate(write(path.join(project, "src", "app.ts")), project, allowances);
    assert.equal(edit.action, "ask");
    if (edit.action === "ask") applyDecision(edit.card, "session", allowances);
    assert.equal(gate(write(path.join(project, "src", "other.ts")), project, allowances).action, "approve");
    assert.equal(gate(write(path.join(project, ".env")), project, allowances).action, "reject");
    assert.equal(gate(write(path.join(project, "..", "outside.txt")), project, allowances).action, "ask", "Writes outside the project still ask after a session approval");
    assert.equal(gate(write(path.join(dataDirectory, "x.txt")), project, allowances).action, "reject");

    const read = (file: string) => ({ kind: "read", path: file, intention: "read" }) as unknown as PermissionRequest;
    assert.equal(gate(read(path.join(project, "README.md")), project, allowances).action, "approve");
    assert.equal(gate(read(path.join(os.homedir(), "notes.txt")), project, allowances).action, "ask");
    assert.equal(gate(read(path.join(os.homedir(), ".ssh", "id_rsa")), project, allowances).action, "reject");
    assert.equal(gate({ kind: "mcp", toolName: "x" } as unknown as PermissionRequest, project, allowances).action, "reject");
    assert.equal(classifyPath("..\\..\\x", project), "outside");
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("project folders exclude the app, its data, credentials and whole drives", () => {
  const project = scratch();
  try {
    assert.ok(validateProjectPath(project));
    mkdirSync(path.join(project, "inner"));
    assert.ok(validateProjectPath(path.join(project, "inner")));
    for (const bad of [process.cwd(), path.join(process.cwd(), "components"), dataDirectory, os.homedir(), path.parse(process.cwd()).root, path.join(os.homedir(), ".ssh"), "relative\\folder", path.join(project, "missing")]) {
      assert.throws(() => validateProjectPath(bad), Error, bad);
    }
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("iOS template projects get a valid app name, tests and ios.sh; screenshots and project images are shown only as real images from the project", async () => {
  const root = scratch();
  const saved = process.env.MODEL_CHAT_PROJECTS_DIR;
  process.env.MODEL_CHAT_PROJECTS_DIR = root;
  try {
    const project = createProject("my notes", "ios");
    const spec = readFileSync(path.join(project, "project.yml"), "utf8");
    assert.match(spec, /^name: MyNotesApp$/m);
    assert.match(spec, /PRODUCT_BUNDLE_IDENTIFIER: local\.modelchat\.mynotesapp$/m);
    assert.ok(existsSync(path.join(project, "Sources", "MyNotesApp.swift")));
    assert.match(readFileSync(path.join(project, "Tests", "CounterTests.swift"), "utf8"), /@testable import MyNotesApp/);
    assert.match(readFileSync(path.join(project, "ios.sh"), "utf8"), /^APP=MyNotesApp$/m);
    if (process.platform !== "win32") assert.ok(statSync(path.join(project, "ios.sh")).mode & 0o100, "ios.sh is executable");
    assert.match(readFileSync(path.join(createProject("2048 game", "ios"), "project.yml"), "utf8"), /^name: My2048GameApp$/m);
    assert.deepEqual(readdirSync(createProject("plain", "empty")), []);

    const shots = path.join(project, ".modelchat", "screenshots");
    mkdirSync(shots, { recursive: true });
    writeFileSync(path.join(shots, "sim.png"), Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
    writeFileSync(path.join(shots, "fake.png"), "not an image");
    writeFileSync(path.join(shots, "notes.txt"), "text");
    // Images a command made anywhere in the project are found, except in dependency and hidden folders.
    mkdirSync(path.join(project, "out", "charts"), { recursive: true });
    writeFileSync(path.join(project, "out", "charts", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#2a7"/></svg>');
    for (const folder of ["node_modules", ".git"]) { mkdirSync(path.join(project, folder), { recursive: true }); writeFileSync(path.join(project, folder, "hidden.png"), Buffer.from("89504e470d0a1a0a", "hex")); }
    assert.deepEqual(imagesSince(project, Date.now() - 60_000).sort(), [".modelchat/screenshots/fake.png", ".modelchat/screenshots/sim.png", "out/charts/logo.svg"]);
    assert.deepEqual(imagesSince(project, Date.now() + 60_000), [], "Only images saved during the command are attached");
    const served = screenshot(project, "sim.png");
    assert.equal(served.headers.get("content-type"), "image/png");
    assert.equal(served.headers.get("content-security-policy"), "default-src 'none'");
    assert.throws(() => screenshot(project, "fake.png"), /isn't a PNG/);
    for (const name of ["../project.yml", "..\\project.yml", "notes.txt", "missing.png", ".modelchat"]) assert.throws(() => screenshot(project, name), /not found/, name);
    // Project images: shown as an image (an SVG drawn as a PNG), downloaded as the original, and nothing outside the project or not an image.
    const svg = await projectImage(project, "out/charts/logo.svg", false);
    assert.equal(svg.headers.get("content-type"), "image/png");
    assert.equal(svg.headers.get("content-security-policy"), "default-src 'none'");
    assert.deepEqual([...Buffer.from(await svg.arrayBuffer()).subarray(1, 4)], [...Buffer.from("PNG")]);
    const original = await projectImage(project, "out/charts/logo.svg", true);
    assert.match(original.headers.get("content-disposition")!, /^attachment; filename\*=UTF-8''logo\.svg$/);
    assert.match(Buffer.from(await original.arrayBuffer()).toString("utf8"), /^<svg /);
    await assert.rejects(projectImage(project, ".modelchat/screenshots/fake.png", false), /can't be shown here/);
    for (const name of ["../outside.png", "..\\outside.png", path.join(project, "out", "charts", "logo.svg"), "project.yml", "out/charts/missing.png", "ios.sh"]) await assert.rejects(projectImage(project, name, false), /not found/, name);
  } finally {
    if (saved === undefined) delete process.env.MODEL_CHAT_PROJECTS_DIR; else process.env.MODEL_CHAT_PROJECTS_DIR = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("coding access: superuser only, never while acting, and local-only without remote coding turned on", () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE user(id TEXT PRIMARY KEY,name TEXT,email TEXT,appRole TEXT DEFAULT 'user');
    CREATE TABLE session(id TEXT PRIMARY KEY,userId TEXT REFERENCES user(id) ON DELETE CASCADE,expiresAt TEXT);
    INSERT INTO user VALUES ('admin','Admin','admin@example.test','superuser'),('alice','Alice','alice@example.test','user');`);
  for (const [id, user] of [["admin-session", "admin"], ["alice-session", "alice"]]) db.prepare("INSERT INTO session VALUES (?,?,?)").run(id, user, new Date(Date.now() + 3600_000).toISOString());
  const access = new AccessService(new Store(db));
  const local = new Request("http://127.0.0.1:3210/api/code/status", { headers: { "x-model-chat-via": "local" } });
  try {
    const owner = access.resolve("admin", "admin-session");
    assert.equal(codingStatus(local, owner, access).available, true);
    const alice = access.resolve("alice", "alice-session");
    assert.equal(codingStatus(local, alice, access).available, false);
    assert.throws(() => requireCoding(local, alice, access, "code.projects"), /only to the superuser/);
    const acting = access.start(owner, "alice");
    assert.equal(codingStatus(local, acting, access).available, false);
    assert.throws(() => requireCoding(local, acting, access, "code.projects"), /never runs as another user/);
    const denied = db.prepare("SELECT action, outcome, reason FROM app_audit WHERE action='code.projects' ORDER BY id").all() as { outcome: string; reason: string }[];
    assert.deepEqual(denied.map(row => [row.outcome, row.reason]), [["denied", "not_superuser"], ["denied", "acting"]]);
  } finally { db.close(); }
});

test("coding shells never inherit tokens or the app's own settings, and the tool set is verified", () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { GH_TOKEN: "gho_example", COPILOT_SDK_AUTH_TOKEN: "x", BETTER_AUTH_SECRET: "s", MODEL_CHAT_COPILOT_LOGIN: "owner", MODEL_CHAT_COPILOT_TOKEN: "github_pat_example", OPENAI_API_KEY: "k", MY_SECRET: "v" });
    const environment = codingEnvironment();
    for (const name of ["GH_TOKEN", "COPILOT_SDK_AUTH_TOKEN", "BETTER_AUTH_SECRET", "MODEL_CHAT_COPILOT_LOGIN", "MODEL_CHAT_COPILOT_TOKEN", "OPENAI_API_KEY", "MY_SECRET"]) assert.equal(environment[name], undefined, name);
    assert.ok(environment.PATH || environment.Path, "Normal tools stay on PATH");
    assert.ok(environment.GH_CONFIG_DIR && !environment.GH_CONFIG_DIR.includes(path.join("AppData", "Roaming", "GitHub CLI")), "gh can't reach the owner's stored login");
    assert.equal(environment.GIT_TERMINAL_PROMPT, "0");
  } finally { process.env = saved; }
  const shellName = process.platform === "win32" ? "powershell" : "bash";
  assert.doesNotThrow(() => verifyCodingTools([{ name: shellName }, { name: "apply_patch" }, { name: "view" }]));
  assert.throws(() => verifyCodingTools([{ name: shellName }, { name: "apply_patch" }, { name: "task" }]), /coding tool set/);
  assert.throws(() => verifyCodingTools([{ name: shellName }, { name: "apply_patch" }, { name: "search", mcpServerName: "x" } as { name: string }]), /coding tool set/);
  assert.throws(() => verifyCodingTools([{ name: "view" }]), /coding tool set/);
});
