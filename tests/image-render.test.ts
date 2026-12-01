import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { decodeBmp, displayImage, displayableType, DISPLAY_MAX } from "../lib/image-render";
import { detectOutput, previewMatches } from "../lib/code-tool";

const pixels = async (png: Buffer) => {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)];
  return { info, at, data };
};
const solid = (r: number, g: number, b: number) => sharp({ create: { width: 8, height: 6, channels: 3, background: { r, g, b } } });
/** A bottom-up BMP with a BITMAPINFOHEADER, written by hand like Pillow does. */
function bmp(width: number, height: number, bits: number, rows: (x: number, y: number) => number[], palette: number[][] = []) {
  const stride = Math.ceil(width * bits / 32) * 4;
  const offset = 54 + palette.length * 4;
  const buffer = Buffer.alloc(offset + stride * height);
  buffer.write("BM", 0, "latin1");
  buffer.writeUInt32LE(buffer.length, 2); buffer.writeUInt32LE(offset, 10); buffer.writeUInt32LE(40, 14);
  buffer.writeInt32LE(width, 18); buffer.writeInt32LE(height, 22); buffer.writeUInt16LE(1, 26); buffer.writeUInt16LE(bits, 28);
  buffer.writeUInt32LE(palette.length, 46);
  palette.forEach(([r, g, b], index) => { buffer[54 + index * 4] = b; buffer[55 + index * 4] = g; buffer[56 + index * 4] = r; });
  for (let y = 0; y < height; y++) {
    const row = offset + (height - 1 - y) * stride;
    for (let x = 0; x < width; x++) {
      const value = rows(x, y);
      if (bits === 24) { buffer[row + x * 3] = value[2]; buffer[row + x * 3 + 1] = value[1]; buffer[row + x * 3 + 2] = value[0]; }
      else if (bits === 8) buffer[row + x] = value[0];
      else if (bits === 1 && value[0]) buffer[row + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return buffer;
}

test("generated images are recognised by their bytes, and only real ones of each type are shown", async () => {
  const png = await solid(10, 20, 30).png().toBuffer();
  const tiff = await solid(10, 20, 30).tiff().toBuffer();
  const avif = await solid(10, 20, 30).avif().toBuffer();
  const svg = Buffer.from('<?xml version="1.0"?>\n<!-- a drawing -->\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
  assert.equal(displayableType(png), "image/png");
  assert.equal(displayableType(tiff), "image/tiff");
  assert.equal(displayableType(avif), "image/avif");
  assert.equal(displayableType(svg, "image/svg+xml"), "image/svg+xml");
  assert.equal(displayableType(Buffer.from("<html><body>not svg</body></html>"), "image/svg+xml"), null);
  assert.equal(displayableType(Buffer.from("BMx"), "image/png"), null, "BM alone is only a BMP when one is expected");
  // The runner's stored type comes from the bytes (and, for SVG, BMP and ICO, the extension).
  assert.deepEqual(detectOutput("scan.tif", tiff), { extension: "tif", mimeType: "image/tiff" });
  assert.deepEqual(detectOutput("photo.avif", avif), { extension: "avif", mimeType: "image/avif" });
  assert.deepEqual(detectOutput("old.bmp", bmp(2, 2, 24, () => [1, 2, 3])), { extension: "bmp", mimeType: "image/bmp" });
  assert.deepEqual(detectOutput("notes.txt", Buffer.from("BM is a band")), { extension: "txt", mimeType: "text/plain" });
  assert.deepEqual(detectOutput("icon.ico", Buffer.from([0, 0, 1, 0, 1, 0])), { extension: "ico", mimeType: "image/x-icon" });
  assert.deepEqual(detectOutput("photo.heic", Buffer.from("\0\0\0\x18ftypheic\0\0\0\0", "latin1")), { extension: "heic", mimeType: "image/heic" });
  assert.deepEqual(detectOutput("clip.mp4", Buffer.from("\0\0\0\x18ftypisom\0\0\0\0", "latin1")), { extension: "mp4", mimeType: "video/mp4" });
  assert.deepEqual(detectOutput("logo.svg", svg), { extension: "svg", mimeType: "image/svg+xml" });
  assert.equal(previewMatches("image/png", png.subarray(0, 16)), true);
  assert.equal(previewMatches("image/png", Buffer.from("not a png at all")), false);
  assert.equal(previewMatches("image/heic", Buffer.from("\0\0\0\x18ftypheic", "latin1")), false, "HEIC can't be drawn here");
});

test("SVG, TIFF, AVIF and BMP are drawn as bounded PNGs; native formats pass through unchanged; others are refused", async () => {
  const png = await solid(200, 10, 10).png().toBuffer();
  assert.equal((await displayImage(png, "")).bytes, png, "PNG/JPEG/GIF/WebP are sent as they are");
  const drawn = await displayImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#00ff00"/></svg>'), "image/svg+xml");
  assert.equal(drawn.type, "image/png");
  const shown = await pixels(drawn.bytes);
  assert.deepEqual([shown.info.width, shown.info.height], [160, 80], "small drawings are drawn larger (up to 4×) to stay sharp");
  assert.deepEqual(shown.at(10, 10).slice(0, 3), [0, 255, 0]);
  const huge = await pixels((await displayImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100000" height="50000"><rect width="100000" height="50000" fill="#00f"/></svg>'), "image/svg+xml")).bytes);
  assert.ok(huge.info.width <= DISPLAY_MAX && huge.info.height <= DISPLAY_MAX, "huge drawings are bounded");
  for (const [type, input] of [["tiff", await solid(1, 2, 250).tiff().toBuffer()], ["avif", await solid(1, 2, 250).avif({ lossless: true }).toBuffer()]] as const) {
    const out = await displayImage(input, "", `test-${type}`);
    assert.equal(out.type, "image/png", type);
    const [r, g, b] = (await pixels(out.bytes)).at(2, 2);
    assert.ok(r < 20 && g < 20 && b > 230, `${type} colours survive`);
  }
  const bmp24 = bmp(3, 2, 24, (x, y) => y === 0 ? [255, 0, 0] : [0, 0, 255]);
  const decoded = decodeBmp(bmp24);
  assert.deepEqual([decoded.width, decoded.height, ...decoded.data.subarray(0, 4), ...decoded.data.subarray(12, 16)], [3, 2, 255, 0, 0, 255, 0, 0, 255, 255], "rows are flipped the right way up");
  const paletted = await pixels((await displayImage(bmp(4, 1, 8, x => [x % 2], [[255, 255, 0], [0, 128, 0]]), "image/bmp")).bytes);
  assert.deepEqual([paletted.at(0, 0).slice(0, 3), paletted.at(1, 0).slice(0, 3)], [[255, 255, 0], [0, 128, 0]]);
  const mono = decodeBmp(bmp(10, 1, 1, x => [x === 9 ? 1 : 0], [[0, 0, 0], [255, 255, 255]]));
  assert.deepEqual([mono.data[0], mono.data[36]], [0, 255]);
  await assert.rejects(displayImage(Buffer.from("plain text"), "image/svg+xml"), /can't be shown here/);
  await assert.rejects(displayImage(Buffer.from("\0\0\0\x18ftypheic\0\0\0\0", "latin1"), "image/heic"), /can't be shown here/);
  await assert.rejects(displayImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect'), "image/svg+xml"), /can't be shown here/, "broken SVG");
  const truncated = bmp24.subarray(0, 60);
  await assert.rejects(displayImage(truncated, "image/bmp"), /can't be shown/);
});

test("an SVG can't pull anything from outside itself: no local files and no web addresses", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "mc-svg-"));
  try {
    const red = path.join(directory, "red.png");
    writeFileSync(red, await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer());
    const fileUrl = `file:///${red.replace(/\\/g, "/").replace(/^\//, "")}`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="64" height="64">
      <rect width="64" height="64" fill="#fff"/>
      <image href="${fileUrl}" width="64" height="64"/>
      <image xlink:href="${red}" width="64" height="64"/>
      <image href="red.png" width="64" height="64"/>
      <image href="http://127.0.0.1:3210/api/health" width="64" height="64"/>
      <script>document.title = "ran"</script>
    </svg>`;
    const shown = await pixels((await displayImage(Buffer.from(svg), "image/svg+xml")).bytes);
    for (let index = 0; index < shown.data.length; index += 4) assert.notDeepEqual([...shown.data.subarray(index, index + 3)], [255, 0, 0], "no pixel comes from the outside file");
    // A picture embedded in the SVG itself (data: URL) is drawn.
    const embedded = `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><image href="data:image/png;base64,${(await solid(0, 0, 255).png().toBuffer()).toString("base64")}" width="8" height="8"/></svg>`;
    assert.deepEqual((await pixels((await displayImage(Buffer.from(embedded), "image/svg+xml")).bytes)).at(4, 4).slice(0, 3), [0, 0, 255]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
