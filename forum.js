// The forum: boards (General, Plans, Recipes...), threads with pinned and locked options, polls, @mentions and alerts.
// Also: NEW markers for what you have not read, following or muting a thread, editing posts and titles, quoting,
// emoji reactions, view counts, sorting and paging, forum search, and picking several threads at once to tidy up.
import fs from 'node:fs';
import { esc, when, avatar, nameTag, fullTime } from './views.js';
import { richWithMentions } from './mentions.js';
import { snippet } from './notify.js';
import { reactionSummary, toggleReaction, reactionBar } from './reactions.js';

const clipTitle = (s, n = 50) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
export const POLL_HOURS = [[0, 'Never (I will close it myself)'], [1, 'In 1 hour'], [6, 'In 6 hours'], [24, 'In 1 day'], [72, 'In 3 days'], [168, 'In 1 week']];
const PER_PAGE = 30;
const THREAD_SORTS = {
  active: ['Latest activity', 't.last_activity DESC'],
  new: ['Newest threads', 't.created_at DESC'],
  old: ['Oldest threads', 't.created_at ASC'],
  replies: ['Most replies', 'replies DESC, t.last_activity DESC'],
  views: ['Most viewed', 't.views DESC, t.last_activity DESC'],
  title: ['Title (A to Z)', 't.title COLLATE NOCASE'],
};

export function pollFormHtml(prefix = 'poll') {
  return `<details class="poll-form">
    <summary>📊 Add a poll</summary>
    <div class="stack">
      <label>Question <span class="muted small">(leave empty to use the title)</span><input name="${prefix}_question" maxlength="200" placeholder="e.g. Which weekend works for the picnic?"></label>
      <label>Choices <span class="muted small">(one per line, 2 to 10)</span><textarea name="${prefix}_options" rows="4" maxlength="1200" placeholder="Saturday&#10;Sunday&#10;Neither"></textarea></label>
      <div class="row">
        <label class="check"><input type="checkbox" name="${prefix}_multiple" value="1"> Allow more than one choice</label>
        <label class="check"><input type="checkbox" name="${prefix}_anonymous" value="1"> Anonymous (hide who voted)</label>
      </div>
      <label>Closes <select name="${prefix}_hours">${POLL_HOURS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>
    </div>
  </details>`;
}

// Safe HTML for a forum post: lines that start with "> " become a quote box; the rest is links, @mentions and line breaks.
function postHtml(body, resolve, meId) {
  const lines = String(body ?? '').split(/\r?\n/);
  const out = []; let quote = []; let text = [];
  const flushText = () => {
    const t = text.join('\n').replace(/^(\s*\n)+|(\n\s*)+$/g, '');
    if (t) out.push(`<div>${richWithMentions(t, resolve, esc, { meId })}</div>`);
    text = [];
  };
  const flushQuote = () => {
    if (!quote.length) return;
    const first = /^\*\*(.{1,60}?) wrote:\*\*$/.exec(quote[0]);
    const who = first ? quote.shift() && first[1] : '';
    out.push(`<blockquote class="quote">${who ? `<cite>${esc(who)} wrote:</cite>` : ''}${richWithMentions(quote.join('\n'), resolve, esc, { meId })}</blockquote>`);
    quote = [];
  };
  for (const l of lines) {
    if (/^>\s?/.test(l)) { flushText(); quote.push(l.replace(/^>\s?/, '')); } else { flushQuote(); text.push(l); }
  }
  flushQuote(); flushText();
  return out.join('');
}

export function mountForum(app, ctx, F, { mentions, notifier, discord, polls }) {
  const { q, now, tx, page, csrfField, canDelete, requireAdmin, audit } = ctx;
  const { withUpload, saveFiles, attachmentsHtml, uploadInput, systemFolder } = F;

  // ----- reading position: NEW markers -----
  const unreadSince = () => q("SELECT value FROM meta WHERE key = 'forum_unread_since'").get()?.value || 0;
  const cutoffFor = (uid) => Math.max(unreadSince(), q('SELECT forum_seen_at FROM users WHERE id = ?').get(uid)?.forum_seen_at || 0);
  const lastPostId = (tid) => q('SELECT MAX(id) AS id FROM posts WHERE thread_id = ?').get(tid)?.id || 0;
  const markRead = (uid, tid, pid = lastPostId(tid)) => q(`INSERT INTO thread_reads (user_id, thread_id, last_post_id) VALUES (?,?,?)
      ON CONFLICT(user_id, thread_id) DO UPDATE SET last_post_id = MAX(last_post_id, excluded.last_post_id)`).run(uid, tid, pid);
  // "Is there something here I have not seen?" as SQL, for the thread lists. Numbers only, so it is safe to build.
  const UNREAD = (uid, cutoff) => `(t.last_activity > ${Number(cutoff)} AND COALESCE((SELECT r.last_post_id FROM thread_reads r WHERE r.user_id = ${Number(uid)} AND r.thread_id = t.id), 0) < (SELECT MAX(p.id) FROM posts p WHERE p.thread_id = t.id))`;
  const followMode = (uid, tid) => q('SELECT mode FROM thread_follows WHERE user_id = ? AND thread_id = ?').get(uid, tid)?.mode || '';

  const boards = (uid = 0) => q(`SELECT b.*, (SELECT COUNT(*) FROM threads t WHERE t.board_id = b.id) AS n_threads,
                          (SELECT COUNT(*) FROM posts p JOIN threads t ON t.id = p.thread_id WHERE t.board_id = b.id) AS n_posts,
                          (SELECT MAX(last_activity) FROM threads t WHERE t.board_id = b.id) AS last_activity,
                          (SELECT t.id FROM threads t WHERE t.board_id = b.id ORDER BY t.last_activity DESC LIMIT 1) AS last_tid,
                          (SELECT t.title FROM threads t WHERE t.board_id = b.id ORDER BY t.last_activity DESC LIMIT 1) AS last_title
                          ${uid ? `, (SELECT COUNT(*) FROM threads t WHERE t.board_id = b.id AND ${UNREAD(uid, cutoffFor(uid))}) AS n_unread` : ''}
                          FROM boards b ORDER BY b.position, b.id`).all();
  const defaultBoard = () => q('SELECT * FROM boards WHERE is_default = 1').get() || q('SELECT * FROM boards ORDER BY position, id LIMIT 1').get();
  const boardById = (id) => q('SELECT * FROM boards WHERE id = ?').get(Number(id));
  const canStartIn = (req, b) => !!b && (!b.admin_only || req.user.is_admin === 1);

  // Who may add and change boards: admins always. An admin can also let every member add boards;
  // members can then rename or delete only the boards they added themselves.
  const getSetting = (k) => q('SELECT value FROM settings WHERE key = ?').get(k)?.value;
  const putSetting = (k, v) => q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
  const boardsOpen = () => getSetting('boards_open') === '1';
  const canAddBoard = (req) => !!req.user.is_admin || boardsOpen();
  const canEditBoard = (req, b) => !!req.user.is_admin || (boardsOpen() && !b.is_default && b.created_by === req.user.id);

  const cleanOne = (s, n) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  const boardFields = (req) => ({ icon: cleanOne(req.body.icon, 8), name: cleanOne(req.body.name, 40), description: cleanOne(req.body.description, 120), admin_only: req.body.admin_only === '1' ? 1 : 0 });
  const nameTaken = (name, exceptId = 0) => q('SELECT 1 FROM boards WHERE name = ? AND id != ?').get(name, exceptId);
  const boardInputs = (b = {}, req = null) => `
        <input name="icon" maxlength="8" value="${esc(b.icon || '')}" placeholder="🍳" class="icon-in" aria-label="Emoji">
        <input name="name" required maxlength="40" value="${esc(b.name || '')}" placeholder="Name, e.g. Recipes" aria-label="Board name" data-focus>
        <input name="description" maxlength="120" value="${esc(b.description || '')}" placeholder="One line about it (optional)" class="grow" aria-label="Description">
        ${req?.user.is_admin ? `<label class="check small" title="Like an announcements board: everyone can still reply"><input type="checkbox" name="admin_only" value="1"${b.admin_only ? ' checked' : ''}> 📢 Only admins start threads</label>` : ''}`;
  const banner = ({ msg = '', error = '' } = {}) => `${msg ? `<p class="ok">${esc(msg)}</p>` : ''}${error ? `<p class="error">${esc(error)}</p>` : ''}`;
  // Short fixed messages after a change (the address only carries a code, never text).
  const NOTES = {
    added: 'Board added. Be the first to start a thread in it.', saved: 'Board saved.', deleted: 'Board deleted. Its threads moved to the main board.',
    read: 'Everything is marked as read.', bulk: 'Done.', gone: 'Thread deleted.',
  };

  // The three changes, shared by the Forum pages and the admin page. Each returns { error } or the result.
  function addBoard(req) {
    const f = boardFields(req);
    if (!f.name) return { error: 'A board needs a name.' };
    if (nameTaken(f.name)) return { error: `There is already a board called "${f.name}".` };
    const pos = (q('SELECT MAX(position) AS m FROM boards').get().m ?? -1) + 1;
    const id = Number(q('INSERT INTO boards (name, description, icon, position, created_by, created_at, admin_only) VALUES (?,?,?,?,?,?,?)').run(f.name, f.description, f.icon, pos, req.user.id, now(), req.user.is_admin ? f.admin_only : 0).lastInsertRowid);
    audit(req.user.id, 'board_add', id, { name: f.name });
    return { id };
  }
  function changeBoard(req, b) {
    const f = boardFields(req);
    if (!f.name) return { error: 'A board needs a name.' };
    if (nameTaken(f.name, b.id)) return { error: `There is already a board called "${f.name}".` };
    q('UPDATE boards SET name = ?, description = ?, icon = ?, admin_only = ? WHERE id = ?').run(f.name, f.description, f.icon, req.user.is_admin ? f.admin_only : b.admin_only, b.id);
    audit(req.user.id, 'board_edit', b.id, { name: f.name, from: b.name });
    return {};
  }
  function dropBoard(req, b) {
    if (b.is_default) return { error: 'The main board cannot be deleted. Make another board the main one first.' };
    const to = q('SELECT id FROM boards WHERE id != ? ORDER BY is_default DESC, position, id LIMIT 1').get(b.id);
    if (!to) return { error: 'The last board cannot be deleted.' };
    const moved = q('SELECT COUNT(*) AS n FROM threads WHERE board_id = ?').get(b.id).n;
    tx(() => { q('UPDATE threads SET board_id = ? WHERE board_id = ?').run(to.id, b.id); q('DELETE FROM boards WHERE id = ?').run(b.id); });
    audit(req.user.id, 'board_delete', b.id, { name: b.name, moved });
    return {};
  }

  const THREADS = (uid) => `SELECT t.*, u.display_name AS author, b.name AS board_name, b.icon AS board_icon,
      (SELECT COUNT(*) FROM posts p WHERE p.thread_id = t.id) - 1 AS replies,
      (SELECT u2.display_name FROM posts p JOIN users u2 ON u2.id = p.user_id WHERE p.thread_id = t.id ORDER BY p.id DESC LIMIT 1) AS last_author,
      EXISTS(SELECT 1 FROM polls pl WHERE pl.thread_id = t.id) AS has_poll,
      ${UNREAD(uid, cutoffFor(uid))} AS unread,
      (SELECT mode FROM thread_follows tf WHERE tf.thread_id = t.id AND tf.user_id = ${Number(uid)}) AS follow
      FROM threads t JOIN users u ON u.id = t.user_id LEFT JOIN boards b ON b.id = t.board_id`;

  const threadRow = (req, t, { showBoard = false, select = false } = {}) => `
      <li class="card thread-row${t.pinned ? ' pinned' : ''}${t.unread ? ' unread' : ''}" data-sel-item>
        ${select ? `<label class="sel-box" title="Select"><input type="checkbox" name="tids" value="${t.id}" form="thread-bulk" data-mine="${canDelete(req, t.user_id) ? 1 : 0}" aria-label="Select ${esc(t.title)}"></label>` : ''}
        ${avatar(t.author)}
        <div class="grow"><a class="thread-title" href="/forum/${t.id}">${t.pinned ? '<span title="Pinned">📌</span> ' : ''}${t.locked ? '<span title="Locked">🔒</span> ' : ''}${t.has_poll ? '<span title="Has a poll">📊</span> ' : ''}${esc(t.title)}</a>
        ${t.unread ? ` <a class="new-tag" href="/forum/${t.id}/new" title="Jump to what is new">NEW</a>` : ''}${t.follow === 'follow' ? ' <span class="muted small" title="You follow this thread">🔔</span>' : t.follow === 'mute' ? ' <span class="muted small" title="You muted this thread">🔕</span>' : ''}
        <div class="muted">Started by ${nameTag(t.author)} · ${when(t.created_at)}${showBoard && t.board_name ? ` · <a href="/forum/board/${t.board_id}">${esc(t.board_icon)} ${esc(t.board_name)}</a>` : ''}</div></div>
        <div class="thread-meta"><b>${t.replies}</b> repl${t.replies === 1 ? 'y' : 'ies'} <span class="muted small" title="Views">· 👁 ${t.views}</span><div class="muted">${t.replies ? `${esc(t.last_author)}, ` : ''}${when(t.last_activity)}</div></div>
      </li>`;

  const newThreadForm = (req, boardId) => {
    const list = boards().filter((b) => canStartIn(req, b));
    const pick = list.some((b) => b.id === boardId) ? boardId : list[0]?.id;
    return `
    <form id="new-thread" class="card stack" method="post" action="/forum" enctype="multipart/form-data" data-upload hidden>
      ${csrfField(req)}
      <label>Board<select name="board_id">${list.map((b) => `<option value="${b.id}"${b.id === pick ? ' selected' : ''}>${esc(b.icon)} ${esc(b.name)}</option>`).join('')}</select></label>
      <label>Title<input name="title" required maxlength="140" placeholder="What's it about?"></label>
      <label>Message <span class="muted small">(type @ to mention someone; start a line with &gt; to quote)</span><textarea name="body" required rows="5" maxlength="20000" data-mentions></textarea></label>
      ${uploadInput()}
      ${pollFormHtml()}
      ${req.user.is_admin ? '<label class="check"><input type="checkbox" name="pin" value="1"> 📌 Pin it to the top of the board</label>' : ''}
      <div><button class="btn primary">Post thread</button></div>
    </form>
    <script src="/static/js/mention-pop.js" defer></script>`;
  };

  const searchBox = (val = '', boardId = 0) => `<form class="row search forum-search" method="get" action="/forum/search">
      ${boardId ? `<input type="hidden" name="board" value="${boardId}">` : ''}
      <input type="search" name="q" value="${esc(val)}" maxlength="80" placeholder="Search ${boardId ? 'this board' : 'the forum'}: titles and posts…" aria-label="Search the forum">
      <button class="btn small">Search</button></form>`;

  // Several threads at once: pin, lock, move or delete. Admins can do all of it; members can delete their own threads.
  const bulkBar = (req, back) => `
    <form id="thread-bulk" class="bulk-bar" method="post" action="/forum/bulk" hidden>
      ${csrfField(req)}<input type="hidden" name="back" value="${esc(back)}">
      <div class="bulk-top"><b class="bulk-count">0 selected</b>
        <button type="button" class="btn small" data-select-all-btn>Select all</button>
        <button type="button" class="btn small" data-select-none>Clear</button>
        <button type="button" class="btn small bulk-close" data-select-mode aria-label="Stop selecting">✕</button></div>
      <div class="bulk-actions">
        <button class="btn small" name="action" value="read">✓ Mark read</button>
        <button class="btn small" name="action" value="follow">🔔 Follow</button>
        <button class="btn small" name="action" value="mute">🔕 Mute</button>
        ${req.user.is_admin ? `<button class="btn small" name="action" value="pin">📌 Pin</button>
        <button class="btn small" name="action" value="unpin">Unpin</button>
        <button class="btn small" name="action" value="lock">🔒 Lock</button>
        <button class="btn small" name="action" value="unlock">Unlock</button>
        <span class="row"><select name="board_id" aria-label="Move to board">${boards().map((b) => `<option value="${b.id}">${esc(b.icon)} ${esc(b.name)}</option>`).join('')}</select><button class="btn small" name="action" value="move">Move</button></span>` : ''}
        <button class="btn small danger" name="action" value="delete" data-bulk-delete>🗑 Delete</button>
      </div>
      <p class="muted small bulk-mine" hidden></p>
    </form>
    <script src="/static/js/forum.js" defer></script>`;

  // ----- boards overview -----
  function forumHome(req, note = {}) {
    const uid = req.user.id;
    const list = boards(uid);
    const pinned = q(`${THREADS(uid)} WHERE t.pinned = 1 ORDER BY t.last_activity DESC LIMIT 5`).all();
    const latest = q(`${THREADS(uid)} WHERE t.id NOT IN (${pinned.map((t) => Number(t.id)).join(',') || 0}) ORDER BY t.last_activity DESC LIMIT 10`).all();
    const unreadTotal = list.reduce((a, b) => a + (b.n_unread || 0), 0);
    const canAdd = canAddBoard(req);
    return page(req, {
      title: 'Forum', active: 'forum', body: `
    <div class="page-head"><h1>Forum</h1><span class="row">${req.user.is_admin ? '<a class="btn small" href="/admin/boards">⚙ Manage boards</a>' : ''}${canAdd ? '<button type="button" class="btn small" data-toggle="#new-board">＋ New board</button>' : ''}<button type="button" class="btn primary" data-toggle="#new-thread">Start a thread</button></span></div>
    ${banner(note)}
    <div class="row between forum-tools">${searchBox()}
      ${unreadTotal ? `<form method="post" action="/forum/read-all">${csrfField(req)}<button class="btn small">✓ Mark everything read (${unreadTotal} new)</button></form>` : '<span class="muted small">You are all caught up.</span>'}</div>
    ${canAdd ? `<form id="new-board" class="card row board-form" method="post" action="/forum/boards"${note.error && note.values ? '' : ' hidden'}>${csrfField(req)}
      ${boardInputs(note.values, req)}
      <button class="btn primary">Add board</button></form>` : ''}
    ${newThreadForm(req, defaultBoard().id)}
    <div class="board-grid">${list.map((b) => `
      <a class="card board${b.n_unread ? ' has-new' : ''}" href="/forum/board/${b.id}">
        <span class="board-ico" aria-hidden="true">${esc(b.icon) || '💬'}</span>
        <span class="grow"><b>${esc(b.name)}</b>${b.admin_only ? ' <span class="muted small" title="Only admins start threads here">📢</span>' : ''}${b.n_unread ? ` <span class="count-badge" title="Threads with something new">${b.n_unread}</span>` : ''}${b.description ? `<span class="muted block">${esc(b.description)}</span>` : ''}
          ${b.last_title ? `<span class="muted small block board-last">Latest: ${esc(clipTitle(b.last_title, 40))}</span>` : ''}</span>
        <span class="muted small nowrap">${b.n_threads} thread${b.n_threads === 1 ? '' : 's'}<br>${b.n_posts} post${b.n_posts === 1 ? '' : 's'}${b.last_activity ? `<br>${when(b.last_activity)}` : ''}</span>
      </a>`).join('')}</div>
    ${pinned.length ? `<h2 class="sect">📌 Pinned</h2><ul class="threads">${pinned.map((t) => threadRow(req, t, { showBoard: true })).join('')}</ul>` : ''}
    <h2 class="sect">Latest threads</h2>
    ${latest.length ? `<ul class="threads">${latest.map((t) => threadRow(req, t, { showBoard: true })).join('')}</ul>` : '<p class="muted center">No threads yet. Start the first one!</p>'}`,
    });
  }
  const noteFor = (req, allowed) => { const k = String(req.query.note || ''); return allowed.includes(k) ? { msg: NOTES[k] } : {}; };
  app.get('/forum', (req, res) => res.send(forumHome(req, noteFor(req, ['deleted', 'read', 'gone']))));

  app.post('/forum/read-all', (req, res) => {
    q('UPDATE users SET forum_seen_at = ? WHERE id = ?').run(now(), req.user.id);
    q('DELETE FROM thread_reads WHERE user_id = ?').run(req.user.id);
    try { notifier.markRead(req.user.id, { sql: "url LIKE '/forum/%'" }); } catch (e) { console.error('forum alert clear failed:', e.message); }
    const back = String(req.body.back || '');
    res.redirect(/^\/forum\/board\/\d+$/.test(back) ? `${back}?note=read` : '/forum?note=read');
  });

  function boardPage(req, b, note = {}) {
    const uid = req.user.id;
    const sort = THREAD_SORTS[req.query.sort] ? req.query.sort : 'active';
    const show = ['new', 'mine', 'following'].includes(req.query.show) ? req.query.show : '';
    const pageNo = Math.max(1, Number(req.query.p) || 1);
    const where = ['t.board_id = ?']; const args = [b.id];
    if (show === 'new') where.push(UNREAD(uid, cutoffFor(uid)));
    if (show === 'mine') { where.push('(t.user_id = ? OR EXISTS(SELECT 1 FROM posts p WHERE p.thread_id = t.id AND p.user_id = ?))'); args.push(uid, uid); }
    if (show === 'following') { where.push("EXISTS(SELECT 1 FROM thread_follows tf WHERE tf.thread_id = t.id AND tf.user_id = ? AND tf.mode = 'follow')"); args.push(uid); }
    const rows = q(`${THREADS(uid)} WHERE ${where.join(' AND ')} ORDER BY t.pinned DESC, ${THREAD_SORTS[sort][1]} LIMIT ? OFFSET ?`).all(...args, PER_PAGE + 1, (pageNo - 1) * PER_PAGE);
    const more = rows.length > PER_PAGE; const threads = rows.slice(0, PER_PAGE);
    const canEdit = canEditBoard(req, b);
    const n = q('SELECT COUNT(*) AS n FROM threads WHERE board_id = ?').get(b.id).n;
    const main = defaultBoard();
    const link = (o) => { const p = new URLSearchParams(); const st = { sort: sort === 'active' ? '' : sort, show, p: '', ...o }; for (const [k, v] of Object.entries(st)) if (v) p.set(k, v); const s = p.toString(); return `/forum/board/${b.id}${s ? `?${s}` : ''}`; };
    const here = link({ p: pageNo > 1 ? String(pageNo) : '' });
    const canStart = canStartIn(req, b);
    return page(req, {
      title: b.name, active: 'forum', body: `
    <p><a href="/forum" class="muted">← Forum</a></p>
    <div class="page-head"><div><h1>${esc(b.icon)} ${esc(b.name)}</h1>${b.description ? `<p class="muted">${esc(b.description)}</p>` : ''}${b.admin_only ? '<p class="muted small">📢 Only admins start threads here. Everyone can reply.</p>' : ''}</div>
      <span class="row">${canEdit ? '<button type="button" class="btn small" data-toggle="#edit-board">✎ Edit board</button>' : ''}${threads.length ? '<button type="button" class="btn small" data-select-mode aria-pressed="false">☑ Select</button>' : ''}${canStart ? '<button type="button" class="btn primary" data-toggle="#new-thread">Start a thread</button>' : ''}</span></div>
    ${banner(note)}
    ${canEdit ? `<div id="edit-board" class="card stack"${note.error ? '' : ' hidden'}>
      <h2>Edit this board</h2>
      <form method="post" action="/forum/board/${b.id}/edit" class="row board-form">${csrfField(req)}
        ${boardInputs(note.values || b, req)}
        <button class="btn primary">Save</button></form>
      ${b.is_default
    ? `<p class="muted small">This is the main board, so it cannot be deleted.${req.user.is_admin ? ' To delete it, make another board the main one first on <a href="/admin/boards">Manage boards</a>.' : ''}</p>`
    : `<form method="post" action="/forum/board/${b.id}/delete" class="row" data-confirm="${esc(`Delete the board "${b.name}"? ${n ? `Its ${n} thread${n === 1 ? '' : 's'} move${n === 1 ? 's' : ''} to ${main.name}.` : 'It has no threads.'} Nothing is lost.`)}">${csrfField(req)}
        <button class="btn small danger">🗑 Delete this board</button>
        <span class="muted small">${n ? `Its ${n} thread${n === 1 ? '' : 's'} move${n === 1 ? 's' : ''} to ${esc(main.name)}. Nothing is lost.` : 'It has no threads.'}</span></form>`}
    </div>` : ''}
    ${canStart ? newThreadForm(req, b.id) : ''}
    <div class="row between forum-tools">${searchBox('', b.id)}
      <form method="get" action="/forum/board/${b.id}" class="row">${show ? `<input type="hidden" name="show" value="${show}">` : ''}
        <select name="sort" aria-label="Sort threads" data-autosubmit>${Object.entries(THREAD_SORTS).map(([k, [l]]) => `<option value="${k}"${k === sort ? ' selected' : ''}>${l}</option>`).join('')}</select></form></div>
    <nav class="tabs">${[['', 'All threads'], ['new', 'New to me'], ['mine', "I'm in"], ['following', 'Following']].map(([k, l]) => `<a href="${link({ show: k })}" class="${k === show ? 'on' : ''}">${l}</a>`).join('')}</nav>
    ${threads.length ? `<ul class="threads">${threads.map((t) => threadRow(req, t, { select: true })).join('')}</ul>` : `<p class="muted center">${show ? 'Nothing here right now.' : `No threads in this board yet.${canStart ? ' Start the first one!' : ''}`}</p>`}
    ${(pageNo > 1 || more) ? `<div class="pager">${pageNo > 1 ? `<a class="btn small" href="${link({ p: pageNo - 1 > 1 ? String(pageNo - 1) : '' })}">‹ Back</a>` : '<span></span>'}<span class="muted">Page ${pageNo}</span>${more ? `<a class="btn small" href="${link({ p: String(pageNo + 1) })}">More ›</a>` : '<span></span>'}</div>` : ''}
    ${threads.length ? bulkBar(req, here) : ''}`,
    });
  }
  const noBoard = (req, res) => res.status(404).send(page(req, { title: 'Not found', active: 'forum', body: '<p>That board does not exist. <a href="/forum">Back to the forum</a></p>' }));
  app.get('/forum/board/:id(\\d+)', (req, res) => {
    const b = boardById(req.params.id);
    if (!b) return noBoard(req, res);
    res.send(boardPage(req, b, noteFor(req, ['added', 'saved', 'read', 'bulk', 'gone'])));
  });

  // ----- search: thread titles and every post -----
  app.get('/forum/search', (req, res) => {
    const text = String(req.query.q || '').trim().slice(0, 80);
    const b = req.query.board ? boardById(req.query.board) : null;
    let results = [];
    if (text.length >= 2) {
      const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      results = q(`SELECT t.id, t.title, t.last_activity, t.board_id, bo.name AS board_name, bo.icon AS board_icon, u.display_name AS author,
          (SELECT p.id FROM posts p WHERE p.thread_id = t.id AND p.body LIKE ? ESCAPE '\\' ORDER BY p.id LIMIT 1) AS hit_post,
          (SELECT p.body FROM posts p WHERE p.thread_id = t.id AND p.body LIKE ? ESCAPE '\\' ORDER BY p.id LIMIT 1) AS hit_body,
          (SELECT COUNT(*) FROM posts p WHERE p.thread_id = t.id AND p.body LIKE ? ESCAPE '\\') AS hits
        FROM threads t JOIN users u ON u.id = t.user_id LEFT JOIN boards bo ON bo.id = t.board_id
        WHERE (t.title LIKE ? ESCAPE '\\' OR EXISTS(SELECT 1 FROM posts p WHERE p.thread_id = t.id AND p.body LIKE ? ESCAPE '\\'))${b ? ' AND t.board_id = ?' : ''}
        ORDER BY (t.title LIKE ? ESCAPE '\\') DESC, t.last_activity DESC LIMIT 60`).all(like, like, like, like, like, ...(b ? [b.id] : []), like);
    }
    const mark = (s) => {
      // A short piece around the first match, with the match highlighted.
      const str = String(s || '').replace(/\s+/g, ' '); const i = str.toLowerCase().indexOf(text.toLowerCase());
      if (i < 0) return esc(snippet(str, 160));
      const a = Math.max(0, i - 60); const piece = str.slice(a, i + text.length + 80);
      const j = i - a;
      return `${a ? '…' : ''}${esc(piece.slice(0, j))}<mark>${esc(piece.slice(j, j + text.length))}</mark>${esc(piece.slice(j + text.length))}${a + piece.length < str.length ? '…' : ''}`;
    };
    res.send(page(req, {
      title: text ? `Search: ${text}` : 'Search the forum', active: 'forum', body: `
    <p><a href="/forum" class="muted">← Forum</a>${b ? ` <span class="muted">/</span> <a class="muted" href="/forum/board/${b.id}">${esc(b.icon)} ${esc(b.name)}</a>` : ''}</p>
    <h1>Search${b ? ` in ${esc(b.name)}` : ' the forum'}</h1>
    ${searchBox(text, b?.id || 0)}
    ${text.length === 1 ? '<p class="muted">Type at least 2 letters.</p>' : ''}
    ${text.length >= 2 ? `<p class="muted">${results.length ? `${results.length}${results.length === 60 ? '+' : ''} thread${results.length === 1 ? '' : 's'} found.` : 'Nothing found.'}</p>
    <ul class="threads">${results.map((r) => `<li class="card thread-row">${avatar(r.author)}<div class="grow">
        <a class="thread-title" href="/forum/${r.id}${r.hit_post ? `#p${r.hit_post}` : ''}">${mark(r.title)}</a>
        <div class="muted small">${r.board_name ? `${esc(r.board_icon)} ${esc(r.board_name)} · ` : ''}${nameTag(r.author)} · ${when(r.last_activity)}${r.hits > 1 ? ` · ${r.hits} posts match` : ''}</div>
        ${r.hit_body ? `<div class="search-hit">${mark(r.hit_body)}</div>` : ''}</div></li>`).join('')}</ul>` : ''}`,
    }));
  });

  // Add, change and delete boards from the Forum pages (admins, or every member when an admin has allowed adding).
  app.post('/forum/boards', (req, res) => {
    if (!canAddBoard(req)) return res.status(403).send(forumHome(req, { error: 'Only an admin can add boards.' }));
    const r = addBoard(req);
    if (r.error) return res.status(400).send(forumHome(req, { error: r.error, values: boardFields(req) }));
    res.redirect(`/forum/board/${r.id}?note=added`);
  });
  app.post('/forum/board/:id(\\d+)/edit', (req, res) => {
    const b = boardById(req.params.id);
    if (!b) return noBoard(req, res);
    if (!canEditBoard(req, b)) return res.status(403).send(boardPage(req, b, { error: 'You cannot change this board.' }));
    const r = changeBoard(req, b);
    if (r.error) return res.status(400).send(boardPage(req, b, { error: r.error, values: boardFields(req) }));
    res.redirect(`/forum/board/${b.id}?note=saved`);
  });
  app.post('/forum/board/:id(\\d+)/delete', (req, res) => {
    const b = boardById(req.params.id);
    if (!b) return res.redirect('/forum');
    if (!canEditBoard(req, b)) return res.status(403).send(boardPage(req, b, { error: 'You cannot delete this board.' }));
    const r = dropBoard(req, b);
    if (r.error) return res.status(400).send(boardPage(req, b, { error: r.error }));
    res.redirect('/forum?note=deleted');
  });

  // ----- start a thread -----
  const discardUploads = (req) => (req.files || []).forEach((f) => fs.rmSync(f.path, { force: true }));

  // Tells people who got pinged (by reason), then everyone else who wants to hear about new things.
  function notifyMentions({ parsed, authorId, authorName, where, text, url, ref }) {
    const targets = mentions.targets(parsed, authorId);
    const buckets = new Map();
    for (const [id, why] of targets) buckets.set(why, [...(buckets.get(why) || []), id]);
    const got = new Set();
    for (const [why, ids] of buckets) {
      for (const id of notifier.notify({ to: ids, type: 'mention', actor: authorId, title: `${mentions.titleFor(authorName, why)} ${where}`, body: text, url, ref, urgent: true })) got.add(id);
    }
    return got;
  }

  app.post('/forum', withUpload('files'), (req, res) => {
    const title = String(req.body.title || '').trim().slice(0, 140);
    const body = String(req.body.body || '').trim().slice(0, 20000);
    if (!title || (!body && !(req.files || []).length)) { discardUploads(req); return res.status(400).send('A thread needs a title and a message.'); }
    const board = q('SELECT id, name, admin_only FROM boards WHERE id = ?').get(Number(req.body.board_id)) || defaultBoard();
    if (!canStartIn(req, board)) { discardUploads(req); return res.status(403).send(`Only admins can start threads in ${board.name}. You can still reply to the threads there.`); }
    let pollInput = null;
    if (String(req.body.poll_question || '').trim() || String(req.body.poll_options || '').trim()) {
      const r = polls.parseInput({ question: req.body.poll_question || title, options: req.body.poll_options, multiple: req.body.poll_multiple, anonymous: req.body.poll_anonymous, hours: req.body.poll_hours });
      if (r.error) { discardUploads(req); return res.status(400).send(r.error); }
      pollInput = r.poll;
    }
    const me = req.user; const t = now();
    const pin = me.is_admin && req.body.pin === '1' ? 1 : 0;
    const { threadId, postId, pollId } = tx(() => {
      const threadId = Number(q('INSERT INTO threads (title, user_id, created_at, last_activity, board_id, pinned) VALUES (?,?,?,?,?,?)').run(title, me.id, t, t, board.id, pin).lastInsertRowid);
      const postId = Number(q('INSERT INTO posts (thread_id, user_id, body, created_at) VALUES (?,?,?,?)').run(threadId, me.id, body, t).lastInsertRowid);
      return { threadId, postId, pollId: pollInput ? polls.create(pollInput, me.id, threadId) : 0 };
    });
    saveFiles(req, { postId, folderId: systemFolder('forum'), via: 'forum' });
    markRead(me.id, threadId, postId);

    const url = `/forum/${threadId}`;
    const parsed = mentions.parse(body);
    const pinged = notifyMentions({ parsed, authorId: me.id, authorName: me.display_name, where: `in “${clipTitle(title)}”`, text: snippet(`${title}: ${body}`), url, ref: `thread:${threadId}:mention` });
    const everyoneElse = mentions.users().map((u) => u.id).filter((id) => id !== me.id && !pinged.has(id));
    let rest = everyoneElse;
    if (pollId) {
      const got = new Set(notifier.notify({ to: rest, type: 'poll', actor: me.id, title: `${me.display_name} started a poll`, body: pollInput.question, url, ref: `poll:${pollId}` }));
      rest = rest.filter((id) => !got.has(id));
    }
    notifier.notify({ to: rest, type: 'forum', actor: me.id, title: `${me.display_name} started a thread in ${board.name}`, body: body ? `${title}: ${snippet(body, 100)}` : title, url, ref: `thread:${threadId}` });
    discord.post('forum', { title: `${me.display_name} started a thread in ${board.name}: ${title}`, text: snippet(body, 300), url, author: me.display_name });
    if (pollId) discord.post('poll', { title: `📊 ${me.display_name} started a poll: ${pollInput.question}`, text: pollInput.options.map((o) => `• ${o}`).join('\n'), url, author: me.display_name });
    if (parsed.everyone) discord.post('everyone', { title: `📣 ${me.display_name} pinged @everyone in the forum`, text: snippet(`${title}: ${body}`, 300), url, author: me.display_name });
    res.redirect(url);
  });

  // ----- one thread -----
  // Jump to the first post you have not read yet.
  app.get('/forum/:id(\\d+)/new', (req, res) => {
    const t = q('SELECT id FROM threads WHERE id = ?').get(Number(req.params.id));
    if (!t) return res.redirect('/forum');
    const seen = q('SELECT last_post_id FROM thread_reads WHERE user_id = ? AND thread_id = ?').get(req.user.id, t.id)?.last_post_id || 0;
    const first = q('SELECT id FROM posts WHERE thread_id = ? AND id > ? ORDER BY id LIMIT 1').get(t.id, seen);
    res.redirect(`/forum/${t.id}${first ? `#p${first.id}` : ''}`);
  });

  app.get('/forum/:id(\\d+)', (req, res) => {
    const t = q(`${THREADS(req.user.id)} WHERE t.id = ?`).get(Number(req.params.id));
    if (!t) return res.status(404).send(page(req, { title: 'Not found', active: 'forum', body: '<p>That thread does not exist. <a href="/forum">Back to the forum</a></p>' }));
    // Looking at a thread (for instance after tapping a phone alert) clears the alerts about it.
    try { notifier.markRead(req.user.id, { sql: 'url = ? OR url LIKE ?', args: [`/forum/${t.id}`, `/forum/${t.id}#%`] }); } catch (e) { console.error('forum alert clear failed:', e.message); }
    const seenBefore = q('SELECT last_post_id FROM thread_reads WHERE user_id = ? AND thread_id = ?').get(req.user.id, t.id)?.last_post_id ?? null;
    const cutoff = cutoffFor(req.user.id);
    q('UPDATE threads SET views = views + 1 WHERE id = ?').run(t.id);
    const posts = q('SELECT p.*, u.display_name AS author FROM posts p JOIN users u ON u.id = p.user_id WHERE thread_id = ? ORDER BY p.id').all(t.id);
    markRead(req.user.id, t.id, posts.at(-1)?.id || 0);
    // The first post you had not seen gets a "new since your last visit" line above it.
    const firstNew = posts.find((p) => p.user_id !== req.user.id && (seenBefore != null ? p.id > seenBefore : p.created_at > cutoff))?.id || 0;
    const files = q('SELECT * FROM files WHERE post_id IN (SELECT id FROM posts WHERE thread_id = ?) ORDER BY id').all(t.id);
    const byPost = files.reduce((m, f) => m.set(f.post_id, [...(m.get(f.post_id) || []), f]), new Map());
    const poll = q('SELECT id FROM polls WHERE thread_id = ?').get(t.id);
    const pollShape = poll ? polls.shape(poll.id, req.user.id) : null;
    const resolve = mentions.resolver();
    const admin = req.user.is_admin === 1;
    const lockedForMe = t.locked && !admin;
    const follow = followMode(req.user.id, t.id);
    const starter = posts[0];
    const canRename = admin || starter?.user_id === req.user.id;
    const article = (p, i) => `
      ${p.id === firstNew && i > 0 ? '<div class="new-line" id="new"><span>New since your last visit</span></div>' : ''}
      <article class="card post" id="p${p.id}">
        <header>${avatar(p.author)}<div><b>${nameTag(p.author)}</b><div class="muted"><a class="muted" href="#p${p.id}" title="Link to this post">${fullTime(p.created_at)}</a>${p.edited_at ? ` <span class="muted small" title="Edited ${esc(new Date(p.edited_at).toISOString())}">(edited)</span>` : ''}</div></div>
        <span class="push row post-tools">
          ${lockedForMe ? '' : `<button type="button" class="link small" data-quote="#p${p.id}" data-quote-who="${esc(p.author)}">↩ Quote</button>`}
          <button type="button" class="link small" data-share="/forum/${t.id}#p${p.id}" data-share-title="${esc(t.title)}" title="Copy a link to this post">🔗 Link</button>
          ${canDelete(req, p.user_id) ? `<button type="button" class="link small" data-toggle="#edit-${p.id}">✎ Edit</button>
          <form method="post" action="/forum/post/${p.id}/delete" data-confirm="${i === 0 ? 'Delete this whole thread and all replies?' : 'Delete this reply?'}">${csrfField(req)}<button class="link danger small">Delete</button></form>` : ''}
        </span>
        </header>
        <div class="body" data-raw="${esc(p.body)}">${postHtml(p.body, resolve, req.user.id)}</div>
        ${canDelete(req, p.user_id) ? `<form id="edit-${p.id}" class="stack edit-post" method="post" action="/forum/post/${p.id}/edit" hidden>${csrfField(req)}
          <textarea name="body" rows="5" maxlength="20000" data-mentions aria-label="Edit post">${esc(p.body)}</textarea>
          <div class="row"><button class="btn small primary">Save</button><button type="button" class="btn small" data-toggle="#edit-${p.id}">Cancel</button></div></form>` : ''}
        ${attachmentsHtml(byPost.get(p.id) || [])}
        ${reactionBar(`/forum/post/${p.id}/react`, reactionSummary(q, 'post', p.id, req.user.id), csrfField(req))}
      </article>`;
    const pollBlock = pollShape ? `<section class="card poll-card" id="poll"><div class="poll" data-poll="${esc(JSON.stringify(pollShape))}" data-live="1"><noscript><b>${esc(pollShape.question)}</b>${pollShape.options.map((o) => `<div>${esc(o.label)}: ${o.votes}</div>`).join('')}</noscript></div></section>` : '';
    const people = [...new Set(posts.map((p) => p.author))];
    res.send(page(req, {
      title: t.title, active: 'forum', body: `
    <p><a href="/forum" class="muted">← Forum</a>${t.board_name ? ` <span class="muted">/</span> <a href="/forum/board/${t.board_id}" class="muted">${esc(t.board_icon)} ${esc(t.board_name)}</a>` : ''}</p>
    <div class="thread-head">
      <h1 id="thread-title">${t.pinned ? '<span title="Pinned">📌</span> ' : ''}${t.locked ? '<span title="Locked">🔒</span> ' : ''}${esc(t.title)}</h1>
      ${canRename ? `<form id="rename-thread" method="post" action="/forum/${t.id}/rename" class="row" hidden>${csrfField(req)}<input name="title" required maxlength="140" value="${esc(t.title)}" class="grow" aria-label="Thread title"><button class="btn small primary">Save title</button><button type="button" class="btn small" data-toggle="#rename-thread">Cancel</button></form>` : ''}
      <p class="muted small">${t.replies} repl${t.replies === 1 ? 'y' : 'ies'} · 👁 ${t.views + 1} view${t.views ? 's' : ''} · ${people.length} ${people.length === 1 ? 'person' : 'people'}: ${people.slice(0, 8).map(nameTag).join(', ')}${people.length > 8 ? ' …' : ''}</p>
    </div>
    <div class="row thread-tools">
      <form method="post" action="/forum/${t.id}/follow">${csrfField(req)}<input type="hidden" name="mode" value="${follow === 'follow' ? '' : 'follow'}"><button class="btn small${follow === 'follow' ? ' on' : ''}" title="Get an alert for every reply">${follow === 'follow' ? '🔔 Following' : '🔔 Follow'}</button></form>
      <form method="post" action="/forum/${t.id}/follow">${csrfField(req)}<input type="hidden" name="mode" value="${follow === 'mute' ? '' : 'mute'}"><button class="btn small${follow === 'mute' ? ' on' : ''}" title="No reply alerts from this thread (you still hear about @mentions)">${follow === 'mute' ? '🔕 Muted' : '🔕 Mute'}</button></form>
      ${canRename ? '<button type="button" class="btn small" data-toggle="#rename-thread">✎ Rename</button>' : ''}
      ${firstNew ? '<a class="btn small" href="#new">⬇ Jump to new</a>' : ''}
      ${posts.length > 3 ? '<a class="btn small" href="#reply">⬇ Latest</a>' : ''}
      <button type="button" class="btn small" data-share="/forum/${t.id}" data-share-title="${esc(t.title)}">🔗 Share link</button>
    </div>
    ${admin ? `<div class="row mod-bar">
      <form method="post" action="/forum/${t.id}/pin">${csrfField(req)}<button class="btn small">${t.pinned ? 'Unpin' : '📌 Pin to top'}</button></form>
      <form method="post" action="/forum/${t.id}/lock">${csrfField(req)}<button class="btn small">${t.locked ? 'Unlock' : '🔒 Lock'}</button></form>
      <form method="post" action="/forum/${t.id}/move" class="row">${csrfField(req)}<select name="board_id" aria-label="Move to board">${boards().map((b) => `<option value="${b.id}"${b.id === t.board_id ? ' selected' : ''}>${esc(b.icon)} ${esc(b.name)}</option>`).join('')}</select><button class="btn small">Move</button></form>
    </div>` : ''}
    <div class="posts">${posts.map((p, i) => article(p, i) + (i === 0 ? pollBlock : '')).join('')}</div>
    ${lockedForMe ? '<p class="card muted center">🔒 This thread is locked. Nobody can add replies.</p>' : `
    <form id="reply" class="card stack" method="post" action="/forum/${t.id}/reply" enctype="multipart/form-data" data-upload>
      ${csrfField(req)}
      <label>Write a reply ${t.locked ? '<span class="muted small">(the thread is locked; only admins can reply)</span>' : '<span class="muted small">(type @ to mention someone; ↩ Quote on a post to quote it)</span>'}<textarea name="body" rows="4" maxlength="20000" data-mentions></textarea></label>
      ${uploadInput()}
      <div><button class="btn primary">Reply</button></div>
    </form>`}
    <script src="/static/js/mention-pop.js" defer></script>
    <script src="/static/js/poll.js" defer></script>
    <script src="/static/js/forum.js" defer></script>`,
    }));
  });

  app.post('/forum/:id(\\d+)/reply', withUpload('files'), (req, res) => {
    const t = q('SELECT * FROM threads WHERE id = ?').get(Number(req.params.id));
    const body = String(req.body.body || '').trim().slice(0, 20000);
    if (!t || (!body && !(req.files || []).length)) {
      discardUploads(req);
      return res.redirect(t ? `/forum/${t.id}` : '/forum');
    }
    if (t.locked && !req.user.is_admin) { discardUploads(req); return res.status(403).send('This thread is locked.'); }
    const me = req.user; const ts = now();
    const postId = Number(q('INSERT INTO posts (thread_id, user_id, body, created_at) VALUES (?,?,?,?)').run(t.id, me.id, body, ts).lastInsertRowid);
    q('UPDATE threads SET last_activity = ? WHERE id = ?').run(ts, t.id);
    saveFiles(req, { postId, folderId: systemFolder('forum'), via: 'forum' });
    markRead(me.id, t.id, postId);

    const url = `/forum/${t.id}#p${postId}`;
    const parsed = mentions.parse(body);
    const pinged = notifyMentions({ parsed, authorId: me.id, authorName: me.display_name, where: `in “${clipTitle(t.title)}”`, text: snippet(body), url, ref: `post:${postId}` });
    // Reply alerts: everyone who posted here plus everyone following it, minus anyone who muted it.
    const muted = new Set(q("SELECT user_id FROM thread_follows WHERE thread_id = ? AND mode = 'mute'").all(t.id).map((r) => r.user_id));
    const followers = q("SELECT user_id FROM thread_follows WHERE thread_id = ? AND mode = 'follow'").all(t.id).map((r) => r.user_id);
    const people = [...new Set([...q('SELECT DISTINCT user_id FROM posts WHERE thread_id = ?').all(t.id).map((r) => r.user_id), ...followers])]
      .filter((id) => id !== me.id && !pinged.has(id) && !muted.has(id));
    notifier.notify({
      to: people, type: 'reply', actor: me.id, title: (n) => (n > 1 ? `${n} new replies in “${clipTitle(t.title)}”` : `${me.display_name} replied in “${clipTitle(t.title)}”`),
      body: `${me.display_name}: ${snippet(body, 120)}`, url, ref: `thread:${t.id}`, merge: true, pushEvery: 60_000,
    });
    if (parsed.everyone) discord.post('everyone', { title: `📣 ${me.display_name} pinged @everyone in “${clipTitle(t.title)}”`, text: snippet(body, 300), url: `/forum/${t.id}#p${postId}`, author: me.display_name });
    res.redirect(url);
  });

  // Edit a post (your own, or any as admin). New @mentions in the edit are not pinged again.
  app.post('/forum/post/:id(\\d+)/edit', (req, res) => {
    const p = q('SELECT * FROM posts WHERE id = ?').get(Number(req.params.id));
    if (!p || !canDelete(req, p.user_id)) return res.status(403).send('You can only edit your own posts.');
    const t = q('SELECT * FROM threads WHERE id = ?').get(p.thread_id);
    if (t?.locked && !req.user.is_admin) return res.status(403).send('This thread is locked.');
    const body = String(req.body.body || '').trim().slice(0, 20000);
    const hasFiles = q('SELECT 1 FROM files WHERE post_id = ?').get(p.id);
    if (!body && !hasFiles) return res.redirect(`/forum/${p.thread_id}#p${p.id}`);
    if (body !== p.body) q('UPDATE posts SET body = ?, edited_at = ? WHERE id = ?').run(body, now(), p.id);
    res.redirect(`/forum/${p.thread_id}#p${p.id}`);
  });

  app.post('/forum/post/:id(\\d+)/react', (req, res) => {
    const p = q('SELECT id, thread_id FROM posts WHERE id = ?').get(Number(req.params.id));
    if (!p) return res.status(404).send('Not found');
    const list = toggleReaction(q, 'post', p.id, req.user.id, String(req.body.emoji || ''), now());
    if (req.accepts(['html', 'json']) === 'json') return res.json({ reactions: list });
    res.redirect(`/forum/${p.thread_id}#p${p.id}`);
  });

  app.post('/forum/post/:id(\\d+)/delete', (req, res) => {
    const p = q('SELECT * FROM posts WHERE id = ?').get(Number(req.params.id));
    if (!p || !canDelete(req, p.user_id)) return res.status(403).send('You can only delete your own posts.');
    const first = q('SELECT MIN(id) AS id FROM posts WHERE thread_id = ?').get(p.thread_id).id;
    // Photos and files from deleted posts stay in "Photo/Vid & Files".
    if (first === p.id) {
      const t = q('SELECT title, board_id FROM threads WHERE id = ?').get(p.thread_id);
      q('DELETE FROM threads WHERE id = ?').run(p.thread_id);
      audit(req.user.id, 'thread_delete', p.thread_id, { title: t?.title });
      return res.redirect(t?.board_id ? `/forum/board/${t.board_id}?note=gone` : '/forum?note=gone');
    }
    q('DELETE FROM posts WHERE id = ?').run(p.id);
    res.redirect(`/forum/${p.thread_id}`);
  });

  // Rename a thread: whoever started it, or an admin.
  app.post('/forum/:id(\\d+)/rename', (req, res) => {
    const t = q('SELECT * FROM threads WHERE id = ?').get(Number(req.params.id));
    if (!t) return res.redirect('/forum');
    const starter = q('SELECT user_id FROM posts WHERE thread_id = ? ORDER BY id LIMIT 1').get(t.id);
    if (!req.user.is_admin && starter?.user_id !== req.user.id && t.user_id !== req.user.id) return res.status(403).send('Only the person who started a thread (or an admin) can rename it.');
    const title = String(req.body.title || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (title && title !== t.title) {
      q('UPDATE threads SET title = ? WHERE id = ?').run(title, t.id);
      audit(req.user.id, 'thread_rename', t.id, { title, from: t.title });
    }
    res.redirect(`/forum/${t.id}`);
  });

  // Follow (an alert for every reply) or mute (no reply alerts). An empty mode goes back to normal.
  app.post('/forum/:id(\\d+)/follow', (req, res) => {
    const t = q('SELECT id FROM threads WHERE id = ?').get(Number(req.params.id));
    if (!t) return res.redirect('/forum');
    setFollow(req.user.id, t.id, String(req.body.mode || ''));
    res.redirect(`/forum/${t.id}`);
  });
  function setFollow(uid, tid, mode) {
    if (mode === 'follow' || mode === 'mute') q('INSERT INTO thread_follows (user_id, thread_id, mode) VALUES (?,?,?) ON CONFLICT(user_id, thread_id) DO UPDATE SET mode = excluded.mode').run(uid, tid, mode);
    else q('DELETE FROM thread_follows WHERE user_id = ? AND thread_id = ?').run(uid, tid);
  }

  // ----- several threads at once -----
  app.post('/forum/bulk', (req, res) => {
    const back = /^\/forum(\/board\/\d+)?(\?[\w=&%.-]*)?$/.test(String(req.body.back || '')) ? String(req.body.back) : '/forum';
    const ids = [...new Set([].concat(req.body.tids ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 300);
    const threads = ids.length ? q(`SELECT * FROM threads WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) : [];
    const action = String(req.body.action || '');
    const admin = req.user.is_admin === 1;
    const go = () => res.redirect(`${back}${back.includes('?') ? '&' : '?'}note=bulk`);
    if (!threads.length) return res.redirect(back);
    if (action === 'read') { for (const t of threads) markRead(req.user.id, t.id); return go(); }
    if (action === 'follow' || action === 'mute') { for (const t of threads) setFollow(req.user.id, t.id, action); return go(); }
    if (action === 'delete') {
      tx(() => {
        for (const t of threads) {
          const starter = q('SELECT user_id FROM posts WHERE thread_id = ? ORDER BY id LIMIT 1').get(t.id);
          if (!admin && (starter?.user_id ?? t.user_id) !== req.user.id) continue;
          q('DELETE FROM threads WHERE id = ?').run(t.id);
          audit(req.user.id, 'thread_delete', t.id, { title: t.title });
        }
      });
      return go();
    }
    if (!admin) return res.status(403).send('Only admins can pin, lock or move threads.');
    tx(() => {
      for (const t of threads) {
        if (action === 'pin' || action === 'unpin') { q('UPDATE threads SET pinned = ? WHERE id = ?').run(action === 'pin' ? 1 : 0, t.id); audit(req.user.id, `thread_${action}`, t.id, { title: t.title }); }
        if (action === 'lock' || action === 'unlock') { q('UPDATE threads SET locked = ? WHERE id = ?').run(action === 'lock' ? 1 : 0, t.id); audit(req.user.id, `thread_${action}`, t.id, { title: t.title }); }
        if (action === 'move') {
          const b = boardById(req.body.board_id);
          if (b && b.id !== t.board_id) { q('UPDATE threads SET board_id = ? WHERE id = ?').run(b.id, t.id); audit(req.user.id, 'thread_move', t.id, { title: t.title, to: b.name }); }
        }
      }
    });
    go();
  });

  // ----- admin: pin, lock, move -----
  const threadOr404 = (req, res) => {
    const t = q('SELECT * FROM threads WHERE id = ?').get(Number(req.params.id));
    if (!t) res.status(404).send('That thread does not exist.');
    return t;
  };
  app.post('/forum/:id(\\d+)/pin', requireAdmin, (req, res) => {
    const t = threadOr404(req, res); if (!t) return;
    q('UPDATE threads SET pinned = 1 - pinned WHERE id = ?').run(t.id);
    audit(req.user.id, t.pinned ? 'thread_unpin' : 'thread_pin', t.id, { title: t.title });
    res.redirect(`/forum/${t.id}`);
  });
  app.post('/forum/:id(\\d+)/lock', requireAdmin, (req, res) => {
    const t = threadOr404(req, res); if (!t) return;
    q('UPDATE threads SET locked = 1 - locked WHERE id = ?').run(t.id);
    audit(req.user.id, t.locked ? 'thread_unlock' : 'thread_lock', t.id, { title: t.title });
    res.redirect(`/forum/${t.id}`);
  });
  app.post('/forum/:id(\\d+)/move', requireAdmin, (req, res) => {
    const t = threadOr404(req, res); if (!t) return;
    const b = q('SELECT id, name FROM boards WHERE id = ?').get(Number(req.body.board_id));
    if (b && b.id !== t.board_id) { q('UPDATE threads SET board_id = ? WHERE id = ?').run(b.id, t.id); audit(req.user.id, 'thread_move', t.id, { title: t.title, to: b.name }); }
    res.redirect(`/forum/${t.id}`);
  });

  // ----- admin: manage boards (all boards in one place: add, rename, reorder, choose the main one, delete) -----
  function boardsPage(req, { msg = '', error = '', values } = {}) {
    const list = boards();
    return page(req, {
      title: 'Forum boards', active: 'admin', body: `
    <p><a href="/forum" class="muted">← Forum</a> <span class="muted">·</span> <a href="/admin" class="muted">Members</a></p>
    <h1>Forum boards</h1>
    <p class="muted">Boards sort the forum into topics. Threads from before boards existed are in the main board. Deleting a board moves its threads to the main board; nothing is lost. You can also add, edit and delete boards right on the Forum pages. Tick 📢 to make a board where only admins start threads (everyone can still reply), like an announcements board.</p>
    ${banner({ msg, error })}
    <section class="card stack">
      <h2>New board</h2>
      <form method="post" action="/admin/boards" class="row board-form">${csrfField(req)}
        ${boardInputs(values, req)}
        <button class="btn primary">Add board</button></form>
    </section>
    <section class="card stack">
      <h2>Who can add boards</h2>
      <form method="post" action="/admin/boards/open" class="row">${csrfField(req)}
        <label class="check"><input type="checkbox" name="open" value="1"${boardsOpen() ? ' checked' : ''}> Let every member add boards. They can rename or delete only the boards they added; you can still change any board.</label>
        <button class="btn small">Save</button></form>
      <p class="muted small">${boardsOpen() ? 'Right now every member can add boards.' : 'Right now only admins can add boards.'}</p>
    </section>
    <section class="card">
      <h2>Boards</h2>
      <ul class="list boards-admin">${list.map((b, i) => `
        <li class="row between">
          <form method="post" action="/admin/boards/${b.id}" class="row board-form grow">${csrfField(req)}
            ${boardInputs(b, req)}
            <button class="btn small">Save</button></form>
          <span class="row">
            <span class="muted small">${b.n_threads} thread${b.n_threads === 1 ? '' : 's'} · ${b.n_posts} post${b.n_posts === 1 ? '' : 's'}${b.is_default ? ' · main board' : ''}</span>
            ${i > 0 ? `<form method="post" action="/admin/boards/${b.id}/up">${csrfField(req)}<button class="btn small" title="Move up" aria-label="Move up">↑</button></form>` : ''}
            ${i < list.length - 1 ? `<form method="post" action="/admin/boards/${b.id}/down">${csrfField(req)}<button class="btn small" title="Move down" aria-label="Move down">↓</button></form>` : ''}
            ${b.is_default ? '' : `<form method="post" action="/admin/boards/${b.id}/default">${csrfField(req)}<button class="btn small" title="Make this the main board">Make main</button></form>
            <form method="post" action="/admin/boards/${b.id}/delete" data-confirm="Delete this board? Its ${b.n_threads} thread(s) move to the main board.">${csrfField(req)}<button class="btn small danger">Delete</button></form>`}
          </span>
        </li>`).join('')}</ul>
    </section>`,
    });
  }
  app.get('/admin/boards', requireAdmin, (req, res) => res.send(boardsPage(req)));
  app.post('/admin/boards', requireAdmin, (req, res) => {
    const r = addBoard(req);
    if (r.error) return res.status(400).send(boardsPage(req, { error: r.error, values: boardFields(req) }));
    res.redirect('/admin/boards');
  });
  app.post('/admin/boards/open', requireAdmin, (req, res) => {
    const open = req.body.open === '1';
    putSetting('boards_open', open ? '1' : '0');
    audit(req.user.id, 'board_access', null, { open });
    res.redirect('/admin/boards');
  });
  app.post('/admin/boards/:id(\\d+)', requireAdmin, (req, res) => {
    const b = boardById(req.params.id);
    if (!b) return res.status(404).send(boardsPage(req, { error: 'No such board.' }));
    const r = changeBoard(req, b);
    if (r.error) return res.status(400).send(boardsPage(req, { error: r.error }));
    res.redirect('/admin/boards');
  });
  app.post('/admin/boards/:id(\\d+)/:dir(up|down)', requireAdmin, (req, res) => {
    const list = q('SELECT id FROM boards ORDER BY position, id').all().map((r) => r.id);
    const i = list.indexOf(Number(req.params.id)); const j = req.params.dir === 'up' ? i - 1 : i + 1;
    if (i >= 0 && j >= 0 && j < list.length) { [list[i], list[j]] = [list[j], list[i]]; list.forEach((id, pos) => q('UPDATE boards SET position = ? WHERE id = ?').run(pos, id)); }
    res.redirect('/admin/boards');
  });
  app.post('/admin/boards/:id(\\d+)/default', requireAdmin, (req, res) => {
    const b = q('SELECT id FROM boards WHERE id = ?').get(Number(req.params.id));
    if (b) tx(() => { q('UPDATE boards SET is_default = 0').run(); q('UPDATE boards SET is_default = 1 WHERE id = ?').run(b.id); });
    res.redirect('/admin/boards');
  });
  app.post('/admin/boards/:id(\\d+)/delete', requireAdmin, (req, res) => {
    const b = boardById(req.params.id);
    if (!b) return res.redirect('/admin/boards');
    const r = dropBoard(req, b);
    if (r.error) return res.status(400).send(boardsPage(req, { error: r.error }));
    res.redirect('/admin/boards');
  });

  return { boards, defaultBoard };
}
