import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Recordings for Chromium's fake microphone (`--use-file-for-fake-audio-capture=<wav>%noloop`), made from the voice fixtures. */
export const voiceFixtures = path.resolve("tests", "fixtures", "voice");

/**
 * 16 kHz mono 16-bit PCM of a fixture WAV at an ordinary speaking level (peak about −4 dBFS; the FLEURS English clip was recorded at
 * about −65 dBFS), optionally only its first `seconds` (the speech without the silence after it).
 */
export function pcmOf(file: string, seconds?: number) {
  const bytes = readFileSync(path.isAbsolute(file) ? file : path.join(voiceFixtures, file));
  const data = bytes.subarray(bytes.indexOf("data") + 8);
  let samples = new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length - (data.length % 2)));
  if (seconds !== undefined) samples = samples.subarray(0, Math.round(seconds * 16_000));
  let peak = 1;
  for (const value of samples) peak = Math.max(peak, Math.abs(value));
  const gain = 0.6 * 32_767 / peak;
  return Buffer.from(Int16Array.from(samples, value => Math.round(value * gain)).buffer);
}
export const silence = (seconds: number) => Buffer.alloc(Math.round(seconds * 16_000) * 2);
/** Writes the parts as a WAV in `folder`, after a second of silence (capture starts a moment after the tap). */
export function wav(folder: string, name: string, parts: Buffer[]) {
  const data = Buffer.concat([silence(1), ...parts]);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + data.length, 4); header.write("WAVE", 8); header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(data.length, 40);
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${name}.wav`);
  writeFileSync(file, Buffer.concat([header, data]));
  return file;
}
