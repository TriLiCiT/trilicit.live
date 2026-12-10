// Password-protected ("private") files.
//
// How it works:
//  - Every private file is encrypted with its own random 256-bit key (the "file key").
//  - The file key is itself locked with a key made from the password (scrypt), and only that locked
//    copy is stored. The password is never stored, so nobody (not even the site admin) can open a
//    private file without it, and a forgotten password cannot be recovered.
//  - The file is cut into 64 KB pieces and each piece is sealed with AES-256-GCM, so it is checked for
//    tampering piece by piece, and videos can still be skipped around in without decrypting everything.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Transform, Readable } from 'node:stream';

export const CHUNK = 64 * 1024;
const TAG = 16;
const LABEL = Buffer.from('smiths-file-key-v1');

const scrypt = (password, salt) => new Promise((resolve, reject) => {
  crypto.scrypt(String(password), salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key)));
});

async function lockKey(password, dek, prefix) {
  const salt = crypto.randomBytes(16);
  const kek = await scrypt(password, salt);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', kek, iv);
  c.setAAD(LABEL);
  const wrapped = Buffer.concat([c.update(Buffer.concat([prefix, dek])), c.final()]);
  return JSON.stringify({ v: 1, s: salt.toString('base64'), i: iv.toString('base64'), w: wrapped.toString('base64'), t: c.getAuthTag().toString('base64') });
}

// A brand-new file key, locked with this password. meta is what gets stored in the database.
export async function newFileKey(password) {
  const dek = crypto.randomBytes(32);
  const prefix = crypto.randomBytes(4);
  return { dek, prefix, meta: await lockKey(password, dek, prefix) };
}

// Returns { dek, prefix } if the password is right, otherwise null.
export async function openFileKey(meta, password) {
  try {
    const m = JSON.parse(meta);
    const kek = await scrypt(password, Buffer.from(m.s, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', kek, Buffer.from(m.i, 'base64'));
    d.setAAD(LABEL);
    d.setAuthTag(Buffer.from(m.t, 'base64'));
    const plain = Buffer.concat([d.update(Buffer.from(m.w, 'base64')), d.final()]);
    return { prefix: plain.subarray(0, 4), dek: plain.subarray(4) };
  } catch {
    return null;
  }
}

// Same file key, locked with a new password. Returns the new meta, or null if the old password is wrong.
export async function changePassword(meta, oldPassword, newPassword) {
  const key = await openFileKey(meta, oldPassword);
  return key ? lockKey(newPassword, key.dek, key.prefix) : null;
}

const nonce = (prefix, index) => {
  const iv = Buffer.alloc(12);
  prefix.copy(iv, 0);
  iv.writeBigUInt64BE(BigInt(index), 4);
  return iv;
};

// Stream transform: plain bytes in, sealed pieces out. t.plainSize is the original size once finished.
export function encryptStream({ dek, prefix }) {
  let held = Buffer.alloc(0);
  let index = 0;
  const seal = (buf, last) => {
    const c = crypto.createCipheriv('aes-256-gcm', dek, nonce(prefix, index++));
    c.setAAD(Buffer.from([last ? 1 : 0]));
    return Buffer.concat([c.update(buf), c.final(), c.getAuthTag()]);
  };
  const t = new Transform({
    transform(chunk, _enc, cb) {
      t.plainSize += chunk.length;
      held = held.length ? Buffer.concat([held, chunk]) : chunk;
      // Always keep at least one byte back, so the very last piece can be marked as the last.
      while (held.length > CHUNK) { this.push(seal(held.subarray(0, CHUNK), false)); held = held.subarray(CHUNK); }
      cb();
    },
    flush(cb) { this.push(seal(held, true)); cb(); },
  });
  t.plainSize = 0;
  return t;
}

// Bytes [start, end] (inclusive) of the original file, decrypted from the stored copy.
// Throws inside the stream if anything was changed on disk.
export function decryptRange(filePath, { dek, prefix }, size, start, end) {
  const pieces = Math.max(1, Math.ceil(size / CHUNK));
  const first = Math.floor(start / CHUNK);
  const lastNeeded = Math.floor(end / CHUNK);
  const pieceBytes = (i) => (i === pieces - 1 ? size - i * CHUNK : CHUNK) + TAG;
  const from = first * (CHUNK + TAG);
  const to = lastNeeded * (CHUNK + TAG) + pieceBytes(lastNeeded) - 1;

  async function* run() {
    let i = first;
    let buf = Buffer.alloc(0);
    for await (const data of fs.createReadStream(filePath, { start: from, end: to, highWaterMark: 256 * 1024 })) {
      buf = buf.length ? Buffer.concat([buf, data]) : data;
      while (i <= lastNeeded && buf.length >= pieceBytes(i)) {
        const need = pieceBytes(i);
        const sealed = buf.subarray(0, need);
        buf = buf.subarray(need);
        const d = crypto.createDecipheriv('aes-256-gcm', dek, nonce(prefix, i));
        d.setAAD(Buffer.from([i === pieces - 1 ? 1 : 0]));
        d.setAuthTag(sealed.subarray(need - TAG));
        const plain = Buffer.concat([d.update(sealed.subarray(0, need - TAG)), d.final()]);
        const base = i * CHUNK;
        yield plain.subarray(Math.max(start, base) - base, Math.min(end, base + plain.length - 1) - base + 1);
        i++;
      }
    }
    if (i <= lastNeeded) throw new Error('private file is shorter than expected');
  }
  return Readable.from(run(), { objectMode: false });
}

// ---------- short-lived "I already typed the password" memory ----------
// Once someone opens a private file, they can keep viewing it (and skip around in a video) for a while
// without typing the password again. Kept only in memory: a restart or sign-out forgets it.
const GRANT_MS = 20 * 60_000;
const grants = new Map();
const gk = (userId, fileId) => `${userId}:${fileId}`;

export function grant(userId, fileId, key) {
  if (grants.size > 2000) grants.delete(grants.keys().next().value);
  grants.set(gk(userId, fileId), { key, exp: Date.now() + GRANT_MS });
}
export function granted(userId, fileId) {
  const g = grants.get(gk(userId, fileId));
  if (!g) return null;
  if (g.exp < Date.now()) { grants.delete(gk(userId, fileId)); return null; }
  g.exp = Date.now() + GRANT_MS;
  return g.key;
}
export const revoke = (userId, fileId) => grants.delete(gk(userId, fileId));
export function revokeUser(userId) { for (const k of grants.keys()) if (k.startsWith(`${userId}:`)) grants.delete(k); }
export function revokeFile(fileId) { for (const k of grants.keys()) if (k.endsWith(`:${fileId}`)) grants.delete(k); }
setInterval(() => { const t = Date.now(); for (const [k, g] of grants) if (g.exp < t) grants.delete(k); }, 5 * 60_000).unref();
