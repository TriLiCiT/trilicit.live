// @mentions: members (@ray), ping groups (@cousins) and the special words (@everyone, @here, @admins).
// Used by chat, the forum and the notification engine, so they all agree on who got pinged.
import { LINK_SOURCE, linkHtml } from './links.js';

export const RESERVED = ['everyone', 'here', 'admins'];
export const isReserved = (s) => RESERVED.includes(String(s || '').toLowerCase());

// users: [{ id, username, display_name }]   groups: [{ id, slug, name }]
// Returns a function that reads the start of a word like "ray." and says who it means.
// Trailing punctuation is allowed: "hi @ray." still finds ray.
export function makeResolver(users, groups = []) {
  const byUser = new Map(users.map((u) => [u.username.toLowerCase(), u]));
  const byGroup = new Map(groups.map((g) => [g.slug.toLowerCase(), g]));
  return (raw) => {
    let c = String(raw).toLowerCase();
    while (c) {
      if (RESERVED.includes(c)) return { kind: c, len: c.length };
      if (byUser.has(c)) return { kind: 'user', user: byUser.get(c), len: c.length };
      if (byGroup.has(c)) return { kind: 'group', group: byGroup.get(c), len: c.length };
      c = c.slice(0, -1);
    }
    return null;
  };
}

const MENTION_RE = /(?<![\w@])@([a-z0-9._-]{1,24})/gi;

// Who does this text ping? { users: [user], groups: [group], everyone, here, admins }
export function parseMentions(body, resolve) {
  const users = new Map(); const groups = new Map();
  const out = { users: [], groups: [], everyone: false, here: false, admins: false };
  for (const m of String(body || '').matchAll(MENTION_RE)) {
    const hit = resolve(m[1]);
    if (!hit) continue;
    if (hit.kind === 'user') users.set(hit.user.id, hit.user);
    else if (hit.kind === 'group') groups.set(hit.group.id, hit.group);
    else out[hit.kind] = true;
  }
  out.users = [...users.values()]; out.groups = [...groups.values()];
  return out;
}

// Safe HTML for a forum post: links, @mentions and line breaks. Everything else is escaped.
export function richWithMentions(text, resolve, esc, { meId = 0 } = {}) {
  const re = new RegExp(`${LINK_SOURCE}|(?<![\\w@])@([a-z0-9._-]{1,24})`, 'gi');
  const s = String(text ?? '');
  let out = ''; let i = 0; let m;
  while ((m = re.exec(s))) {
    out += esc(s.slice(i, m.index));
    i = m.index + m[0].length;
    const kind = m[1] ? 1 : m[2] ? 2 : m[3] ? 3 : m[4] ? 4 : 0;
    if (kind) { out += linkHtml(m[0], kind); continue; }
    const name = m[5];
    const hit = resolve(name);
    if (!hit) { out += esc(m[0]); continue; }
    const used = name.slice(0, hit.len);
    const rest = name.slice(hit.len);
    let cls = 'mention'; let label;
    if (hit.kind === 'user') { label = `@${hit.user.display_name}`; if (hit.user.id === meId) cls += ' me'; }
    else if (hit.kind === 'group') { label = `@${hit.group.slug}`; cls += ' group'; }
    else { label = `@${hit.kind}`; cls += ' everyone'; }
    out += `<span class="${cls}" title="@${esc(used)}">${esc(label)}</span>${esc(rest)}`;
  }
  out += esc(s.slice(i));
  return out.replace(/\r?\n/g, '<br>');
}

// Looks up members and groups in the database. targets() says who a message pings and why.
export function createMentions({ q, now, onlineMs }) {
  const users = () => q('SELECT id, username, display_name, is_admin FROM users WHERE disabled = 0').all();
  const groups = () => q('SELECT id, slug, name FROM groups ORDER BY slug').all();
  const resolver = () => makeResolver(users(), groups());

  // Map of member id -> why they are pinged: 'you' | 'group:<slug>' | 'admins' | 'here' | 'everyone'
  // (the most personal reason wins). The author is never pinged.
  function targets(parsed, authorId) {
    const out = new Map();
    const add = (id, why) => { if (id !== authorId && !out.has(id)) out.set(id, why); };
    parsed.users.forEach((u) => add(u.id, 'you'));
    for (const g of parsed.groups) for (const m of q('SELECT user_id FROM group_members WHERE group_id = ?').all(g.id)) add(m.user_id, `group:${g.slug}`);
    const active = new Map(users().map((u) => [u.id, u]));
    if (parsed.admins) for (const u of active.values()) if (u.is_admin) add(u.id, 'admins');
    if (parsed.here) for (const r of q('SELECT id FROM users WHERE disabled = 0 AND last_seen > ?').all(now() - onlineMs)) add(r.id, 'here');
    if (parsed.everyone) for (const u of active.values()) add(u.id, 'everyone');
    for (const id of [...out.keys()]) if (!active.has(id)) out.delete(id);
    return out;
  }
  // "Ray mentioned you", "Ray pinged @cousins"...
  const titleFor = (name, why) => (why === 'you' ? `${name} mentioned you` : why === 'everyone' ? `${name} pinged everyone` : why === 'here' ? `${name} pinged everyone who is online` : why === 'admins' ? `${name} pinged the admins` : `${name} pinged @${why.slice(6)}`);
  return { users, groups, resolver, targets, titleFor, parse: (body, res = resolver()) => parseMentions(body, res) };
}
