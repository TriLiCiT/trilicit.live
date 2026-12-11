// Reads and cleans the hidden info inside photos and videos: the date a photo was taken, where it was taken (GPS),
// and the short video inside an Android "motion photo". Pure functions on a Uint8Array, so the same file runs
// in the browser (before an upload) and on the server.
//
// Removing a location never re-saves the picture: the GPS numbers are overwritten with zeros where they sit,
// so the photo, its quality and its other info (date, rotation) stay exactly as they were.

const SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

// The EXIF block of a JPEG: where its TIFF data starts and the byte order. null when there is none.
function findTiff(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let p = 2;
  while (p + 4 <= b.length) {
    if (b[p] !== 0xff) return null;
    const marker = b[p + 1];
    if (marker === 0xd9 || marker === 0xda) return null; // end of image, or the picture data itself
    if (marker === 0xff) { p += 1; continue; }
    const len = (b[p + 2] << 8) | b[p + 3];
    if (marker === 0xe1 && len > 8 && b[p + 4] === 0x45 && b[p + 5] === 0x78 && b[p + 6] === 0x69 && b[p + 7] === 0x66) {
      const t = p + 10;
      const little = b[t] === 0x49 && b[t + 1] === 0x49;
      if (!little && !(b[t] === 0x4d && b[t + 1] === 0x4d)) return null;
      return { t, end: Math.min(b.length, p + 2 + len), little };
    }
    p += 2 + len;
  }
  return null;
}

function reader(b, { t, end, little }) {
  const u16 = (o) => (o + 2 > end ? 0 : little ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
  const u32 = (o) => (o + 4 > end ? 0 : (little ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3])) >>> 0);
  // Every entry of the IFD that starts at TIFF offset `off`: { tag, type, count, at (entry position), val (data position) }
  const ifd = (off) => {
    const out = [];
    const start = t + off;
    if (!off || start + 2 > end) return out;
    const n = Math.min(u16(start), 400);
    for (let i = 0; i < n; i++) {
      const at = start + 2 + i * 12;
      if (at + 12 > end) break;
      const type = u16(at + 2); const count = u32(at + 4);
      const size = (SIZES[type] || 1) * count;
      out.push({ tag: u16(at), type, count, at, size, val: size <= 4 ? at + 8 : t + u32(at + 8) });
    }
    return { start, entries: out };
  };
  const ascii = (e) => { let s = ''; for (let i = 0; i < e.count && e.val + i < end; i++) { const c = b[e.val + i]; if (!c) break; s += String.fromCharCode(c); } return s; };
  const rational = (o) => { const d = u32(o + 4); return d ? u32(o) / d : 0; };
  return { u16, u32, ifd, ascii, rational };
}

// { taken: 'YYYY:MM:DD HH:MM:SS', offset: '-06:00' | '', lat, lng, orientation } (fields missing when not there)
export function readPhotoInfo(b) {
  const out = {};
  try {
    const where = findTiff(b);
    if (!where) return out;
    const r = reader(b, where);
    const ifd0 = r.ifd(r.u32(where.t + 4));
    const get = (list, tag) => (list.entries || []).find((e) => e.tag === tag);
    const orient = get(ifd0, 0x0112);
    if (orient) out.orientation = r.u16(orient.val);
    const exifPtr = get(ifd0, 0x8769);
    if (exifPtr) {
      const ex = r.ifd(r.u32(exifPtr.val));
      const dto = get(ex, 0x9003) || get(ex, 0x9004);
      if (dto) { const s = r.ascii(dto); if (/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}/.test(s) && !s.startsWith('0000')) out.taken = s.slice(0, 19); }
      const off = get(ex, 0x9011);
      if (off) { const s = r.ascii(off); if (/^[+-]\d{2}:\d{2}$/.test(s)) out.offset = s; }
    }
    const dt = !out.taken && get(ifd0, 0x0132);
    if (dt) { const s = r.ascii(dt); if (/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}/.test(s) && !s.startsWith('0000')) out.taken = s.slice(0, 19); }
    const gpsPtr = get(ifd0, 0x8825);
    if (gpsPtr) {
      const g = r.ifd(r.u32(gpsPtr.val));
      const latRef = get(g, 1); const lat = get(g, 2); const lngRef = get(g, 3); const lng = get(g, 4);
      if (lat && lng && lat.type === 5 && lng.type === 5 && lat.count >= 3 && lng.count >= 3) {
        const dms = (e) => r.rational(e.val) + r.rational(e.val + 8) / 60 + r.rational(e.val + 16) / 3600;
        let la = dms(lat); let lo = dms(lng);
        if (latRef && String.fromCharCode(b[latRef.val]) === 'S') la = -la;
        if (lngRef && String.fromCharCode(b[lngRef.val]) === 'W') lo = -lo;
        if (Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180 && (la || lo)) { out.lat = la; out.lng = lo; }
      }
    }
  } catch { /* a damaged EXIF block: treat it as having none */ }
  return out;
}

// Overwrites the GPS part of a JPEG's EXIF with zeros, in place. Returns true if there was something to remove.
export function stripPhotoLocation(b) {
  try {
    const where = findTiff(b);
    if (!where) return false;
    const r = reader(b, where);
    const ifd0 = r.ifd(r.u32(where.t + 4));
    const ptr = (ifd0.entries || []).find((e) => e.tag === 0x8825);
    if (!ptr) return false;
    const g = r.ifd(r.u32(ptr.val));
    if (!g.entries || !g.entries.length) return false;
    for (const e of g.entries) {
      if (e.size > 4 && e.val + e.size <= where.end) b.fill(0, e.val, e.val + e.size);
      b.fill(0, e.at, e.at + 12);
    }
    b[g.start] = 0; b[g.start + 1] = 0; // the GPS block now says it has no entries
    return true;
  } catch { return false; }
}

// Locations written into phone videos (ISO 6709, like "+41.8781-087.6298+180.000/"). Works on the bytes of the
// video's "moov" box. find: the first one as { lat, lng }; strip: overwrite every one with zeros, in place.
const ISO6709 = /[+-]\d{1,2}\.\d{2,}[+-]\d{1,3}\.\d{2,}(?:[+-]\d+(?:\.\d+)?)?\/?/g;
const latin1 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return s; };
export function findVideoLocation(moov) {
  ISO6709.lastIndex = 0;
  const m = ISO6709.exec(latin1(moov));
  if (!m) return null;
  const p = /^([+-]\d{1,2}\.\d+)([+-]\d{1,3}\.\d+)/.exec(m[0]);
  const lat = Number(p[1]); const lng = Number(p[2]);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat || lng) ? { lat, lng } : null;
}
export function stripVideoLocation(moov) {
  const s = latin1(moov);
  let changed = false; let m;
  ISO6709.lastIndex = 0;
  while ((m = ISO6709.exec(s))) {
    for (let i = 0; i < m[0].length; i++) { const c = m[0].charCodeAt(i); if (c >= 0x31 && c <= 0x39) { moov[m.index + i] = 0x30; changed = true; } }
  }
  return changed;
}

// Android motion photos keep a short MP4 at the end of the JPEG. Returns where it starts, or 0 if there is none.
export function findMotionVideo(b) {
  const head = latin1(b.subarray(0, Math.min(b.length, 256 * 1024)));
  if (!/MotionPhoto|MicroVideo/.test(head)) return 0;
  // The first MP4 "ftyp" box (with a size and a video brand that make sense) after the picture's header.
  const brands = /^(mp4|iso|avc|M4V|qt  )/;
  for (let i = 1024; i < b.length - 12; i++) {
    if (b[i] === 0x66 && b[i + 1] === 0x74 && b[i + 2] === 0x79 && b[i + 3] === 0x70) {
      const size = ((b[i - 4] << 24) | (b[i - 3] << 16) | (b[i - 2] << 8) | b[i - 1]) >>> 0;
      if (size >= 16 && size <= 256 && brands.test(String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]))) return i - 4;
    }
  }
  return 0;
}
