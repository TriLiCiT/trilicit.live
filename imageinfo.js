// Reads the real type, size and "does it move?" from the first bytes of a PNG, JPEG, GIF or WebP picture,
// so a renamed file can't sneak in and an animation can be kept inside the size limits.
// Returns { ext, mime, width, height, animated } or null if it is not a picture we can read.

const MIME = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const result = (ext, width, height, animated = false) => (width > 0 && height > 0 ? { ext, mime: MIME[ext], width, height, animated } : null);

function png(b) {
  if (b.length < 33 || b.readUInt32BE(8) !== 13 || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  let animated = false;
  for (let pos = 8, n = 0; pos + 8 <= b.length && n < 200; n++) {
    const len = b.readUInt32BE(pos); const type = b.toString('latin1', pos + 4, pos + 8);
    if (type === 'acTL') animated = true;
    if (type === 'IDAT' || type === 'IEND') break;
    pos += 12 + len;
  }
  return result('png', b.readUInt32BE(16), b.readUInt32BE(20), animated);
}

function jpeg(b) {
  let i = 2;
  while (i + 4 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i += 1; continue; } // padding
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd9)) { i += 2; continue; } // markers without a length
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return i + 9 <= b.length ? result('jpg', b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)) : null;
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

function gif(b) {
  if (b.length < 14) return null;
  const width = b.readUInt16LE(6); const height = b.readUInt16LE(8);
  let pos = 13 + (b[10] & 0x80 ? 3 * 2 ** ((b[10] & 7) + 1) : 0);
  let frames = 0;
  const skipBlocks = () => { while (pos < b.length && b[pos] !== 0) pos += b[pos] + 1; pos += 1; };
  for (let guard = 0; pos < b.length && guard < 100000; guard++) {
    const t = b[pos];
    if (t === 0x3b) break;
    if (t === 0x21) { pos += 2; skipBlocks(); continue; }
    if (t === 0x2c) {
      frames += 1;
      if (pos + 10 > b.length) break;
      const packed = b[pos + 9]; pos += 10;
      if (packed & 0x80) pos += 3 * 2 ** ((packed & 7) + 1);
      pos += 1; skipBlocks(); continue;
    }
    return null; // not a block we know: the file is damaged
  }
  return frames ? result('gif', width, height, frames > 1) : null;
}

function webp(b) {
  if (b.length < 30) return null;
  const kind = b.toString('latin1', 12, 16);
  if (kind === 'VP8X') return result('webp', 1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3), !!(b[20] & 0x02));
  if (kind === 'VP8 ') return b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a ? result('webp', b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff) : null;
  if (kind === 'VP8L') { if (b[20] !== 0x2f) return null; const bits = b.readUInt32LE(21); return result('webp', (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1); }
  return null;
}

export function inspectImage(b) {
  if (!Buffer.isBuffer(b) || b.length < 16) return null;
  try {
    if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return png(b);
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return jpeg(b);
    if (/^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return gif(b);
    if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return webp(b);
  } catch { /* a damaged file: treated as not a picture */ }
  return null;
}
