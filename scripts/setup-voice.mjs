import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import env from "@next/env";
import { runtimeEnvironment } from "../lib/runtime-env.mjs";

env.loadEnvConfig(process.cwd());
const args = process.argv.slice(2);
const value = (flag, fallback) => {
  const index = args.indexOf(flag);
  if (index >= 0 && !args[index + 1]) throw new Error(`Missing value for ${flag}.`);
  return index >= 0 ? args[index + 1] : fallback;
};
const data = path.resolve(process.env.MODEL_CHAT_DATA_DIR || ".local");
const venvPython = path.join(data, "voice-venv", process.platform === "win32" ? "Scripts\\python.exe" : "bin/python");
const python = path.resolve(value("--python", process.env.MODEL_CHAT_VOICE_PYTHON || venvPython));
const sttModel = value("--stt-model", process.env.MODEL_CHAT_VOICE_STT_MODEL || "large-v3-turbo");
const sttThreads = Number(value("--stt-threads", "8"));
// 8 threads speak the first, latency-critical piece of a reply about 25 % faster than 4 (measured: 0.59 s vs 0.74 s for four Hindi words).
const ttsThreads = Number(value("--tts-threads", "8"));
const ttsDir = path.join(data, "voice-models", "kokoro");

// Kokoro-82M v1.0 (Apache-2.0 weights) as published with kokoro-onnx; hashes pin the exact files that were benchmarked.
const RELEASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0";
const KOKORO_FILES = [
  { name: "kokoro-v1.0.onnx", size: 325532387, sha256: "7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5" },
  { name: "voices-v1.0.bin", size: 28214398, sha256: "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d" },
];
// Each persona speaks English with a Kokoro English voice and Hindi/Hinglish with a Kokoro Hindi voice.
const VOICES = [
  { id: "female-1", name: "Female 1", gender: "female", languages: ["en", "hi"], en: "af_heart", hi: "hf_alpha" },
  { id: "female-2", name: "Female 2", gender: "female", languages: ["en", "hi"], en: "af_bella", hi: "hf_beta" },
  { id: "male-1", name: "Male 1", gender: "male", languages: ["en", "hi"], en: "am_michael", hi: "hm_omega" },
  { id: "male-2", name: "Male 2", gender: "male", languages: ["en", "hi"], en: "am_fenrir", hi: "hm_psi" },
];

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function download() {
  mkdirSync(ttsDir, { recursive: true, mode: 0o700 });
  for (const file of KOKORO_FILES) {
    const target = path.join(ttsDir, file.name);
    if (existsSync(target) && statSync(target).size === file.size && await sha256(target) === file.sha256) {
      console.log(`${file.name} is already present and verified.`);
      continue;
    }
    console.log(`Downloading ${file.name} (${Math.round(file.size / 2 ** 20)} MB) from the kokoro-onnx GitHub release...`);
    const response = await fetch(`${RELEASE}/${file.name}`, { redirect: "follow" });
    if (!response.ok || !response.body) throw new Error(`Download of ${file.name} failed with HTTP ${response.status}.`);
    const partial = `${target}.part`;
    const hash = createHash("sha256");
    const tap = new Transform({ transform(chunk, _encoding, callback) { hash.update(chunk); callback(null, chunk); } });
    await pipeline(Readable.fromWeb(response.body), tap, createWriteStream(partial, { mode: 0o600 }));
    if (hash.digest("hex") !== file.sha256) {
      rmSync(partial, { force: true });
      throw new Error(`${file.name} did not match its pinned SHA-256; the download was discarded.`);
    }
    renameSync(partial, target);
  }
}

if (args.includes("--download")) await download();
if (!existsSync(python)) {
  throw new Error([
    `The voice Python was not found at ${python}. Create the app-local environment first:`,
    `  py -3.12 -m venv --system-site-packages "${path.join(data, "voice-venv")}"`,
    `  "${venvPython}" -m pip install -r requirements-voice.txt`,
    "  npm run setup:voice -- --download",
  ].join("\n"));
}
const result = spawnSync(python, [path.resolve("scripts", "voice-worker.py"), "--probe", "--stt-model", sttModel, "--tts-dir", ttsDir], {
  env: { ...runtimeEnvironment(), HF_HUB_OFFLINE: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1", PYTHONIOENCODING: "utf-8" },
  encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true,
});
if (result.error) throw new Error(`Could not start Python: ${result.error.message}`);
let probe;
try { probe = JSON.parse(result.stdout.trim().split("\n").pop()); } catch { throw new Error(`Python did not return a valid voice probe. Install requirements-voice.txt into ${path.join(data, "voice-venv")} and rerun setup:voice.\n${result.stderr}`); }
if (result.status !== 0 || !probe.ok) throw new Error(probe.error || "The local speech packages or models were not found.");
mkdirSync(data, { recursive: true, mode: 0o700 });
writeFileSync(path.join(data, "voice-config.json"), JSON.stringify({
  python: probe.python,
  stt: { ...probe.stt, workers: 2, threads: sttThreads, beamSize: 1, window: "trim", padSeconds: 1.0, dualDecodeSeconds: 2.5 },
  tts: { ...probe.tts, workers: 2, threads: ttsThreads, defaultVoice: VOICES[0].id, voices: VOICES },
  versions: probe.versions,
}, null, 2), { mode: 0o600 });
console.log(`Local voice configured: Whisper ${probe.stt.modelName} (int8, ${sttThreads} threads) and Kokoro (${ttsThreads} threads), on CPU.`);
console.log(`Python: ${probe.python}`);
console.log(args.includes("--download") ? "Kokoro model files are present and match their pinned SHA-256." : "No download was performed. Configuration is stored privately in .local/voice-config.json.");
