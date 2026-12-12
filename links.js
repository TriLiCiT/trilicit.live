// Links in anything people write (chat, forum, walls, comments, captions, events, recipes).
//  - Web links work with or without http(s):// ("www.nike.com", "nike.com/shoes" and "https://…" all link).
//  - Links to this site (https://trilicit.live/forum/12, or just /forum/12) become a chip with the real name of
//    the thread, photo, person, album, event, recipe or watch party, and open in the same tab.
// The text is always escaped here; only the <a> tags are ours.
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

const TLDS = 'com|net|org|edu|gov|io|co|us|uk|ca|au|de|fr|tv|me|app|dev|live|ly|gg|info|biz|shop|store|news|blog|xyz|ai|fm|to|be|it|nl|es|mx|jp';
const END = "[^\\s<>\"'`]*[^\\s<>\"'`.,;:!?)\\]]";
// Paths on this site that are worth linking when typed on their own.
const SITE_PATHS = 'forum|media|family|albums|calendar|recipes|watch|chat|notifications|members';
export const LINK_SOURCE = [
  `(https?:\\/\\/${END})`, // 1: full web address
  `((?<![\\w@./-])www\\.[a-z0-9-]+(?:\\.[a-z0-9-]+)+(?:\\/${END})?)`, // 2: www.something
  `((?<![\\w@./:-])[a-z0-9][a-z0-9-]*(?:\\.[a-z0-9-]+)*\\.(?:${TLDS})(?![\\w-])(?:\\/${END})?)`, // 3: bare domain
  `((?<![\\w/.:])\\/(?:${SITE_PATHS})(?:[/?#]${END})?(?![\\w]))`, // 4: a path on this site
].join('|');

const HOSTS = new Set();
export function setSiteHosts(list) { HOSTS.clear(); for (const h of list) if (h) { HOSTS.add(h.toLowerCase()); HOSTS.add(`www.${h.toLowerCase()}`.replace(/^www\.www\./, 'www.')); } }

let resolver = null; // (path) => { icon, label } or null; set by server.js once the database is ready
export function setLinkResolver(fn) { resolver = fn; }

// One matched piece of text -> { href, internal, text }
export function classify(raw, kind) {
  if (kind === 4) return { href: raw, internal: true, text: raw };
  const full = kind === 1 ? raw : `https://${raw}`;
  let u;
  try { u = new URL(full); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (HOSTS.has(u.hostname.toLowerCase())) return { href: `${u.pathname}${u.search}${u.hash}` || '/', internal: true, text: raw };
  return { href: u.href, internal: false, text: raw };
}

// How a web link is shown: the address without https:// and cut short if it is long.
export function shortUrl(text) {
  const t = String(text).replace(/^https?:\/\//i, '').replace(/^www\./i, '');
  return t.length > 48 ? `${t.slice(0, 45)}…` : t;
}

export function linkHtml(raw, kind) {
  const c = classify(raw, kind);
  if (!c) return esc(raw);
  if (!c.internal) return `<a class="ext-link" href="${esc(c.href)}" target="_blank" rel="noopener noreferrer nofollow" title="${esc(c.href)}">${esc(shortUrl(c.text))}</a>`;
  let info = null;
  try { info = resolver ? resolver(c.href) : null; } catch { info = null; }
  return `<a class="in-link" href="${esc(c.href)}"><span class="il-ic" aria-hidden="true">${esc(info?.icon || '🔗')}</span>${esc(info?.label || c.href)}</a>`;
}

// Escape plain text and turn every link in it into a link. (Mentions are handled in mentions.js with the same regex.)
export function linkify(text) {
  const re = new RegExp(LINK_SOURCE, 'gi');
  const s = String(text ?? '');
  let out = ''; let i = 0; let m;
  while ((m = re.exec(s))) {
    out += esc(s.slice(i, m.index));
    i = m.index + m[0].length;
    const kind = m[1] ? 1 : m[2] ? 2 : m[3] ? 3 : 4;
    out += linkHtml(m[0], kind);
  }
  return out + esc(s.slice(i));
}

// What a link to this site points at, for the chip. Uses the database; private things don't show their names.
export function createLinkResolver({ q }) {
  const clip = (s, n = 60) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
  const fileLabel = (f) => {
    if (!f) return null;
    if (f.is_private) return { icon: '🔒', label: 'A private file' };
    const icon = { photo: '🖼️', video: '🎬', audio: '🎵' }[f.kind] || '📎';
    return { icon, label: clip(f.caption || f.original_name) };
  };
  return function resolve(href) {
    let u;
    try { u = new URL(href, 'https://site.invalid'); } catch { return null; }
    const p = u.pathname.replace(/\/+$/, '') || '/';
    const qs = u.searchParams;
    let m;
    if ((m = /^\/forum\/(\d+)$/.exec(p))) { const t = q('SELECT title FROM threads WHERE id = ?').get(Number(m[1])); return t ? { icon: '🧵', label: clip(t.title) } : null; }
    if ((m = /^\/forum\/board\/(\d+)$/.exec(p))) { const b = q('SELECT name FROM boards WHERE id = ?').get(Number(m[1])); return b ? { icon: '🗂️', label: clip(b.name) } : null; }
    if (p === '/forum') return { icon: '🗂️', label: 'Forum' };
    if ((m = /^\/media\/(\d+)$/.exec(p))) return fileLabel(q('SELECT kind, caption, original_name, is_private FROM files WHERE id = ?').get(Number(m[1])));
    if (p === '/media' && qs.get('folder')) { const f = q('SELECT name FROM folders WHERE id = ?').get(Number(qs.get('folder'))); return f ? { icon: '📁', label: clip(f.name) } : null; }
    if (p === '/media') return { icon: '🖼️', label: 'Photo/Vid & Files' };
    if ((m = /^\/albums\/(\d+)$/.exec(p))) { const a = q('SELECT name FROM albums WHERE id = ?').get(Number(m[1])); return a ? { icon: '🎉', label: clip(a.name) } : null; }
    if (p === '/albums') return { icon: '🎉', label: 'Albums' };
    if ((m = /^\/family\/(\d+)$/.exec(p))) { const x = q('SELECT display_name FROM users WHERE id = ?').get(Number(m[1])); return x ? { icon: '👤', label: x.display_name } : null; }
    if ((m = /^\/family\/tree\/(\d+)$/.exec(p))) { const x = q('SELECT name FROM tree_people WHERE id = ?').get(Number(m[1])); return x ? { icon: '🌳', label: clip(x.name) } : null; }
    if (p === '/family/tree') return { icon: '🌳', label: 'Family tree' };
    if (p === '/family') return { icon: '👨‍👩‍👧', label: 'Family' };
    if ((m = /^\/calendar\/events\/(\d+)$/.exec(p))) { const e = q('SELECT title, start_date FROM events WHERE id = ?').get(Number(m[1])); return e ? { icon: '📅', label: `${clip(e.title, 48)} · ${new Date(`${e.start_date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}` } : null; }
    if (p === '/calendar') return { icon: '📅', label: 'Family calendar' };
    if ((m = /^\/recipes\/(\d+)$/.exec(p))) { const r = q('SELECT title FROM recipes WHERE id = ?').get(Number(m[1])); return r ? { icon: '🍳', label: clip(r.title) } : null; }
    if (p === '/recipes') return { icon: '🍳', label: 'Recipe book' };
    if ((m = /^\/watch\/(\d+)$/.exec(p))) { const w = q('SELECT title FROM watch_parties WHERE id = ?').get(Number(m[1])); return w ? { icon: '🍿', label: clip(w.title) } : null; }
    if (p === '/watch') return { icon: '🍿', label: 'Watch party' };
    if (p === '/chat') {
      const id = Number(qs.get('m') || qs.get('thread') || 0);
      if (id) { const c = q('SELECT u.display_name AS author FROM chat c LEFT JOIN users u ON u.id = c.user_id WHERE c.id = ? AND c.deleted = 0').get(id); return c ? { icon: '💬', label: `Message from ${c.author || 'someone'}` } : { icon: '💬', label: 'A chat message' }; }
      return { icon: '💬', label: 'Family chat' };
    }
    if (p === '/members') return { icon: '👥', label: 'Members' };
    return null;
  };
}
