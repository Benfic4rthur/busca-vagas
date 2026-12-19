import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * Generates clean, valid PNG and multi-size Windows ICO icons (256x256, 64x64, 32x32, 16x16)
 * with a modern minimalist briefcase/compass emblem in deep indigo + emerald accent.
 */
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

function createPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const radius = size * 0.22;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      const nx = x / size;
      const ny = y / size;

      // Rounded square mask
      const cx = Math.max(radius, Math.min(size - radius, x));
      const cy = Math.max(radius, Math.min(size - radius, y));
      const dist = Math.hypot(x - cx, y - cy);
      if (dist > radius) {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
        continue;
      }

      // Base slate-indigo background
      let r = Math.round(18 + nx * 16);
      let g = Math.round(28 + ny * 26);
      let b = Math.round(58 + (nx + ny) * 32);
      const a = 255;

      // Minimalist briefcase / radar mark in crisp white + emerald accent dot
      const inHandle =
        ny >= 0.23 && ny <= 0.34 && nx >= 0.38 && nx <= 0.62 &&
        !(ny >= 0.28 && nx >= 0.43 && nx <= 0.57);
      const inBody = ny >= 0.34 && ny <= 0.75 && nx >= 0.20 && nx <= 0.80;
      const inInnerCut = ny >= 0.43 && ny <= 0.67 && nx >= 0.28 && nx <= 0.72;
      const inDivider = ny >= 0.49 && ny <= 0.55 && nx >= 0.20 && nx <= 0.80;

      // Emerald checkmark / radar pulse dot at bottom-right
      const dotDist = Math.hypot(nx - 0.69, ny - 0.66);
      if (dotDist <= 0.11) {
        r = 16;
        g = 185;
        b = 129;
      } else if (inHandle || (inBody && (!inInnerCut || inDivider))) {
        r = 248;
        g = 250;
        b = 252;
      }

      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
      raw[idx + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createIco(pngBuffers, sizes) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // icon type
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;

  for (let i = 0; i < count; i++) {
    const size = sizes[i];
    const buf = pngBuffers[i];
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0; // palette
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(buf.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += buf.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngBuffers]);
}

const buildDir = path.resolve(process.cwd(), 'build');
fs.mkdirSync(buildDir, { recursive: true });

const sizes = [256, 64, 32, 16];
const pngs = sizes.map((s) => createPng(s));

fs.writeFileSync(path.join(buildDir, 'icon.png'), pngs[0]);
fs.writeFileSync(path.join(buildDir, 'tray.png'), pngs[2]);
fs.writeFileSync(path.join(buildDir, 'icon.ico'), createIco(pngs, sizes));

console.log('Generated build/icon.ico, build/icon.png, build/tray.png');
