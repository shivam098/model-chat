import sharp from "sharp";
import { AppError } from "./errors";

// Generated images are shown in the chat. PNG, JPEG, GIF and WebP go to the browser as they are. SVG, BMP, TIFF and AVIF are
// drawn here as a PNG for display only (the original stays the download): an SVG never runs scripts or loads anything outside
// itself in the chat, and the other formats show in every browser. Formats this can't draw (HEIC, ICO and others) get a
// placeholder with a download in the chat.
export const NATIVE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const RENDERED_IMAGE_TYPES = new Set(["image/svg+xml", "image/bmp", "image/tiff", "image/avif"]);
/** The longest side of a drawn image, enough for a full-screen view. */
export const DISPLAY_MAX = 2048;
/** Largest file this draws (larger ones are offered as downloads). */
export const RENDER_MAX_BYTES = 40 * 1024 * 1024;
const SVG_MAX_BYTES = 8 * 1024 * 1024;
const PIXEL_LIMIT = 80_000_000;

const isSvgText = (bytes: Buffer) => /^(\uFEFF)?\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(bytes.subarray(0, 4096).toString("utf8"));

/** The display type of image bytes, from their content (and, for SVG and BMP, the expected type); null when it isn't one this shows. */
export function displayableType(bytes: Buffer, expected?: string): string | null {
  const head = bytes.subarray(0, 16);
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(head.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (["II*\0", "MM\0*"].includes(head.subarray(0, 4).toString("latin1"))) return "image/tiff";
  if (head.subarray(4, 8).toString("latin1") === "ftyp" && ["avif", "avis"].includes(head.subarray(8, 12).toString("latin1"))) return "image/avif";
  if (expected === "image/bmp" && head.subarray(0, 2).toString("latin1") === "BM") return "image/bmp";
  if (expected === "image/svg+xml" && isSvgText(bytes)) return "image/svg+xml";
  return null;
}

/** Draws a BMP (uncompressed 1/4/8/16/24/32-bit, as Pillow and most tools write) as RGBA pixels. */
export function decodeBmp(bytes: Buffer): { data: Buffer; width: number; height: number } {
  const bad = () => new AppError(415, "This BMP image uses a format that can't be shown here. Download it instead.");
  if (bytes.length < 54 || bytes.toString("latin1", 0, 2) !== "BM") throw bad();
  const offset = bytes.readUInt32LE(10);
  const header = bytes.readUInt32LE(14);
  if (header < 40) throw bad();
  const width = bytes.readInt32LE(18);
  const rawHeight = bytes.readInt32LE(22);
  const height = Math.abs(rawHeight);
  const bits = bytes.readUInt16LE(28);
  const compression = bytes.readUInt32LE(30);
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384 || width * height > PIXEL_LIMIT) throw bad();
  if (!(compression === 0 || (compression === 3 && (bits === 16 || bits === 32)))) throw bad();
  if (![1, 4, 8, 16, 24, 32].includes(bits)) throw bad();
  const stride = Math.ceil(width * bits / 32) * 4;
  if (offset + stride * height > bytes.length) throw bad();
  let masks = bits === 16 ? [0x7c00, 0x03e0, 0x001f, 0] : [0x00ff0000, 0x0000ff00, 0x000000ff, 0];
  if (compression === 3) masks = [bytes.readUInt32LE(54), bytes.readUInt32LE(58), bytes.readUInt32LE(62), header >= 56 ? bytes.readUInt32LE(66) : 0];
  const channel = (value: number, mask: number) => {
    if (!mask) return 255;
    let shift = 0;
    while (!((mask >>> shift) & 1)) shift++;
    const max = mask >>> shift;
    return Math.round((((value & mask) >>> shift) / max) * 255);
  };
  const colours = bits <= 8 ? Math.min(bytes.readUInt32LE(46) || 1 << bits, 1 << bits) : 0;
  const palette = 14 + header;
  if (palette + colours * 4 > offset) throw bad();
  const data = Buffer.alloc(width * height * 4);
  // Only 32-bit images with an alpha mask carry transparency; others are opaque.
  const hasAlpha = bits === 32 && masks[3] !== 0;
  for (let y = 0; y < height; y++) {
    const row = offset + (rawHeight > 0 ? height - 1 - y : y) * stride;
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4;
      let r: number, g: number, b: number, a = 255;
      if (bits <= 8) {
        const perByte = 8 / bits;
        const byte = bytes[row + Math.floor(x / perByte)];
        const index = (byte >> (8 - bits * (x % perByte + 1))) & ((1 << bits) - 1);
        if (index >= colours) throw bad();
        b = bytes[palette + index * 4]; g = bytes[palette + index * 4 + 1]; r = bytes[palette + index * 4 + 2];
      } else if (bits === 24) {
        b = bytes[row + x * 3]; g = bytes[row + x * 3 + 1]; r = bytes[row + x * 3 + 2];
      } else {
        const value = bits === 16 ? bytes.readUInt16LE(row + x * 2) : bytes.readUInt32LE(row + x * 4);
        r = channel(value, masks[0]); g = channel(value, masks[1]); b = channel(value, masks[2]);
        if (hasAlpha) a = channel(value, masks[3]);
      }
      data[out] = r; data[out + 1] = g; data[out + 2] = b; data[out + 3] = a;
    }
  }
  return { data, width, height };
}

const cache = new Map<string, { bytes: Buffer; type: string }>();
let cachedBytes = 0;
const CACHE_BYTES = 96 * 1024 * 1024;
function remember(key: string, value: { bytes: Buffer; type: string }) {
  if (value.bytes.length > CACHE_BYTES / 4) return value;
  cache.delete(key);
  cache.set(key, value);
  cachedBytes += value.bytes.length;
  for (const [old, entry] of cache) {
    if (cachedBytes <= CACHE_BYTES) break;
    cache.delete(old);
    cachedBytes -= entry.bytes.length;
  }
  return value;
}

/**
 * The bytes to show for an image: native formats unchanged, others drawn as a PNG no larger than DISPLAY_MAX on its longest side.
 * `key` identifies this exact file version for the small in-memory cache. Throws a 415 AppError when it can't be shown.
 */
export async function displayImage(bytes: Buffer, expected: string, key?: string): Promise<{ bytes: Buffer; type: string }> {
  const unavailable = (detail = "") => new AppError(415, `This image can't be shown here${detail}. Download it instead.`);
  const type = displayableType(bytes, expected);
  if (!type) throw unavailable();
  if (NATIVE_IMAGE_TYPES.has(type)) return { bytes, type };
  if (bytes.length > RENDER_MAX_BYTES || (type === "image/svg+xml" && bytes.length > SVG_MAX_BYTES)) throw unavailable(" because it's too large");
  const hit = key ? cache.get(key) : undefined;
  if (hit) { cache.delete(key!); cache.set(key!, hit); return hit; }
  const fit = { width: DISPLAY_MAX, height: DISPLAY_MAX, fit: "inside" as const, withoutEnlargement: true };
  try {
    let image: ReturnType<typeof sharp>;
    if (type === "image/svg+xml") {
      // From a buffer there is no base location, so the renderer refuses every reference outside the SVG (files and URLs);
      // only data: images inside it are drawn. Small drawings are drawn larger so they stay sharp full screen.
      // Reading an SVG's size draws nothing, so the pixel limit applies only to the drawing below, at the chosen density.
      const meta = await sharp(bytes, { limitInputPixels: false }).metadata();
      const longest = Math.max(meta.width || 0, meta.height || 0) || 512;
      const density = Math.min(4 * 72, Math.max(1, (DISPLAY_MAX / longest) * 72));
      image = sharp(bytes, { density, limitInputPixels: PIXEL_LIMIT });
    } else if (type === "image/bmp") {
      const decoded = decodeBmp(bytes);
      image = sharp(decoded.data, { raw: { width: decoded.width, height: decoded.height, channels: 4 }, limitInputPixels: PIXEL_LIMIT });
    } else image = sharp(bytes, { limitInputPixels: PIXEL_LIMIT, pages: 1 }).rotate();
    const output = await image.resize(fit).png({ compressionLevel: 6 }).timeout({ seconds: 20 }).toBuffer();
    const value = { bytes: output, type: "image/png" };
    return key ? remember(key, value) : value;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw unavailable();
  }
}
