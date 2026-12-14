import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const assetsDir = resolve(__dirname, '..', 'assets');
mkdirSync(assetsDir, { recursive: true });

// Pure Node.js 256x256 RGBA PNG + ICO generator
// Exact Stremio-style rotated rounded diamond (two-tone yellow/gold) + white play triangle
const SIZE = 256;
const pixels = Buffer.alloc(SIZE * SIZE * 4);

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

function pointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const v0x = cx - ax;
  const v0y = cy - ay;
  const v1x = bx - ax;
  const v1y = by - ay;
  const v2x = px - ax;
  const v2y = py - ay;
  const dot00 = v0x * v0x + v0y * v0y;
  const dot01 = v0x * v1x + v0y * v1y;
  const dot02 = v0x * v2x + v0y * v2y;
  const dot11 = v1x * v1x + v1y * v1y;
  const dot12 = v1x * v2x + v1y * v2y;
  const invDenom = 1 / (dot00 * dot11 - dot01 * dot01);
  const u = (dot11 * dot02 - dot01 * dot12) * invDenom;
  const v = (dot00 * dot12 - dot01 * dot02) * invDenom;
  return u >= 0 && v >= 0 && u + v <= 1;
}

function roundedSquareSDF(x, y, halfSize, radius) {
  const dx = Math.abs(x) - (halfSize - radius);
  const dy = Math.abs(y) - (halfSize - radius);
  const outDist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inDist = Math.min(Math.max(dx, dy), 0);
  return outDist + inDist - radius;
}

const INV_SQRT2 = Math.SQRT1_2;

// Evaluate a single subpixel at (sx, sy) centered around (0, 0)
function samplePixel(cx, cy) {
  // Rotate 45 degrees to form the Stremio diamond
  const rx = (cx + cy) * INV_SQRT2;
  const ry = (-cx + cy) * INV_SQRT2;

  // Rounded diamond (halfSize=86 -> diagonal extent ~121px inside 128px half-canvas)
  const sdf = roundedSquareSDF(rx, ry, 86, 16);
  if (sdf > 0.5) {
    return [0, 0, 0, 0];
  }

  // Two-tone horizontal split matching Stremio's logo (brighter top half, deeper gold bottom half)
  const isTopHalf = cy < 0;
  let r, g, b;

  if (isTopHalf) {
    // Bright golden yellow top half (#FDE047 -> #FACC15)
    const t = clamp((cy + 118) / 118, 0, 1);
    r = mix(253, 245, t);
    g = mix(224, 198, t);
    b = mix(55, 18, t);
  } else {
    // Rich deep amber-gold bottom half (#EAB308 -> #CA8A04)
    const t = clamp(cy / 118, 0, 1);
    r = mix(232, 196, t);
    g = mix(168, 125, t);
    b = mix(10, 4, t);
  }

  // Subtle highlight bevel along the outer edge
  if (sdf > -3.5) {
    r = mix(r, 255, 0.16);
    g = mix(g, 248, 0.16);
    b = mix(b, 196, 0.16);
  }

  // Centered Stremio play triangle (slightly offset right for optical balance)
  const inPlay = pointInTriangle(cx, cy, -24, -42, -24, 42, 46, 0);

  // Subtle drop shadow directly under the play triangle for crisp contrast
  const inShadow = !inPlay && pointInTriangle(cx - 2, cy - 4, -24, -42, -24, 42, 46, 0);
  if (inShadow) {
    r *= 0.84;
    g *= 0.84;
    b *= 0.84;
  }

  if (inPlay) {
    r = 255;
    g = 255;
    b = 255;
  }

  const alpha = clamp(0.5 - sdf, 0, 1);
  return [r, g, b, alpha];
}

// 4x4 supersampling (16 samples/pixel) for razor-sharp diagonal & triangle edges
const SAMPLES = 4;
const INV_SAMPLES = 1 / SAMPLES;
const TOTAL_SAMPLES = SAMPLES * SAMPLES;

for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let aSum = 0;

    for (let sy = 0; sy < SAMPLES; sy++) {
      for (let sx = 0; sx < SAMPLES; sx++) {
        const cx = x + (sx + 0.5) * INV_SAMPLES - SIZE / 2;
        const cy = y + (sy + 0.5) * INV_SAMPLES - SIZE / 2;
        const [r, g, b, a] = samplePixel(cx, cy);
        rSum += r * a;
        gSum += g * a;
        bSum += b * a;
        aSum += a;
      }
    }

    const idx = (y * SIZE + x) * 4;
    if (aSum > 0) {
      pixels[idx] = Math.round(rSum / aSum);
      pixels[idx + 1] = Math.round(gSum / aSum);
      pixels[idx + 2] = Math.round(bSum / aSum);
      pixels[idx + 3] = Math.round((aSum / TOTAL_SAMPLES) * 255);
    } else {
      pixels[idx] = 0;
      pixels[idx + 1] = 0;
      pixels[idx + 2] = 0;
      pixels[idx + 3] = 0;
    }
  }
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const scanlines = Buffer.alloc((SIZE * 4 + 1) * SIZE);
for (let y = 0; y < SIZE; y++) {
  const rowStart = y * (SIZE * 4 + 1);
  scanlines[rowStart] = 0;
  pixels.copy(scanlines, rowStart + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}

const idat = deflateSync(scanlines, { level: 9 });
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  pngChunk('IHDR', ihdr),
  pngChunk('IDAT', idat),
  pngChunk('IEND', Buffer.alloc(0)),
]);

writeFileSync(resolve(assetsDir, 'icon.png'), png);

const icoHeader = Buffer.alloc(6);
icoHeader.writeUInt16LE(0, 0);
icoHeader.writeUInt16LE(1, 2);
icoHeader.writeUInt16LE(1, 4);

const icoEntry = Buffer.alloc(16);
icoEntry[0] = 0; // 256px
icoEntry[1] = 0; // 256px
icoEntry[2] = 0;
icoEntry[3] = 0;
icoEntry.writeUInt16LE(1, 4);
icoEntry.writeUInt16LE(32, 6);
icoEntry.writeUInt32LE(png.length, 8);
icoEntry.writeUInt32LE(22, 12);

const ico = Buffer.concat([icoHeader, icoEntry, png]);
writeFileSync(resolve(assetsDir, 'icon.ico'), ico);

console.log('Generated yellow Stremio-style assets/icon.png and assets/icon.ico');
