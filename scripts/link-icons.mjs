// Draws the icons for the installable shareable-link page (link-page/) from Model Chat's leaf mark.
// Run with: node scripts/link-icons.mjs (the PNGs are committed; rerun only when the mark changes).
import { writeFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";

const LEAF = '<path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z"/><path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12"/>';
const GREEN = "#8fc79c";
const INK = "#0c1a10";
/** A 512-pixel drawing: `corner` rounds the tile (0 = full bleed); `leaf` is the mark's width in pixels, centred. */
const drawing = (corner, leaf) => {
  const scale = leaf / 24;
  const offset = (512 - leaf) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="${corner}" fill="${GREEN}"/>
  <g transform="translate(${offset} ${offset + leaf * 0.02}) scale(${scale})" fill="none" stroke="${INK}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${LEAF}</g>
</svg>`;
};
const out = path.resolve("link-page");
const icons = [
  // Regular icons: a rounded tile, as in the app's header.
  ["icon-192.png", drawing(112, 300), 192],
  ["icon-512.png", drawing(112, 300), 512],
  // Maskable icons fill the square; Android crops them to its own shape, so the mark stays inside the central safe zone.
  ["icon-maskable-192.png", drawing(0, 232), 192],
  ["icon-maskable-512.png", drawing(0, 232), 512],
  // iOS rounds the corners itself and doesn't allow transparency.
  ["apple-touch-icon.png", drawing(0, 280), 180],
];
for (const [name, svg, size] of icons) {
  // Full-bleed icons have no transparent corners, so they are saved without an alpha channel (iOS requires that).
  const image = sharp(Buffer.from(svg)).resize(size, size);
  const png = await (svg.includes('rx="0"') ? image.flatten({ background: GREEN }) : image).png({ compressionLevel: 9 }).toBuffer();
  writeFileSync(path.join(out, name), png);
  console.log(`${name} ${size}×${size} ${png.length} bytes`);
}
