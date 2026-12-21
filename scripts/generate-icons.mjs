import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * Busca Vagas app identity: blue rounded square, white briefcase and an amber
 * magnifying glass. Rendered with 5x5 supersampling (anti-aliased) and packed as:
 *   build/icon.ico  -> 256 (PNG) + 128/64/48/40/32/24/20/16 (32-bit BMP) entries
 *   build/icon.png  -> 512x512 (window / Linux / docs)
 *   build/tray.png  -> 32x32 (system tray)
 *   build/tray@2x.png -> 64x64 (tray on high DPI)
 * Pure Node, no native deps, deterministic output.
 */

// ---------- geometry helpers (all coordinates in 0..1 space) ----------
function sdRoundRect(u, v, x0, y0, x1, y1, r) {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const hx = (x1 - x0) / 2 - r;
  const hy = (y1 - y0) / 2 - r;
  const qx = Math.abs(u - cx) - hx;
  const qy = Math.abs(v - cy) - hy;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdCircle(u, v, cx, cy, r) {
  return Math.hypot(u - cx, v - cy) - r;
}

function sdSegment(u, v, ax, ay, bx, by, r) {
  const px = u - ax;
  const py = v - ay;
  const dx = bx - ax;
  const dy = by - ay;
  const h = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - dx * h, py - dy * h) - r;
}

const mix = (a, b, t) => a + (b - a) * t;

// ---------- palette ----------
const BG_TOP = [59, 130, 246]; // #3B82F6
const BG_BOTTOM = [12, 52, 140]; // #0C348C
const WHITE = [248, 250, 252];
const BELT = [29, 78, 176];
const AMBER = [251, 191, 36];
const AMBER_DARK = [217, 140, 6];

function background(u, v) {
  const t = Math.max(0, Math.min(1, u * 0.35 + v * 0.75));
  return [mix(BG_TOP[0], BG_BOTTOM[0], t), mix(BG_TOP[1], BG_BOTTOM[1], t), mix(BG_TOP[2], BG_BOTTOM[2], t)];
}

// Lens / handle placement
const LENS = { cx: 0.645, cy: 0.625, outer: 0.165, inner: 0.108, halo: 0.205 };
const HANDLE = { ax: 0.765, ay: 0.745, bx: 0.85, by: 0.83, r: 0.048, halo: 0.088 };

/** Returns straight RGBA (0..255, alpha 0..1) for one sample point. */
function shade(u, v) {
  // Outer rounded square
  if (sdRoundRect(u, v, 0.03, 0.03, 0.97, 0.97, 0.21) > 0) return [0, 0, 0, 0];

  let color = background(u, v);
  // Soft top glow
  const glow = Math.max(0, 1 - Math.hypot(u - 0.3, v - 0.12) / 0.75) * 0.18;
  color = color.map((c) => mix(c, 255, glow));

  const over = (c, a = 1) => {
    color = [mix(color[0], c[0], a), mix(color[1], c[1], a), mix(color[2], c[2], a)];
  };

  // Briefcase handle (outline)
  const handleOuter = sdRoundRect(u, v, 0.365, 0.165, 0.635, 0.34, 0.065);
  const handleInner = sdRoundRect(u, v, 0.43, 0.228, 0.57, 0.4, 0.028);
  if (handleOuter <= 0 && handleInner > 0) over(WHITE);

  // Briefcase body
  const body = sdRoundRect(u, v, 0.14, 0.295, 0.86, 0.76, 0.085);
  if (body <= 0) {
    over(WHITE);
    // subtle vertical shading on the body
    over([214, 226, 245], Math.max(0, (v - 0.5) / 0.26) * 0.55);
    // belt line + clasp (left of the magnifier so it stays visible)
    if (v >= 0.47 && v <= 0.52) over(BELT);
    if (sdRoundRect(u, v, 0.285, 0.43, 0.395, 0.565, 0.028) <= 0) over(BELT);
    if (sdRoundRect(u, v, 0.31, 0.458, 0.37, 0.537, 0.014) <= 0) over(WHITE);
  }

  // Halo separating the magnifier from the briefcase
  const halo = Math.min(
    sdCircle(u, v, LENS.cx, LENS.cy, LENS.halo),
    sdSegment(u, v, HANDLE.ax, HANDLE.ay, HANDLE.bx, HANDLE.by, HANDLE.halo),
  );
  if (halo <= 0) {
    color = background(u, v).map((c) => mix(c, 255, glow));
  }

  // Lens glass
  const lensDist = Math.hypot(u - LENS.cx, v - LENS.cy);
  if (lensDist <= LENS.inner) {
    over([147, 197, 253], 0.45);
    // glint
    if (sdCircle(u, v, LENS.cx - 0.045, LENS.cy - 0.045, 0.026) <= 0) over(WHITE, 0.9);
  }

  // Handle (drawn before ring so the ring overlaps it cleanly)
  if (sdSegment(u, v, HANDLE.ax, HANDLE.ay, HANDLE.bx, HANDLE.by, HANDLE.r) <= 0) {
    const t = Math.max(0, Math.min(1, ((u - HANDLE.ax) + (v - HANDLE.ay)) / 0.17));
    over([mix(AMBER[0], AMBER_DARK[0], t), mix(AMBER[1], AMBER_DARK[1], t), mix(AMBER[2], AMBER_DARK[2], t)]);
  }

  // Lens ring
  if (lensDist <= LENS.outer && lensDist > LENS.inner) {
    const t = Math.max(0, Math.min(1, (v - (LENS.cy - LENS.outer)) / (LENS.outer * 2)));
    over([mix(AMBER[0], AMBER_DARK[0], t * 0.7), mix(AMBER[1], AMBER_DARK[1], t * 0.7), mix(AMBER[2], AMBER_DARK[2], t * 0.7)]);
  }

  return [color[0], color[1], color[2], 1];
}

/** Renders an RGBA buffer (top-down rows) with SSxSS supersampling. */
function render(size, ss = 5) {
  const out = Buffer.alloc(size * size * 4);
  const n = ss * ss;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let pr = 0;
      let pg = 0;
      let pb = 0;
      let pa = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = (x + (sx + 0.5) / ss) / size;
          const v = (y + (sy + 0.5) / ss) / size;
          const [r, g, b, a] = shade(u, v);
          pr += r * a;
          pg += g * a;
          pb += b * a;
          pa += a;
        }
      }
      const i = (y * size + x) * 4;
      if (pa > 0) {
        out[i] = Math.round(pr / pa);
        out[i + 1] = Math.round(pg / pa);
        out[i + 2] = Math.round(pb / pa);
      }
      out[i + 3] = Math.round((pa / n) * 255);
    }
  }
  return out;
}

// ---------- PNG encoder ----------
const CRC_TABLE = (() => {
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
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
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

function encodePng(rgba, size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- ICO encoder (BMP for small sizes, PNG for 256) ----------
function encodeBmpEntry(rgba, size) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // XOR + AND masks
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16); // BI_RGB
  const xor = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const srcRow = size - 1 - y; // bottom-up
    for (let x = 0; x < size; x++) {
      const s = (srcRow * size + x) * 4;
      const d = (y * size + x) * 4;
      xor[d] = rgba[s + 2];
      xor[d + 1] = rgba[s + 1];
      xor[d + 2] = rgba[s];
      xor[d + 3] = rgba[s + 3];
    }
  }
  const andRowBytes = Math.ceil(size / 32) * 4;
  const andMask = Buffer.alloc(andRowBytes * size);
  for (let y = 0; y < size; y++) {
    const srcRow = size - 1 - y;
    for (let x = 0; x < size; x++) {
      if (rgba[(srcRow * size + x) * 4 + 3] === 0) {
        andMask[y * andRowBytes + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }
  header.writeUInt32LE(xor.length + andMask.length, 20);
  return Buffer.concat([header, xor, andMask]);
}

function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  const dir = [];
  let offset = 6 + entries.length * 16;
  for (const { size, data } of entries) {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size;
    e[1] = size >= 256 ? 0 : size;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    dir.push(e);
    offset += data.length;
  }
  return Buffer.concat([header, ...dir, ...entries.map((e) => e.data)]);
}

// ---------- main ----------
const buildDir = path.resolve(process.cwd(), 'build');
fs.mkdirSync(buildDir, { recursive: true });

const icoSizes = [256, 128, 64, 48, 40, 32, 24, 20, 16];
const rendered = new Map();
const get = (size) => {
  if (!rendered.has(size)) rendered.set(size, render(size, size <= 48 ? 8 : 5));
  return rendered.get(size);
};

const icoEntries = icoSizes.map((size) => ({
  size,
  data: size >= 256 ? encodePng(get(size), size) : encodeBmpEntry(get(size), size),
}));

fs.writeFileSync(path.join(buildDir, 'icon.ico'), encodeIco(icoEntries));
fs.writeFileSync(path.join(buildDir, 'icon.png'), encodePng(render(512, 4), 512));
fs.writeFileSync(path.join(buildDir, 'tray.png'), encodePng(get(32), 32));
fs.writeFileSync(path.join(buildDir, 'tray@2x.png'), encodePng(get(64), 64));

console.log('Generated build/icon.ico (9 sizes), build/icon.png (512), build/tray.png (32), build/tray@2x.png (64)');
