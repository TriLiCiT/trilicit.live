// Family chat: replies, @mentions, links, emoji reactions, GIFs and picture/file messages.
// The browser asks "what changed since revision N?" every couple of seconds (see public/js/chat.js).
import { esc, nameTag } from './views.js';

const MAX_BODY = 4000;
const MAX_REACTION_TYPES = 12;
const FLOOD = { count: Number(process.env.CHAT_FLOOD_MAX || 20), perMs: 10_000 };

// GIF pictures may only come from these hosts (the content security policy allows the same list).
const GIF_HOSTS = [/^media\d*\.giphy\.com$/i, /^i\.giphy\.com$/i, /^media\.tenor\.com$/i, /^c\.tenor\.com$/i];
export function gifUrlOk(s) {
  if (typeof s !== 'string' || s.length > 500) return false;
  let u;
  try { u = new URL(s); } catch { return false; }
  return u.protocol === 'https:' && !u.username && !u.password && !u.port && GIF_HOSTS.some((re) => re.test(u.hostname));
}

// One emoji (with skin tone / joiner sequences) or a keycap. Anything else is refused.
const EMOJI_RE = /^(?:\p{Extended_Pictographic}(?:️|[\u{1F3FB}-\u{1F3FF}]|‍\p{Extended_Pictographic})*|[#*0-9]️?⃣)$/u;
export const emojiOk = (s) => typeof s === 'string' && s.length > 0 && s.length <= 20 && EMOJI_RE.test(s);

const clean = (s) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, '').trim();

export function mountChat(app, ctx, F) {
  const { q, now, tx, page, csrfField, canDelete, onlineNames, audit } = ctx;
  const GIPHY_KEY = String(process.env.GIPHY_API_KEY || '').trim();

  // ----- members, mentions -----
  const activeUsers = () => q('SELECT id, username, display_name FROM users WHERE disabled = 0').all();

  // Finds @username and @everyone in a message. Trailing punctuation ("hi @ray.") is allowed.
  function parseMentions(body, users = activeUsers()) {
    const byName = new Map(users.map((u) => [u.username.toLowerCase(), u]));
    const found = new Map();
    let everyone = false;
    for (const m of body.matchAll(/(?<![\w@])@([a-z0-9._-]{1,24})/gi)) {
      let cand = m[1].toLowerCase();
      if (cand === 'everyone') { everyone = true; continue; }
      while (cand && !byName.has(cand)) cand = cand.slice(0, -1);
      if (cand) found.set(cand, byName.get(cand));
    }
    return { users: [...found.values()], everyone };
  }

  // ----- revisions: every change (new message, delete, reaction) gets the next number -----
  const currentRev = () => q("SELECT value FROM meta WHERE key = 'chat_rev'").get()?.value ?? 0;
  function bump(chatId) {
    q("UPDATE meta SET value = value + 1 WHERE key = 'chat_rev'").run();
    const rev = currentRev();
    q('UPDATE chat SET updated = ? WHERE id = ?').run(rev, chatId);
    return rev;
  }

  // ----- what the browser receives for a message -----
  const SELECT = `SELECT c.*, u.display_name AS author, u.name_color AS color, u.avatar_file, u.avatar_ver, u.status_emoji, u.status_text
                  FROM chat c JOIN users u ON u.id = c.user_id`;
  function shape(rows, me) {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const marks = ids.map(() => '?').join(',');
    const reactions = new Map();
    for (const r of q(`SELECT r.chat_id, r.emoji, r.user_id, u.display_name FROM chat_reactions r JOIN users u ON u.id = r.user_id
                       WHERE r.chat_id IN (${marks}) ORDER BY r.created_at, r.user_id`).all(...ids)) {
      const list = reactions.get(r.chat_id) || new Map();
      const e = list.get(r.emoji) || { emoji: r.emoji, n: 0, mine: false, names: [] };
      e.n += 1; e.mine ||= r.user_id === me; if (e.names.length < 12) e.names.push(r.display_name);
      list.set(r.emoji, e); reactions.set(r.chat_id, list);
    }
    const parents = new Map();
    const parentIds = [...new Set(rows.map((r) => r.reply_to).filter(Boolean))];
    if (parentIds.length) {
      for (const p of q(`${SELECT} WHERE c.id IN (${parentIds.map(() => '?').join(',')})`).all(...parentIds)) parents.set(p.id, p);
    }
    const files = new Map();
    const fileIds = rows.map((r) => r.file_id).filter(Boolean);
    if (fileIds.length) {
      for (const f of q(`SELECT id, original_name, kind, size, mime FROM files WHERE id IN (${fileIds.map(() => '?').join(',')})`).all(...fileIds)) files.set(f.id, f);
    }
    const users = activeUsers();
    return rows.map((r) => {
      if (r.deleted) return { id: r.id, deleted: true, updated: r.updated };
      const parent = r.reply_to ? parents.get(r.reply_to) : null;
      const f = r.file_id ? files.get(r.file_id) : null;
      const mentions = parseMentions(r.body || '', users);
      const snippet = (p) => (p.body ? p.body.replace(/\s+/g, ' ').slice(0, 120) : p.gif_url ? 'GIF' : p.file_id ? 'Attachment' : '');
      return {
        id: r.id,
        user_id: r.user_id,
        author: r.author,
        color: /^#[0-9a-f]{6}$/i.test(r.color || '') ? r.color : '',
        avatar: r.avatar_file ? `/avatar/${r.user_id}?v=${r.avatar_ver}` : '',
        status: r.status_emoji || '',
        body: r.body,
        created_at: r.created_at,
        updated: r.updated,
        reply: parent ? { id: parent.id, author: parent.author, snippet: parent.deleted ? '' : snippet(parent), deleted: !!parent.deleted } : (r.reply_to ? { id: r.reply_to, author: '', snippet: '', deleted: true } : null),
        gif: r.gif_url || '',
        file: f ? { id: f.id, name: f.original_name, kind: f.kind, size: f.size, url: F.fileUrl({ id: f.id, original_name: f.original_name }), page: `/media/${f.id}` } : null,
        mentions: mentions.users.map((u) => ({ u: u.username, n: u.display_name })),
        everyone: mentions.everyone,
        reactions: [...(reactions.get(r.id)?.values() || [])],
      };
    });
  }
  const one = (id, me) => shape(q(`${SELECT} WHERE c.id = ?`).all(id), me)[0];

  // ----- page -----
  app.get('/chat', (req, res) => {
    res.send(page(req, {
      title: 'Chat', active: 'chat', body: `
    <div class="chat-shell card" id="chat" data-admin="${req.user.is_admin ? 1 : 0}"${GIPHY_KEY ? ` data-giphy="${esc(GIPHY_KEY)}"` : ''}>
      <div class="chat-head"><h1>Family chat</h1><span id="online" class="muted"></span></div>
      <div id="messages" class="messages" aria-live="polite"><p class="muted center">Loading…</p></div>
      <button type="button" id="jump" class="jump" hidden>↓ New messages</button>
      <div id="replybar" class="replybar" hidden><span>Replying to <b id="reply-name"></b>: <span id="reply-snip" class="muted"></span></span><button type="button" class="link" id="reply-cancel" aria-label="Cancel reply">✕</button></div>
      <div id="attachbar" class="replybar" hidden><span>📎 <span id="attach-name"></span></span><button type="button" class="link" id="attach-cancel" aria-label="Remove attachment">✕</button></div>
      <div id="mention-pop" class="pop mention-pop" role="listbox" hidden></div>
      <div id="emoji-pop" class="pop emoji-pop" hidden></div>
      <div id="gif-pop" class="pop gif-pop" hidden></div>
      <form id="chat-form" class="chat-form" autocomplete="off">
        <div class="tools">
          <button type="button" class="tool" id="btn-emoji" title="Emoji" aria-label="Emoji">😀</button>
          <button type="button" class="tool" id="btn-gif" title="GIF" aria-label="GIF">GIF</button>
          <label class="tool" title="Send a picture or file" aria-label="Attach a file">📎<input type="file" id="chat-file" hidden></label>
        </div>
        <textarea id="chat-input" rows="1" maxlength="${MAX_BODY}" placeholder="Write a message… (@ to mention)" title="Enter sends, Shift+Enter adds a new line. Type @ to mention someone, or : to find an emoji."></textarea>
        <button class="btn primary" id="send">Send</button>
      </form>
    </div>
    <script src="/static/js/emoji-picker.js" defer></script>
    <script src="/static/js/chat.js" defer></script>`,
    }));
  });

  // ----- reading -----
  app.get('/api/chat', (req, res) => {
    const me = req.user.id;
    const since = Math.max(0, Math.floor(Number(req.query.since) || 0));
    const before = Math.floor(Number(req.query.before) || 0);
    const online = onlineNames();
    if (before) { // scroll back for older messages
      const rows = q(`${SELECT} WHERE c.id < ? AND c.deleted = 0 ORDER BY c.id DESC LIMIT 51`).all(before);
      return res.json({ messages: shape(rows.slice(0, 50).reverse(), me), hasMore: rows.length > 50, online });
    }
    const rev = currentRev();
    if (!since) {
      const rows = q(`${SELECT} WHERE c.deleted = 0 ORDER BY c.id DESC LIMIT 201`).all();
      return res.json({ messages: shape(rows.slice(0, 200).reverse(), me), hasMore: rows.length > 200, rev, online });
    }
    const rows = q(`${SELECT} WHERE c.updated > ? ORDER BY c.updated, c.id LIMIT 300`).all(since);
    const more = rows.length === 300;
    res.json({ messages: shape(rows, me), rev: more ? rows[rows.length - 1].updated : rev, more, online });
  });

  app.get('/api/members', (req, res) => {
    res.json({
      members: q('SELECT id, username, display_name, name_color, avatar_file, avatar_ver FROM users WHERE disabled = 0 ORDER BY display_name COLLATE NOCASE').all().map((u) => ({
        id: u.id, username: u.username, name: u.display_name,
        color: /^#[0-9a-f]{6}$/i.test(u.name_color || '') ? u.name_color : '',
        avatar: u.avatar_file ? `/avatar/${u.id}?v=${u.avatar_ver}` : '',
      })),
    });
  });

  app.get('/api/status', (req, res) => {
    const me = req.user.id;
    const read = q('SELECT mention_read FROM users WHERE id = ?').get(me)?.mention_read || 0;
    res.json({
      latestChat: q('SELECT COALESCE(MAX(id),0) AS id FROM chat WHERE deleted = 0 AND user_id != ?').get(me).id,
      mentions: q(`SELECT COUNT(*) AS n FROM chat_mentions m JOIN chat c ON c.id = m.chat_id WHERE m.user_id = ? AND m.chat_id > ? AND c.deleted = 0`).get(me, read).n,
    });
  });

  app.post('/api/chat/read', (req, res) => {
    q('UPDATE users SET mention_read = (SELECT COALESCE(MAX(id),0) FROM chat) WHERE id = ?').run(req.user.id);
    res.json({ ok: true });
  });

  // ----- writing -----
  const recent = new Map(); // user id -> times of their latest messages
  function flooding(userId) {
    const t = now();
    const list = (recent.get(userId) || []).filter((x) => t - x < FLOOD.perMs);
    if (list.length >= FLOOD.count) { recent.set(userId, list); return true; }
    list.push(t); recent.set(userId, list);
    return false;
  }

  // Stores a message, its mentions, and moves the change counter on. Returns the new message id.
  function insertMessage(userId, { body, replyTo, gif, fileId }) {
    return tx(() => {
      const id = Number(q('INSERT INTO chat (user_id, body, created_at, reply_to, gif_url, file_id) VALUES (?,?,?,?,?,?)')
        .run(userId, body, now(), replyTo || null, gif || null, fileId || null).lastInsertRowid);
      bump(id);
      const users = activeUsers();
      const ping = new Set();
      const mentions = parseMentions(body, users);
      mentions.users.forEach((u) => ping.add(u.id));
      if (mentions.everyone) users.forEach((u) => ping.add(u.id));
      if (replyTo) { const p = q('SELECT user_id FROM chat WHERE id = ?').get(replyTo); if (p) ping.add(p.user_id); }
      ping.delete(userId);
      for (const uid of ping) q('INSERT OR IGNORE INTO chat_mentions (chat_id, user_id) VALUES (?,?)').run(id, uid);
      return id;
    });
  }
  function checkReply(raw) {
    const id = Math.floor(Number(raw) || 0);
    return id && q('SELECT 1 FROM chat WHERE id = ? AND deleted = 0').get(id) ? id : null;
  }

  app.post('/api/chat', (req, res) => {
    let body = clean(req.body?.body).slice(0, MAX_BODY);
    let gif = req.body?.gif_url ? String(req.body.gif_url) : '';
    if (gif && !gifUrlOk(gif)) return res.status(400).json({ error: 'That GIF address is not allowed.' });
    if (!gif) { // a lone GIPHY or Tenor picture link becomes a GIF
      const lone = /^(https:\/\/\S+)$/.exec(body);
      if (lone && gifUrlOk(lone[1])) { gif = lone[1]; body = ''; }
    }
    if (!body && !gif) return res.status(400).json({ error: 'empty' });
    if (flooding(req.user.id)) return res.status(429).json({ error: 'You are sending messages very fast. Wait a few seconds.' });
    const id = insertMessage(req.user.id, { body, replyTo: checkReply(req.body?.reply_to), gif });
    res.json({ message: one(id, req.user.id), rev: currentRev() });
  });

  // A message with a picture, video or file. Text fields must come before the file in the form.
  app.post('/api/chat/upload', (req, res, next) => (flooding(req.user.id) ? res.status(429).send('You are sending messages very fast. Wait a few seconds.') : next()),
    F.withChatUpload('file'), (req, res) => {
      const f = req.file;
      if (!f) return res.status(400).send('Choose a file first.');
      const [fileId] = F.saveFiles(req, { folderId: F.systemFolder('chat'), via: 'chat' });
      const body = clean(req.body?.body).slice(0, MAX_BODY);
      const id = insertMessage(req.user.id, { body, replyTo: checkReply(req.body?.reply_to), fileId });
      res.json({ message: one(id, req.user.id), rev: currentRev() });
    });

  app.post('/api/chat/:id/delete', (req, res) => {
    const m = q('SELECT * FROM chat WHERE id = ? AND deleted = 0').get(Number(req.params.id));
    if (!m || !canDelete(req, m.user_id)) return res.status(403).json({ error: 'not yours' });
    tx(() => {
      q("UPDATE chat SET deleted = 1, body = '', gif_url = NULL, file_id = NULL WHERE id = ?").run(m.id);
      q('DELETE FROM chat_reactions WHERE chat_id = ?').run(m.id);
      q('DELETE FROM chat_mentions WHERE chat_id = ?').run(m.id);
      bump(m.id);
    });
    // A picture sent in chat goes when its message goes (unless someone moved it to another folder on purpose).
    if (m.file_id) {
      const f = q('SELECT * FROM files WHERE id = ?').get(m.file_id);
      if (f && f.folder_id === F.systemFolder('chat')) F.deleteFileRow(f, req.user.id, 'chat');
    }
    res.json({ ok: true });
  });

  app.post('/api/chat/:id/react', (req, res) => {
    const emoji = String(req.body?.emoji || '');
    if (!emojiOk(emoji)) return res.status(400).json({ error: 'That is not an emoji.' });
    const m = q('SELECT id FROM chat WHERE id = ? AND deleted = 0').get(Number(req.params.id));
    if (!m) return res.status(404).json({ error: 'gone' });
    const me = req.user.id;
    const had = q('SELECT 1 FROM chat_reactions WHERE chat_id = ? AND user_id = ? AND emoji = ?').get(m.id, me, emoji);
    if (had) q('DELETE FROM chat_reactions WHERE chat_id = ? AND user_id = ? AND emoji = ?').run(m.id, me, emoji);
    else {
      const kinds = q('SELECT COUNT(DISTINCT emoji) AS n FROM chat_reactions WHERE chat_id = ?').get(m.id).n;
      const exists = q('SELECT 1 FROM chat_reactions WHERE chat_id = ? AND emoji = ?').get(m.id, emoji);
      if (!exists && kinds >= MAX_REACTION_TYPES) return res.status(400).json({ error: 'That message has as many different reactions as it can hold.' });
      q('INSERT INTO chat_reactions (chat_id, user_id, emoji, created_at) VALUES (?,?,?,?)').run(m.id, me, emoji, now());
    }
    bump(m.id);
    res.json({ message: one(m.id, me), rev: currentRev() });
  });

  return { parseMentions, gifUrlOk, emojiOk };
}

// The server-rendered bits of chat used on other pages (home page).
export function chatSnippet(m) {
  const text = m.body ? m.body.replace(/\s+/g, ' ').slice(0, 140) : m.gif_url ? 'sent a GIF' : m.file_id ? 'sent a file' : '';
  return `<b>${nameTag(m.author)}</b> ${m.body ? esc(text) : `<i class="muted">${esc(text)}</i>`}`;
}
