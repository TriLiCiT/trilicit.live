// Web push: alerts that reach a phone or browser even when the site is closed.
// The site makes its own VAPID key pair the first time it starts and keeps it in the database (the data
// folder), never in the code. VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY can override it if you ever want to.
import crypto from 'node:crypto';
import { generateVAPIDKeys, sendNotification, setVapidDetails } from 'web-push';

// Only the browsers' own push services are allowed as an endpoint, so nobody can make the server call an
// address of their choosing. PUSH_ALLOW_HOSTS adds extra host names (used by the automatic tests).
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/i,
  /^android\.googleapis\.com$/i,
  /^[\w-]+\.push\.services\.mozilla\.com$/i,
  /^push\.services\.mozilla\.com$/i,
  /^[\w-]+\.notify\.windows\.com$/i,
  /^web\.push\.apple\.com$/i,
  /^[\w-]+\.push\.apple\.com$/i,
];
const extraHosts = () => String(process.env.PUSH_ALLOW_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

const b64u = (s) => /^[A-Za-z0-9_-]+$/.test(s);
const decodeB64u = (s) => Buffer.from(String(s), 'base64url');
// A public key must be the one that belongs to the private key. A pair that does not match would make every
// push service refuse our alerts, and the site would then drop everybody's phones thinking they were gone.
function pairMatches(publicKey, privateKey) {
  try {
    const e = crypto.createECDH('prime256v1');
    e.setPrivateKey(decodeB64u(privateKey));
    return e.getPublicKey().equals(decodeB64u(publicKey));
  } catch { return false; }
}

export function createPush({ q, now }) {
  const getSetting = (k) => q('SELECT value FROM settings WHERE key = ?').get(k)?.value;
  const putSetting = (k, v) => q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);

  const subject = process.env.VAPID_SUBJECT || 'https://trilicit.live';
  let keys = null;
  function loadKeys() {
    const candidates = [];
    const envPub = String(process.env.VAPID_PUBLIC_KEY || '').trim(); const envPriv = String(process.env.VAPID_PRIVATE_KEY || '').trim();
    if (envPub && envPriv) candidates.push({ publicKey: envPub, privateKey: envPriv, from: 'env' });
    const dbPub = getSetting('vapid_public'); const dbPriv = getSetting('vapid_private');
    if (dbPub && dbPriv) candidates.push({ publicKey: dbPub, privateKey: dbPriv, from: 'db' });
    for (const c of candidates) {
      if (!pairMatches(c.publicKey, c.privateKey)) { console.error(`push: the ${c.from} VAPID keys are not usable (the public key does not belong to the private key)`); continue; }
      try { setVapidDetails(subject, c.publicKey, c.privateKey); keys = c; return; } catch (e) { console.error(`push: the ${c.from} VAPID keys are not usable (${e.message})`); }
    }
    const fresh = generateVAPIDKeys();
    putSetting('vapid_public', fresh.publicKey); putSetting('vapid_private', fresh.privateKey);
    setVapidDetails(subject, fresh.publicKey, fresh.privateKey);
    keys = { ...fresh, from: 'new' };
    console.log('push: made a new VAPID key pair and stored it in the data folder.');
  }
  loadKeys();

  const hostOk = (u) => {
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    const h = u.hostname.toLowerCase();
    if (extraHosts().includes(h)) return true;
    return !u.port && PUSH_HOSTS.some((re) => re.test(h));
  };

  // Checks what a browser sent when it subscribed. Returns { sub } or { error }.
  function validateSubscription(body) {
    const endpoint = String(body?.endpoint || '');
    const p256dh = String(body?.keys?.p256dh || '');
    const auth = String(body?.keys?.auth || '');
    let u;
    try { u = new URL(endpoint); } catch { return { error: 'That is not a valid push address.' }; }
    if (endpoint.length > 1000 || !hostOk(u)) return { error: 'That push service is not supported.' };
    if (!b64u(p256dh) || !b64u(auth)) return { error: 'The push keys are not valid.' };
    if (decodeB64u(p256dh).length !== 65 || decodeB64u(p256dh)[0] !== 4 || decodeB64u(auth).length !== 16) return { error: 'The push keys are not valid.' };
    return { sub: { endpoint, p256dh, auth } };
  }

  const MAX_DEVICES = 10;
  function save(userId, sub, ua) {
    const have = q('SELECT id, user_id FROM push_subs WHERE endpoint = ?').get(sub.endpoint);
    if (have) {
      q('UPDATE push_subs SET user_id = ?, p256dh = ?, auth = ?, ua = ?, fails = 0 WHERE id = ?').run(userId, sub.p256dh, sub.auth, ua, have.id);
      return have.id;
    }
    const id = Number(q('INSERT INTO push_subs (user_id, endpoint, p256dh, auth, ua, created_at) VALUES (?,?,?,?,?,?)').run(userId, sub.endpoint, sub.p256dh, sub.auth, ua, now()).lastInsertRowid);
    const mine = q('SELECT id FROM push_subs WHERE user_id = ? ORDER BY id DESC').all(userId);
    for (const old of mine.slice(MAX_DEVICES)) q('DELETE FROM push_subs WHERE id = ?').run(old.id);
    return id;
  }

  async function sendOne(row, payload, { urgency = 'normal', ttl = 12 * 3600 } = {}) {
    try {
      await sendNotification({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, JSON.stringify(payload), {
        TTL: ttl, urgency, timeout: 10_000,
        vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
      });
      q('UPDATE push_subs SET last_ok = ?, fails = 0 WHERE id = ?').run(now(), row.id);
      return { ok: true };
    } catch (e) {
      const code = Number(e?.statusCode || 0);
      if (code === 404 || code === 410 || code === 401 || code === 403) {
        q('DELETE FROM push_subs WHERE id = ?').run(row.id);
        return { ok: false, gone: true, code };
      }
      const fails = row.fails + 1;
      if (fails >= 12) q('DELETE FROM push_subs WHERE id = ?').run(row.id);
      else q('UPDATE push_subs SET fails = ? WHERE id = ?').run(fails, row.id);
      return { ok: false, code, error: String(e?.message || e).slice(0, 120) };
    }
  }

  // Sends to every device a member has (or just one, for a test). Never throws.
  async function sendToUser(userId, payload, opts = {}) {
    const rows = opts.endpoint
      ? q('SELECT * FROM push_subs WHERE user_id = ? AND endpoint = ?').all(userId, opts.endpoint)
      : q('SELECT * FROM push_subs WHERE user_id = ?').all(userId);
    const results = await Promise.all(rows.map((r) => sendOne(r, payload, opts)));
    return { devices: rows.length, sent: results.filter((r) => r.ok).length, results };
  }

  const hasDevices = (userId) => !!q('SELECT 1 FROM push_subs WHERE user_id = ? LIMIT 1').get(userId);

  return { publicKey: () => keys.publicKey, validateSubscription, save, sendToUser, hasDevices };
}
