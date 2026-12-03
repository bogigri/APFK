'use strict';

// APFK icon generator: draws a rounded-square gradient tile with a lightning
// bolt, encodes PNG by hand (no native deps) and packs a multi-size .ico.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT_DIR = path.join(__dirname, '..', 'assets');

// ---------------------------------------------------------------------------
// PNG / ICO encoding
// ---------------------------------------------------------------------------

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

const BOLT = [
  [0.552, 0.1],
  [0.272, 0.552],
  [0.462, 0.552],
  [0.402, 0.9],
  [0.73, 0.428],
  [0.528, 0.428]
];

function pointInPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function insideRoundedRect(x, y, r) {
  if (x < 0 || y < 0 || x > 1 || y > 1) return false;
  const cx = x < r ? r : x > 1 - r ? 1 - r : x;
  const cy = y < r ? r : y > 1 - r ? 1 - r : y;
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

function render(size, ss) {
  const out = Buffer.alloc(size * size * 4);
  const step = 1 / (size * ss);
  const half = step / 2;

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px * ss + sx) * step + half;
          const y = (py * ss + sy) * step + half;

          if (!insideRoundedRect(x, y, 0.235)) continue;

          // base gradient, violet -> cyan
          const t = Math.max(0, Math.min(1, (x * 0.75 + y * 0.55) / 1.3));
          let cr = mix(0x7c, 0x22, t);
          let cg = mix(0x4d, 0xd3, t);
          let cb = mix(0xfa, 0xee, t);

          // soft top-left highlight + edge darkening
          const hd = Math.hypot(x - 0.22, y - 0.12);
          const hi = Math.max(0, 1 - hd / 0.8) * 0.18;
          cr = cr + (255 - cr) * hi;
          cg = cg + (255 - cg) * hi;
          cb = cb + (255 - cb) * hi;
          const edge = Math.min(x, y, 1 - x, 1 - y);
          if (edge < 0.02) {
            const k = (0.02 - edge) / 0.02;
            cr *= 1 - 0.18 * k;
            cg *= 1 - 0.18 * k;
            cb *= 1 - 0.18 * k;
          }

          // lightning bolt with a faint glow
          const glow = pointInPolygon(x, y, BOLT.map(([bx, by]) => [0.5 + (bx - 0.5) * 1.08, 0.5 + (by - 0.5) * 1.08]));
          if (glow) {
            cr = cr + (255 - cr) * 0.22;
            cg = cg + (255 - cg) * 0.22;
            cb = cb + (255 - cb) * 0.22;
          }
          if (pointInPolygon(x, y, BOLT)) {
            cr = 255;
            cg = 255;
            cb = 255;
          }

          r += cr;
          g += cg;
          b += cb;
          a += 255;
        }
      }

      const samples = ss * ss;
      const o = (py * size + px) * 4;
      if (a > 0) {
        // premultiplied accumulation, then unpremultiply
        out[o] = Math.round(r / (a / 255));
        out[o + 1] = Math.round(g / (a / 255));
        out[o + 2] = Math.round(b / (a / 255));
        out[o + 3] = Math.round(a / samples);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// ICO packaging
// ---------------------------------------------------------------------------

function buildIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const dirSize = 6 + count * 16;
  const dir = Buffer.alloc(count * 16);
  let offset = dirSize;
  entries.forEach((entry, i) => {
    const o = i * 16;
    dir[o] = entry.size >= 256 ? 0 : entry.size;
    dir[o + 1] = entry.size >= 256 ? 0 : entry.size;
    dir[o + 2] = 0;
    dir[o + 3] = 0;
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(entry.png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += entry.png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

fs.mkdirSync(OUT_DIR, { recursive: true });

const sizes = [16, 24, 32, 48, 64, 128, 256];
const entries = [];
for (const size of sizes) {
  const rgba = render(size, size <= 32 ? 8 : 6);
  const png = encodePng(size, size, rgba);
  entries.push({ size, png });
  if (size === 256) {
    fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), png);
    fs.writeFileSync(path.join(OUT_DIR, 'logo.png'), png);
  }
}

fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), buildIco(entries));
console.log('APFK icons written to', OUT_DIR);
