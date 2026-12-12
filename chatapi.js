// Family chat: replies, threads, @mentions and pings, links, emoji reactions, GIFs, polls, picture/file messages,
// voice messages, search, and "seen by" (who has read up to where).
// The browser asks "what changed since revision N?" every couple of seconds (see public/js/chat.js).
import { esc, nameTag } from './views.js';
import { lookOf } from './looks.js';
import { snippet } from './notify.js';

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

export function mountChat(app, ctx, F, { mentions, notifier, discord, polls }) {
  const { q, now, tx, page, csrfField, canDelete, onlineNames, audit } = ctx;
  const GIPHY_KEY = String(process.env.GIPHY_API_KEY || '').trim();

  // ----- revisions: every change (new message, delete, reaction) gets the next number -----
  const currentRev = () => q("SELECT value FROM meta WHERE key = 'chat_rev'").get()?.value ?? 0;
  function bump(chatId) {
    q("UPDATE meta SET value = value + 1 WHERE key = 'chat_rev'").run();
    const rev = currentRev();
    q('UPDATE chat SET updated = ? WHERE id = ?').run(rev, chatId);
    return rev;
  }
  // A vote (or the poll closing) changes the message that holds the poll, so every browser picks it up.
  polls.hooks.change.push((pollId) => { const row = q('SELECT id FROM chat WHERE poll_id = ?').get(pollId); if (row) bump(row.id); });

  // ----- what the browser receives for a message -----
  const SELECT = `SELECT c.*, u.display_name AS author, u.name_color, u.name_color2, u.name_font, u.name_effect,
                         u.avatar_file, u.avatar_ver, u.avatar_anim, u.avatar_still, u.status_emoji, u.status_text
                  FROM chat c JOIN users u ON u.id = c.user_id`;
  const marksOf = (ids) => ids.map(() => '?').join(',');
  function shape(rows, me) {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const marks = marksOf(ids);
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
      for (const p of q(`${SELECT} WHERE c.id IN (${marksOf(parentIds)})`).all(...parentIds)) parents.set(p.id, p);
    }
    const files = new Map();
    const fileIds = rows.map((r) => r.file_id).filter(Boolean);
    if (fileIds.length) {
      for (const f of q(`SELECT id, original_name, kind, size, mime FROM files WHERE id IN (${marksOf(fileIds)})`).all(...fileIds)) files.set(f.id, f);
    }
    const pinged = new Set(q(`SELECT chat_id FROM chat_mentions WHERE user_id = ? AND chat_id IN (${marks})`).all(me, ...ids).map((r) => r.chat_id));
    const pollShapes = polls.shapeMany(rows.map((r) => r.poll_id).filter(Boolean), me);
    // Thread summaries for top-level messages that have replies
    const threads = new Map();
    const topIds = rows.filter((r) => !r.thread_root && !r.deleted).map((r) => r.id);
    if (topIds.length) {
      const tm = marksOf(topIds);
      for (const t of q(`SELECT thread_root AS root, COUNT(*) AS n, MAX(id) AS last_id FROM chat WHERE thread_root IN (${tm}) AND deleted = 0 GROUP BY thread_root`).all(...topIds)) threads.set(t.root, { n: t.n, last_id: t.last_id, unread: 0, last_author: '', last_at: 0 });
      if (threads.size) {
        const lastIds = [...threads.values()].map((t) => t.last_id);
        for (const l of q(`SELECT c.id, c.thread_root, c.created_at, u.display_name FROM chat c JOIN users u ON u.id = c.user_id WHERE c.id IN (${marksOf(lastIds)})`).all(...lastIds)) {
          const t = threads.get(l.thread_root); if (t) { t.last_author = l.display_name; t.last_at = l.created_at; }
        }
        for (const u of q(`SELECT c.thread_root AS root, COUNT(*) AS n FROM chat c LEFT JOIN chat_thread_reads r ON r.root_id = c.thread_root AND r.user_id = ?
                           WHERE c.thread_root IN (${tm}) AND c.deleted = 0 AND c.user_id != ? AND c.id > COALESCE(r.read_id, 0) GROUP BY c.thread_root`).all(me, ...topIds, me)) {
          const t = threads.get(u.root); if (t) t.unread = u.n;
        }
      }
    }
    const resolve = mentions.resolver();
    return rows.map((r) => {
      if (r.deleted) return { id: r.id, deleted: true, updated: r.updated, thread_root: r.thread_root || 0 };
      const parent = r.reply_to ? parents.get(r.reply_to) : null;
      const f = r.file_id ? files.get(r.file_id) : null;
      const m = mentions.parse(r.body || '', resolve);
      const pollQ = r.poll_id ? pollShapes.get(r.poll_id)?.question : '';
      const snip = (p) => (p.body ? p.body.replace(/\s+/g, ' ').slice(0, 120) : p.gif_url ? 'GIF' : p.file_id ? 'Attachment' : p.poll_id ? 'Poll' : '');
      const look = lookOf(r);
      const th = threads.get(r.id);
      return {
        id: r.id,
        user_id: r.user_id,
        author: r.author,
        color: look.color, color2: look.color2, font: look.font, effect: look.effect,
        avatar: r.avatar_file ? `/avatar/${r.user_id}?v=${r.avatar_ver}` : '',
        avatar_still: r.avatar_file && r.avatar_anim && r.avatar_still ? `/avatar/${r.user_id}?v=${r.avatar_ver}&still=1` : '',
        status: r.status_emoji || '',
        body: r.poll_id && pollQ ? '' : r.body,
        created_at: r.created_at,
        updated: r.updated,
        thread_root: r.thread_root || 0,
        thread: th ? { n: th.n, last_author: th.last_author, last_at: th.last_at, unread: th.unread } : null,
        to_me: pinged.has(r.id),
        reply: parent ? { id: parent.id, author: parent.author, snippet: parent.deleted ? '' : snip(parent), deleted: !!parent.deleted } : (r.reply_to ? { id: r.reply_to, author: '', snippet: '', deleted: true } : null),
        gif: r.gif_url || '',
        file: f ? { id: f.id, name: f.original_name, kind: f.kind, size: f.size, url: F.fileUrl({ id: f.id, original_name: f.original_name }), page: `/media/${f.id}` } : null,
        voice: r.voice_secs != null && f ? Number(r.voice_secs) : null,
        poll: r.poll_id ? (pollShapes.get(r.poll_id) || null) : null,
        mentions: m.users.map((u) => ({ u: u.username, n: u.display_name })),
        groups: m.groups.map((g) => ({ s: g.slug, n: g.name })),
        everyone: m.everyone, here: m.here, admins: m.admins,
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
      <div class="chat-head"><h1>Family chat</h1><span id="online" class="muted"></span><button type="button" class="btn small chat-search-btn" id="search-btn" aria-expanded="false">🔍 Search</button></div>
      <div id="search-panel" class="search-panel" hidden>
        <form id="search-form" class="row" role="search"><input type="search" id="search-input" maxlength="80" placeholder="Search messages or a person's name…" aria-label="Search chat"><button class="btn small primary">Search</button><button type="button" class="btn small" id="search-close" aria-label="Close search">✕</button></form>
        <div id="search-results" class="search-results" aria-live="polite"></div>
      </div>
      <div class="chat-body">
        <section class="chat-main" id="chat-main" aria-label="Main chat">
          <div class="list-wrap">
            <div id="messages" class="messages" aria-live="polite"><p class="muted center">Loading…</p></div>
            <button type="button" id="jump" class="jump" hidden>↓ New messages</button>
          </div>
          <button type="button" id="write-main" class="write-here" hidden>💬 Write in the main chat</button>
          <div id="composer" class="composer">
        <div id="replybar" class="replybar" hidden><span>Replying to <b id="reply-name"></b>: <span id="reply-snip" class="muted"></span></span><button type="button" class="link" id="reply-cancel" aria-label="Cancel reply">✕</button></div>
        <div id="attachbar" class="replybar" hidden><span>📎 <span id="attach-name"></span></span><button type="button" class="link" id="attach-cancel" aria-label="Remove attachment">✕</button></div>
        <div id="recbar" class="recbar" hidden><span class="rec-dot" aria-hidden="true"></span><b id="rec-time">0:00</b><span class="muted small" id="rec-note">Recording… (up to 5 minutes)</span><span class="grow"></span><button type="button" class="btn small" id="rec-cancel">Cancel</button><button type="button" class="btn small primary" id="rec-send">Send ➤</button></div>
        <div id="mention-pop" class="pop mention-pop" role="listbox" hidden></div>
        <div id="emoji-pop" class="pop emoji-pop" hidden></div>
        <div id="gif-pop" class="pop gif-pop" hidden></div>
        <div id="poll-pop" class="pop poll-pop" hidden></div>
        <form id="chat-form" class="chat-form" autocomplete="off">
          <div class="tools">
            <button type="button" class="tool" id="btn-emoji" title="Emoji" aria-label="Emoji">😀</button>
            <button type="button" class="tool" id="btn-gif" title="GIF" aria-label="GIF">GIF</button>
            <button type="button" class="tool" id="btn-poll" title="Make a poll" aria-label="Make a poll">📊</button>
            <label class="tool" title="Send a picture or file" aria-label="Attach a file">📎<input type="file" id="chat-file" hidden></label>
            <button type="button" class="tool" id="btn-voice" title="Record a voice message" aria-label="Record a voice message">🎤</button>
          </div>
          <textarea id="chat-input" rows="1" maxlength="${MAX_BODY}" placeholder="Write a message… (@ to mention)" title="Enter sends, Shift+Enter adds a new line. Type @ to mention someone, or : to find an emoji."></textarea>
          <button class="btn primary" id="send">Send</button>
        </form>
          </div>
        </section>
        <section class="thread-panel" id="thread-panel" hidden aria-label="Thread">
          <div id="thread-bar" class="thread-bar"><button type="button" class="btn small" id="thread-back">← Back</button><b>🧵 Thread</b><span id="thread-info" class="muted"></span><button type="button" class="link thread-x" id="thread-close" title="Close the thread" aria-label="Close the thread">✕</button></div>
          <div id="thread-view" class="messages thread-view"></div>
          <button type="button" id="write-thread" class="write-here" hidden>🧵 Reply in this thread</button>
        </section>
      </div>
    </div>
    <script src="/static/js/emoji-picker.js" defer></script>
    <script src="/static/js/poll.js" defer></script>
    <script src="/static/js/links.js" defer></script>
    <script src="/static/js/chat.js" defer></script>`,
    }));
  });

  // ----- reading -----
  // How far everyone else has read the main chat: each person's avatar sits under the last message they have seen.
  const readers = (me) => q('SELECT id, display_name, avatar_file, avatar_ver, mention_read FROM users WHERE disabled = 0 AND id != ? AND mention_read > 0').all(me)
    .map((u) => ({ id: u.id, name: u.display_name, avatar: u.avatar_file ? `/avatar/${u.id}?v=${u.avatar_ver}` : '', seen: u.mention_read }));

  // Search old messages (main chat and threads): words in the message, or the person who wrote it.
  app.get('/api/chat/search', (req, res) => {
    const text = clean(req.query.q).slice(0, 80);
    if (text.length < 2) return res.json({ results: [] });
    const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const before = Math.floor(Number(req.query.before) || 0);
    const rows = q(`${SELECT} WHERE c.deleted = 0 AND (c.body LIKE ? ESCAPE '\\' OR u.display_name LIKE ? ESCAPE '\\') ${before ? 'AND c.id < ?' : ''} ORDER BY c.id DESC LIMIT 41`)
      .all(like, like, ...(before ? [before] : []));
    res.json({
      results: rows.slice(0, 40).map((r) => ({ id: r.id, author: r.author, user_id: r.user_id, body: r.body ? r.body.slice(0, 300) : r.file_id ? (r.voice_secs != null ? '🎤 Voice message' : '📎 Attachment') : r.gif_url ? 'GIF' : '', created_at: r.created_at, thread_root: r.thread_root || 0 })),
      more: rows.length > 40,
    });
  });

  app.get('/api/chat', (req, res) => {
    const me = req.user.id;
    const since = Math.max(0, Math.floor(Number(req.query.since) || 0));
    const before = Math.floor(Number(req.query.before) || 0);
    const online = onlineNames();
    if (before) { // scroll back for older messages
      const rows = q(`${SELECT} WHERE c.id < ? AND c.deleted = 0 AND c.thread_root IS NULL ORDER BY c.id DESC LIMIT 51`).all(before);
      return res.json({ messages: shape(rows.slice(0, 50).reverse(), me), hasMore: rows.length > 50, online });
    }
    const rev = currentRev();
    if (!since) {
      const rows = q(`${SELECT} WHERE c.deleted = 0 AND c.thread_root IS NULL ORDER BY c.id DESC LIMIT 201`).all();
      return res.json({ messages: shape(rows.slice(0, 200).reverse(), me), hasMore: rows.length > 200, rev, online, readers: readers(me) });
    }
    // Changes since the last poll. Thread replies come along too; the page files them under their thread.
    const rows = q(`${SELECT} WHERE c.updated > ? ORDER BY c.updated, c.id LIMIT 300`).all(since);
    const more = rows.length === 300;
    res.json({ messages: shape(rows, me), rev: more ? rows[rows.length - 1].updated : rev, more, online, readers: readers(me) });
  });

  // One thread: the message it hangs under, and every reply.
  app.get('/api/chat/thread/:id(\\d+)', (req, res) => {
    const me = req.user.id;
    const root = q(`${SELECT} WHERE c.id = ? AND c.thread_root IS NULL AND c.deleted = 0`).get(Number(req.params.id));
    if (!root) return res.status(404).json({ error: 'That message is gone.' });
    const rows = q(`${SELECT} WHERE c.thread_root = ? AND c.deleted = 0 ORDER BY c.id LIMIT 500`).all(root.id);
    res.json({ root: shape([root], me)[0], messages: shape(rows, me), rev: currentRev() });
  });
  app.post('/api/chat/thread/:id(\\d+)/read', (req, res) => {
    const id = Number(req.params.id);
    const last = q('SELECT COALESCE(MAX(id), 0) AS id FROM chat WHERE thread_root = ?').get(id).id;
    q('INSERT INTO chat_thread_reads (user_id, root_id, read_id) VALUES (?,?,?) ON CONFLICT(user_id, root_id) DO UPDATE SET read_id = MAX(read_id, excluded.read_id)')
      .run(req.user.id, id, last);
    notifier.markRead(req.user.id, { sql: "ref = ? OR url = ? OR url LIKE ? ESCAPE '\\'", args: [`chatthread:${id}`, `/chat?thread=${id}`, `/chat?thread=${id}&%`] });
    res.json({ ok: true });
  });

  app.get('/api/members', (req, res) => {
    res.json({
      members: q('SELECT id, username, display_name, name_color, avatar_file, avatar_ver FROM users WHERE disabled = 0 ORDER BY display_name COLLATE NOCASE').all().map((u) => ({
        id: u.id, username: u.username, name: u.display_name,
        color: lookOf(u).color,
        avatar: u.avatar_file ? `/avatar/${u.id}?v=${u.avatar_ver}` : '',
      })),
      groups: q('SELECT g.slug, g.name, (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS n FROM groups g ORDER BY g.slug').all(),
    });
  });

  app.get('/api/status', (req, res) => {
    const me = req.user.id;
    const read = q('SELECT mention_read FROM users WHERE id = ?').get(me)?.mention_read || 0;
    res.json({
      latestChat: q('SELECT COALESCE(MAX(id),0) AS id FROM chat WHERE deleted = 0 AND thread_root IS NULL AND user_id != ?').get(me).id,
      mentions: q(`SELECT COUNT(*) AS n FROM chat_mentions m JOIN chat c ON c.id = m.chat_id WHERE m.user_id = ? AND m.chat_id > ? AND c.deleted = 0`).get(me, read).n,
      now: now(),
      notif: { unread: notifier.unreadCount(me), latest: q('SELECT COALESCE(MAX(updated_at), 0) AS t FROM notifications WHERE user_id = ? AND read_at IS NULL').get(me).t },
    });
  });

  app.post('/api/chat/read', (req, res) => {
    q('UPDATE users SET mention_read = (SELECT COALESCE(MAX(id),0) FROM chat) WHERE id = ?').run(req.user.id);
    // The alerts for things in the main chat are read now; thread alerts wait until that thread is opened.
    notifier.markRead(req.user.id, { sql: "url = '/chat' OR url LIKE '/chat?m=%'" });
    res.json({ ok: true, unread: notifier.unreadCount(req.user.id) });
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

  // Stores a message and its mentions, moves the change counter on, and tells the people it concerns.
  // Returns the new message id.
  function insertMessage(user, { body, replyTo, gif, fileId, threadRoot, pollId, pollQuestion, voiceSecs = null }) {
    const userId = user.id;
    const parsed = mentions.parse(body);
    const targets = mentions.targets(parsed, userId);
    let parentAuthor = 0;
    const id = tx(() => {
      const id = Number(q('INSERT INTO chat (user_id, body, created_at, reply_to, gif_url, file_id, thread_root, poll_id, voice_secs) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(userId, body, now(), replyTo || null, gif || null, fileId || null, threadRoot || null, pollId || null, voiceSecs).lastInsertRowid);
      bump(id);
      if (threadRoot) {
        bump(threadRoot); // the message above the thread shows "N replies"
        q('INSERT INTO chat_thread_reads (user_id, root_id, read_id) VALUES (?,?,?) ON CONFLICT(user_id, root_id) DO UPDATE SET read_id = MAX(read_id, excluded.read_id)').run(userId, threadRoot, id);
      }
      const ping = new Set(targets.keys());
      if (replyTo) { const p = q('SELECT user_id FROM chat WHERE id = ?').get(replyTo); if (p) { parentAuthor = p.user_id; ping.add(p.user_id); } }
      ping.delete(userId);
      for (const uid of ping) q('INSERT OR IGNORE INTO chat_mentions (chat_id, user_id) VALUES (?,?)').run(id, uid);
      return id;
    });

    // ---- alerts ----
    try {
      const name = user.display_name;
      const text = snippet(body || pollQuestion || (gif ? 'sent a GIF' : voiceSecs != null ? '🎤 sent a voice message' : fileId ? 'sent a file' : ''));
      const url = threadRoot ? `/chat?thread=${threadRoot}&m=${id}` : `/chat?m=${id}`;
      const told = new Set();
      const buckets = new Map();
      for (const [uid, why] of targets) buckets.set(why, [...(buckets.get(why) || []), uid]);
      for (const [why, ids] of buckets) {
        for (const uid of notifier.notify({ to: ids, type: 'mention', actor: userId, title: `${mentions.titleFor(name, why)}${threadRoot ? ' in a thread' : ''}`, body: text, url, ref: `chat:${id}`, urgent: true })) told.add(uid);
      }
      if (parentAuthor && parentAuthor !== userId && !told.has(parentAuthor)) {
        for (const uid of notifier.notify({ to: [parentAuthor], type: 'reply', actor: userId, title: `${name} replied to your message`, body: text, url, ref: `chat:${id}` })) told.add(uid);
      }
      if (threadRoot) {
        const people = new Set([q('SELECT user_id FROM chat WHERE id = ?').get(threadRoot)?.user_id, ...q('SELECT DISTINCT user_id FROM chat WHERE thread_root = ? AND deleted = 0').all(threadRoot).map((r) => r.user_id)].filter(Boolean));
        const to = [...people].filter((uid) => uid !== userId && !told.has(uid));
        for (const uid of notifier.notify({
          to, type: 'reply', actor: userId, title: (n) => (n > 1 ? `${n} new replies in a thread you are in` : `${name} replied in a thread you are in`),
          body: `${name}: ${text}`, url, ref: `chatthread:${threadRoot}`, merge: true, pushEvery: 30_000,
        })) told.add(uid);
      } else if (!pollId) {
        const everyone = mentions.users().map((u) => u.id).filter((uid) => uid !== userId && !told.has(uid));
        notifier.notify({
          to: everyone, type: 'chat', actor: userId, title: (n) => (n > 1 ? `${n} new chat messages` : `${name} in chat`),
          body: `${name}: ${text}`, url: '/chat', ref: 'chat', merge: true, pushEvery: 120_000,
        });
      }
      if (parsed.everyone) discord.post('everyone', { title: `📣 ${name} pinged @everyone in chat`, text: snippet(body, 300), url, author: name });
      return { id, told };
    } catch (e) { console.error('chat alerts failed:', e.message); }
    return { id, told: new Set() };
  }
  function checkReply(raw) {
    const id = Math.floor(Number(raw) || 0);
    return id && q('SELECT 1 FROM chat WHERE id = ? AND deleted = 0').get(id) ? id : null;
  }
  // A thread hangs under a top-level message that still exists.
  function checkRoot(raw) {
    const id = Math.floor(Number(raw) || 0);
    return id && q('SELECT 1 FROM chat WHERE id = ? AND deleted = 0 AND thread_root IS NULL').get(id) ? id : null;
  }
  const bad = (res, msg, status = 400) => res.status(status).json({ error: msg });

  app.post('/api/chat', (req, res) => {
    let body = clean(req.body?.body).slice(0, MAX_BODY);
    let gif = req.body?.gif_url ? String(req.body.gif_url) : '';
    if (gif && !gifUrlOk(gif)) return bad(res, 'That GIF address is not allowed.');
    if (!gif) { // a lone GIPHY or Tenor picture link becomes a GIF
      const lone = /^(https:\/\/\S+)$/.exec(body);
      if (lone && gifUrlOk(lone[1])) { gif = lone[1]; body = ''; }
    }
    if (!body && !gif) return bad(res, 'empty');
    const root = req.body?.thread_root ? checkRoot(req.body.thread_root) : null;
    if (req.body?.thread_root && !root) return bad(res, 'That thread is gone.', 404);
    if (flooding(req.user.id)) return bad(res, 'You are sending messages very fast. Wait a few seconds.', 429);
    const { id } = insertMessage(req.user, { body, replyTo: checkReply(req.body?.reply_to), gif, threadRoot: root });
    res.json({ message: one(id, req.user.id), rev: currentRev() });
  });

  // A message with a picture, video or file. Text fields must come before the file in the form.
  app.post('/api/chat/upload', (req, res, next) => (flooding(req.user.id) ? res.status(429).send('You are sending messages very fast. Wait a few seconds.') : next()),
    F.withChatUpload('file'), (req, res) => {
      const f = req.file;
      if (!f) return res.status(400).send('Choose a file first.');
      const root = req.body?.thread_root ? checkRoot(req.body.thread_root) : null;
      const [fileId] = F.saveFiles(req, { folderId: F.systemFolder('chat'), via: 'chat' });
      const body = clean(req.body?.body).slice(0, MAX_BODY);
      // A voice message is an audio file recorded in the page, with its length.
      const secs = Number(req.body?.voice_secs);
      const voiceSecs = req.body?.voice === '1' && /^audio\//.test(f.mimetype || '') ? (Number.isFinite(secs) ? Math.min(Math.max(secs, 0), 600) : 0) : null;
      const { id } = insertMessage(req.user, { body, replyTo: checkReply(req.body?.reply_to), fileId, threadRoot: root, voiceSecs });
      res.json({ message: one(id, req.user.id), rev: currentRev() });
    });

  // A poll in chat
  app.post('/api/chat/poll', (req, res) => {
    const r = polls.parseInput(req.body || {});
    if (r.error) return bad(res, r.error);
    const root = req.body?.thread_root ? checkRoot(req.body.thread_root) : null;
    if (flooding(req.user.id)) return bad(res, 'You are sending messages very fast. Wait a few seconds.', 429);
    const pollId = polls.create(r.poll, req.user.id);
    const { id, told } = insertMessage(req.user, { body: r.poll.question, pollId, pollQuestion: r.poll.question, threadRoot: root });
    const url = root ? `/chat?thread=${root}&m=${id}` : `/chat?m=${id}`;
    const others = mentions.users().map((u) => u.id).filter((uid) => uid !== req.user.id && !told.has(uid));
    notifier.notify({ to: others, type: 'poll', actor: req.user.id, title: `${req.user.display_name} started a poll`, body: r.poll.question, url, ref: `poll:${pollId}` });
    discord.post('poll', { title: `📊 ${req.user.display_name} started a poll: ${r.poll.question}`, text: r.poll.options.map((o) => `• ${o}`).join('\n'), url, author: req.user.display_name });
    res.json({ message: one(id, req.user.id), rev: currentRev() });
  });

  // Soft delete: the row stays (so the change reaches every browser) but its content is gone.
  function removeMessage(m, actorId) {
    tx(() => {
      q("UPDATE chat SET deleted = 1, body = '', gif_url = NULL, file_id = NULL, poll_id = NULL WHERE id = ?").run(m.id);
      q('DELETE FROM chat_reactions WHERE chat_id = ?').run(m.id);
      q('DELETE FROM chat_mentions WHERE chat_id = ?').run(m.id);
      bump(m.id);
      if (m.thread_root) bump(m.thread_root);
    });
    if (m.poll_id) q('DELETE FROM polls WHERE id = ?').run(m.poll_id);
    // A picture sent in chat goes when its message goes (unless someone moved it to another folder on purpose).
    if (m.file_id) {
      const f = q('SELECT * FROM files WHERE id = ?').get(m.file_id);
      if (f && f.folder_id === F.systemFolder('chat')) F.deleteFileRow(f, actorId, 'chat');
    }
  }
  app.post('/api/chat/:id(\\d+)/delete', (req, res) => {
    const m = q('SELECT * FROM chat WHERE id = ? AND deleted = 0').get(Number(req.params.id));
    if (!m || !canDelete(req, m.user_id)) return res.status(403).json({ error: 'not yours' });
    removeMessage(m, req.user.id);
    // Taking away the message a thread hangs under takes the thread with it.
    if (!m.thread_root) for (const r of q('SELECT * FROM chat WHERE thread_root = ? AND deleted = 0').all(m.id)) removeMessage(r, req.user.id);
    res.json({ ok: true });
  });

  app.post('/api/chat/:id(\\d+)/react', (req, res) => {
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

  return { gifUrlOk, emojiOk, bump };
}

// The server-rendered bits of chat used on other pages (home page).
export function chatSnippet(m) {
  const text = m.body ? m.body.replace(/\s+/g, ' ').slice(0, 140) : m.gif_url ? 'sent a GIF' : m.voice_secs != null ? '🎤 sent a voice message' : m.file_id ? 'sent a file' : m.poll_id ? 'started a poll' : '';
  return `<b>${nameTag(m.author)}</b> ${m.body ? esc(text) : `<i class="muted">${esc(text)}</i>`}`;
}
