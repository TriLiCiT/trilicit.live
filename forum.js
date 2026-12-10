// The forum: boards (General, Plans, Recipes...), threads with pinned and locked options, polls, @mentions and alerts.
import fs from 'node:fs';
import { esc, when, avatar, nameTag, fullTime } from './views.js';
import { richWithMentions } from './mentions.js';
import { snippet } from './notify.js';

const clipTitle = (s, n = 50) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
export const POLL_HOURS = [[0, 'Never (I will close it myself)'], [1, 'In 1 hour'], [6, 'In 6 hours'], [24, 'In 1 day'], [72, 'In 3 days'], [168, 'In 1 week']];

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

export function mountForum(app, ctx, F, { mentions, notifier, discord, polls }) {
  const { q, now, tx, page, csrfField, canDelete, requireAdmin, audit } = ctx;
  const { withUpload, saveFiles, attachmentsHtml, uploadInput, systemFolder } = F;

  const boards = () => q(`SELECT b.*, (SELECT COUNT(*) FROM threads t WHERE t.board_id = b.id) AS n_threads,
                          (SELECT MAX(last_activity) FROM threads t WHERE t.board_id = b.id) AS last_activity
                          FROM boards b ORDER BY b.position, b.id`).all();
  const defaultBoard = () => q('SELECT * FROM boards WHERE is_default = 1').get() || q('SELECT * FROM boards ORDER BY position, id LIMIT 1').get();
  const THREADS = `SELECT t.*, u.display_name AS author, b.name AS board_name, b.icon AS board_icon,
      (SELECT COUNT(*) FROM posts p WHERE p.thread_id = t.id) - 1 AS replies,
      (SELECT u2.display_name FROM posts p JOIN users u2 ON u2.id = p.user_id WHERE p.thread_id = t.id ORDER BY p.id DESC LIMIT 1) AS last_author,
      EXISTS(SELECT 1 FROM polls pl WHERE pl.thread_id = t.id) AS has_poll
      FROM threads t JOIN users u ON u.id = t.user_id LEFT JOIN boards b ON b.id = t.board_id`;

  const threadRow = (t, showBoard) => `
      <li class="card thread-row${t.pinned ? ' pinned' : ''}">
        ${avatar(t.author)}
        <div class="grow"><a class="thread-title" href="/forum/${t.id}">${t.pinned ? '<span title="Pinned">📌</span> ' : ''}${t.locked ? '<span title="Locked">🔒</span> ' : ''}${t.has_poll ? '<span title="Has a poll">📊</span> ' : ''}${esc(t.title)}</a>
        <div class="muted">Started by ${nameTag(t.author)} · ${when(t.created_at)}${showBoard && t.board_name ? ` · <a href="/forum/board/${t.board_id}">${esc(t.board_icon)} ${esc(t.board_name)}</a>` : ''}</div></div>
        <div class="thread-meta"><b>${t.replies}</b> repl${t.replies === 1 ? 'y' : 'ies'}<div class="muted">${t.replies ? `${esc(t.last_author)}, ` : ''}${when(t.last_activity)}</div></div>
      </li>`;

  const newThreadForm = (req, boardId) => `
    <form id="new-thread" class="card stack" method="post" action="/forum" enctype="multipart/form-data" data-upload hidden>
      ${csrfField(req)}
      <label>Board<select name="board_id">${boards().map((b) => `<option value="${b.id}"${b.id === boardId ? ' selected' : ''}>${esc(b.icon)} ${esc(b.name)}</option>`).join('')}</select></label>
      <label>Title<input name="title" required maxlength="140" placeholder="What's it about?"></label>
      <label>Message <span class="muted small">(type @ to mention someone)</span><textarea name="body" required rows="5" maxlength="20000" data-mentions></textarea></label>
      ${uploadInput()}
      ${pollFormHtml()}
      <div><button class="btn primary">Post thread</button></div>
    </form>
    <script src="/static/js/mention-pop.js" defer></script>`;

  // ----- boards overview -----
  app.get('/forum', (req, res) => {
    const list = boards();
    const latest = q(`${THREADS} ORDER BY t.last_activity DESC LIMIT 10`).all();
    res.send(page(req, {
      title: 'Forum', active: 'forum', body: `
    <div class="page-head"><h1>Forum</h1><span class="row">${req.user.is_admin ? '<a class="btn small" href="/admin/boards">Manage boards</a>' : ''}<button class="btn primary" data-toggle="#new-thread">Start a thread</button></span></div>
    ${newThreadForm(req, defaultBoard().id)}
    <div class="board-grid">${list.map((b) => `
      <a class="card board" href="/forum/board/${b.id}">
        <span class="board-ico" aria-hidden="true">${esc(b.icon) || '💬'}</span>
        <span class="grow"><b>${esc(b.name)}</b>${b.description ? `<span class="muted block">${esc(b.description)}</span>` : ''}</span>
        <span class="muted small nowrap">${b.n_threads} thread${b.n_threads === 1 ? '' : 's'}${b.last_activity ? `<br>${when(b.last_activity)}` : ''}</span>
      </a>`).join('')}</div>
    <h2 class="sect">Latest threads</h2>
    ${latest.length ? `<ul class="threads">${latest.map((t) => threadRow(t, true)).join('')}</ul>` : '<p class="muted center">No threads yet. Start the first one!</p>'}`,
    }));
  });

  app.get('/forum/board/:id(\\d+)', (req, res) => {
    const b = q('SELECT * FROM boards WHERE id = ?').get(Number(req.params.id));
    if (!b) return res.status(404).send(page(req, { title: 'Not found', active: 'forum', body: '<p>That board does not exist. <a href="/forum">Back to the forum</a></p>' }));
    const threads = q(`${THREADS} WHERE t.board_id = ? ORDER BY t.pinned DESC, t.last_activity DESC`).all(b.id);
    res.send(page(req, {
      title: b.name, active: 'forum', body: `
    <p><a href="/forum" class="muted">← Forum</a></p>
    <div class="page-head"><div><h1>${esc(b.icon)} ${esc(b.name)}</h1>${b.description ? `<p class="muted">${esc(b.description)}</p>` : ''}</div><button class="btn primary" data-toggle="#new-thread">Start a thread</button></div>
    ${newThreadForm(req, b.id)}
    ${threads.length ? `<ul class="threads">${threads.map((t) => threadRow(t, false)).join('')}</ul>` : '<p class="muted center">No threads in this board yet. Start the first one!</p>'}`,
    }));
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
    const board = q('SELECT id, name FROM boards WHERE id = ?').get(Number(req.body.board_id)) || defaultBoard();
    let pollInput = null;
    if (String(req.body.poll_question || '').trim() || String(req.body.poll_options || '').trim()) {
      const r = polls.parseInput({ question: req.body.poll_question || title, options: req.body.poll_options, multiple: req.body.poll_multiple, anonymous: req.body.poll_anonymous, hours: req.body.poll_hours });
      if (r.error) { discardUploads(req); return res.status(400).send(r.error); }
      pollInput = r.poll;
    }
    const me = req.user; const t = now();
    const { threadId, postId, pollId } = tx(() => {
      const threadId = Number(q('INSERT INTO threads (title, user_id, created_at, last_activity, board_id) VALUES (?,?,?,?,?)').run(title, me.id, t, t, board.id).lastInsertRowid);
      const postId = Number(q('INSERT INTO posts (thread_id, user_id, body, created_at) VALUES (?,?,?,?)').run(threadId, me.id, body, t).lastInsertRowid);
      return { threadId, postId, pollId: pollInput ? polls.create(pollInput, me.id, threadId) : 0 };
    });
    saveFiles(req, { postId, folderId: systemFolder('forum'), via: 'forum' });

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
  app.get('/forum/:id(\\d+)', (req, res) => {
    const t = q(`${THREADS} WHERE t.id = ?`).get(Number(req.params.id));
    if (!t) return res.status(404).send(page(req, { title: 'Not found', active: 'forum', body: '<p>That thread does not exist. <a href="/forum">Back to the forum</a></p>' }));
    // Looking at a thread (for instance after tapping a phone alert) clears the alerts about it.
    try { notifier.markRead(req.user.id, { sql: 'url = ? OR url LIKE ?', args: [`/forum/${t.id}`, `/forum/${t.id}#%`] }); } catch (e) { console.error('forum alert clear failed:', e.message); }
    const posts = q('SELECT p.*, u.display_name AS author FROM posts p JOIN users u ON u.id = p.user_id WHERE thread_id = ? ORDER BY p.id').all(t.id);
    const files = q('SELECT * FROM files WHERE post_id IN (SELECT id FROM posts WHERE thread_id = ?) ORDER BY id').all(t.id);
    const byPost = files.reduce((m, f) => m.set(f.post_id, [...(m.get(f.post_id) || []), f]), new Map());
    const poll = q('SELECT id FROM polls WHERE thread_id = ?').get(t.id);
    const pollShape = poll ? polls.shape(poll.id, req.user.id) : null;
    const resolve = mentions.resolver();
    const admin = req.user.is_admin === 1;
    const lockedForMe = t.locked && !admin;
    const article = (p, i) => `
      <article class="card post" id="p${p.id}">
        <header>${avatar(p.author)}<div><b>${nameTag(p.author)}</b><div class="muted">${fullTime(p.created_at)}</div></div>
        ${canDelete(req, p.user_id) ? `<form method="post" action="/forum/post/${p.id}/delete" class="push" data-confirm="${i === 0 ? 'Delete this whole thread and all replies?' : 'Delete this reply?'}">${csrfField(req)}<button class="link danger">Delete</button></form>` : ''}
        </header>
        <div class="body">${richWithMentions(p.body, resolve, esc, { meId: req.user.id })}</div>
        ${attachmentsHtml(byPost.get(p.id) || [])}
      </article>`;
    const pollBlock = pollShape ? `<section class="card poll-card" id="poll"><div class="poll" data-poll="${esc(JSON.stringify(pollShape))}" data-live="1"><noscript><b>${esc(pollShape.question)}</b>${pollShape.options.map((o) => `<div>${esc(o.label)}: ${o.votes}</div>`).join('')}</noscript></div></section>` : '';
    res.send(page(req, {
      title: t.title, active: 'forum', body: `
    <p><a href="/forum" class="muted">← Forum</a>${t.board_name ? ` <span class="muted">/</span> <a href="/forum/board/${t.board_id}" class="muted">${esc(t.board_icon)} ${esc(t.board_name)}</a>` : ''}</p>
    <h1>${t.pinned ? '<span title="Pinned">📌</span> ' : ''}${t.locked ? '<span title="Locked">🔒</span> ' : ''}${esc(t.title)}</h1>
    ${admin ? `<div class="row mod-bar">
      <form method="post" action="/forum/${t.id}/pin">${csrfField(req)}<button class="btn small">${t.pinned ? 'Unpin' : '📌 Pin to top'}</button></form>
      <form method="post" action="/forum/${t.id}/lock">${csrfField(req)}<button class="btn small">${t.locked ? 'Unlock' : '🔒 Lock'}</button></form>
      <form method="post" action="/forum/${t.id}/move" class="row">${csrfField(req)}<select name="board_id" aria-label="Move to board">${boards().map((b) => `<option value="${b.id}"${b.id === t.board_id ? ' selected' : ''}>${esc(b.icon)} ${esc(b.name)}</option>`).join('')}</select><button class="btn small">Move</button></form>
    </div>` : ''}
    <div class="posts">${posts.map((p, i) => article(p, i) + (i === 0 ? pollBlock : '')).join('')}</div>
    ${lockedForMe ? '<p class="card muted center">🔒 This thread is locked. Nobody can add replies.</p>' : `
    <form class="card stack" method="post" action="/forum/${t.id}/reply" enctype="multipart/form-data" data-upload>
      ${csrfField(req)}
      <label>Write a reply ${t.locked ? '<span class="muted small">(the thread is locked; only admins can reply)</span>' : '<span class="muted small">(type @ to mention someone)</span>'}<textarea name="body" rows="4" maxlength="20000" data-mentions></textarea></label>
      ${uploadInput()}
      <div><button class="btn primary">Reply</button></div>
    </form>
    <script src="/static/js/mention-pop.js" defer></script>`}
    <script src="/static/js/poll.js" defer></script>`,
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

    const url = `/forum/${t.id}#p${postId}`;
    const parsed = mentions.parse(body);
    const pinged = notifyMentions({ parsed, authorId: me.id, authorName: me.display_name, where: `in “${clipTitle(t.title)}”`, text: snippet(body), url, ref: `post:${postId}` });
    const people = q('SELECT DISTINCT user_id FROM posts WHERE thread_id = ?').all(t.id).map((r) => r.user_id).filter((id) => id !== me.id && !pinged.has(id));
    notifier.notify({
      to: people, type: 'reply', actor: me.id, title: (n) => (n > 1 ? `${n} new replies in “${clipTitle(t.title)}”` : `${me.display_name} replied in “${clipTitle(t.title)}”`),
      body: `${me.display_name}: ${snippet(body, 120)}`, url, ref: `thread:${t.id}`, merge: true, pushEvery: 60_000,
    });
    if (parsed.everyone) discord.post('everyone', { title: `📣 ${me.display_name} pinged @everyone in “${clipTitle(t.title)}”`, text: snippet(body, 300), url: `/forum/${t.id}#p${postId}`, author: me.display_name });
    res.redirect(url);
  });

  app.post('/forum/post/:id(\\d+)/delete', (req, res) => {
    const p = q('SELECT * FROM posts WHERE id = ?').get(Number(req.params.id));
    if (!p || !canDelete(req, p.user_id)) return res.status(403).send('You can only delete your own posts.');
    const first = q('SELECT MIN(id) AS id FROM posts WHERE thread_id = ?').get(p.thread_id).id;
    // Photos and files from deleted posts stay in "Photos & files".
    if (first === p.id) {
      q('DELETE FROM threads WHERE id = ?').run(p.thread_id);
      return res.redirect('/forum');
    }
    q('DELETE FROM posts WHERE id = ?').run(p.id);
    res.redirect(`/forum/${p.thread_id}`);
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
    const b = q('SELECT id FROM boards WHERE id = ?').get(Number(req.body.board_id));
    if (b) q('UPDATE threads SET board_id = ? WHERE id = ?').run(b.id, t.id);
    res.redirect(`/forum/${t.id}`);
  });

  // ----- admin: manage boards -----
  const cleanOne = (s, n) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  function boardsPage(req, { msg = '', error = '' } = {}) {
    const list = boards();
    return page(req, {
      title: 'Forum boards', active: 'admin', body: `
    <p><a href="/admin" class="muted">← Members</a></p>
    <h1>Forum boards</h1>
    <p class="muted">Boards sort the forum into topics. Threads from before boards existed are in the first board. Deleting a board moves its threads to the main board; nothing is lost.</p>
    ${msg ? `<p class="ok">${esc(msg)}</p>` : ''}${error ? `<p class="error">${esc(error)}</p>` : ''}
    <section class="card stack">
      <h2>New board</h2>
      <form method="post" action="/admin/boards" class="row board-form">${csrfField(req)}
        <input name="icon" maxlength="8" placeholder="🍳" class="icon-in" aria-label="Emoji">
        <input name="name" required maxlength="40" placeholder="Name, e.g. Recipes" aria-label="Board name">
        <input name="description" maxlength="120" placeholder="One line about it (optional)" class="grow" aria-label="Description">
        <button class="btn primary">Add board</button></form>
    </section>
    <section class="card">
      <h2>Boards</h2>
      <ul class="list boards-admin">${list.map((b, i) => `
        <li class="row between">
          <form method="post" action="/admin/boards/${b.id}" class="row board-form grow">${csrfField(req)}
            <input name="icon" maxlength="8" value="${esc(b.icon)}" class="icon-in" aria-label="Emoji">
            <input name="name" required maxlength="40" value="${esc(b.name)}" aria-label="Board name">
            <input name="description" maxlength="120" value="${esc(b.description)}" class="grow" aria-label="Description">
            <button class="btn small">Save</button></form>
          <span class="row">
            <span class="muted small">${b.n_threads} thread${b.n_threads === 1 ? '' : 's'}${b.is_default ? ' · main board' : ''}</span>
            ${i > 0 ? `<form method="post" action="/admin/boards/${b.id}/up">${csrfField(req)}<button class="btn small" title="Move up" aria-label="Move up">↑</button></form>` : ''}
            ${i < list.length - 1 ? `<form method="post" action="/admin/boards/${b.id}/down">${csrfField(req)}<button class="btn small" title="Move down" aria-label="Move down">↓</button></form>` : ''}
            ${b.is_default ? '' : `<form method="post" action="/admin/boards/${b.id}/default">${csrfField(req)}<button class="btn small" title="Make this the main board">Make main</button></form>
            <form method="post" action="/admin/boards/${b.id}/delete" data-confirm="Delete this board? Its ${b.n_threads} thread(s) move to the main board.">${csrfField(req)}<button class="btn small danger">Delete</button></form>`}
          </span>
        </li>`).join('')}</ul>
    </section>`,
    });
  }
  const boardFields = (req) => ({ icon: cleanOne(req.body.icon, 8), name: cleanOne(req.body.name, 40), description: cleanOne(req.body.description, 120) });
  const nameTaken = (name, exceptId = 0) => q('SELECT 1 FROM boards WHERE name = ? AND id != ?').get(name, exceptId);
  app.get('/admin/boards', requireAdmin, (req, res) => res.send(boardsPage(req)));
  app.post('/admin/boards', requireAdmin, (req, res) => {
    const f = boardFields(req);
    if (!f.name) return res.status(400).send(boardsPage(req, { error: 'A board needs a name.' }));
    if (nameTaken(f.name)) return res.status(400).send(boardsPage(req, { error: `There is already a board called "${f.name}".` }));
    const pos = (q('SELECT MAX(position) AS m FROM boards').get().m ?? -1) + 1;
    q('INSERT INTO boards (name, description, icon, position, created_by, created_at) VALUES (?,?,?,?,?,?)').run(f.name, f.description, f.icon, pos, req.user.id, now());
    audit(req.user.id, 'board_add', null, { name: f.name });
    res.redirect('/admin/boards');
  });
  app.post('/admin/boards/:id(\\d+)', requireAdmin, (req, res) => {
    const b = q('SELECT * FROM boards WHERE id = ?').get(Number(req.params.id));
    if (!b) return res.status(404).send(boardsPage(req, { error: 'No such board.' }));
    const f = boardFields(req);
    if (!f.name) return res.status(400).send(boardsPage(req, { error: 'A board needs a name.' }));
    if (nameTaken(f.name, b.id)) return res.status(400).send(boardsPage(req, { error: `There is already a board called "${f.name}".` }));
    q('UPDATE boards SET name = ?, description = ?, icon = ? WHERE id = ?').run(f.name, f.description, f.icon, b.id);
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
    const b = q('SELECT * FROM boards WHERE id = ?').get(Number(req.params.id));
    if (!b) return res.redirect('/admin/boards');
    if (b.is_default) return res.status(400).send(boardsPage(req, { error: 'The main board cannot be deleted. Make another board the main one first.' }));
    tx(() => { q('UPDATE threads SET board_id = ? WHERE board_id = ?').run(defaultBoard().id, b.id); q('DELETE FROM boards WHERE id = ?').run(b.id); });
    audit(req.user.id, 'board_delete', b.id, { name: b.name });
    res.redirect('/admin/boards');
  });

  return { boards, defaultBoard };
}
