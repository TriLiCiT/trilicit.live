// Profile pages, MySpace style: a wall people write on, a profile song, a Top 8, a theme (accent color, background,
// header photo), the status board on Home, and 24-hour stories.
import fs from 'node:fs';
import { esc, when, avatar, nameTag, shortName } from './views.js';
import { richWithMentions } from './mentions.js';
import { snippet } from './notify.js';
import { colorOk, SWATCHES } from './looks.js';
import { reactionSummary, toggleReaction, reactionBar } from './reactions.js';
import { emojiOk } from './chatapi.js';

// Dark page backgrounds that keep text readable.
export const PROFILE_BGS = [['', 'Site default'], ['#0b1711', 'Forest'], ['#120b1f', 'Grape'], ['#1f0b12', 'Cherry'], ['#0b1220', 'Midnight'], ['#1a1408', 'Coffee'], ['#000000', 'Black'], ['#0f1a1f', 'Ocean']];
const STORY_MS = 24 * 3600_000;
const clean = (s, n) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, '').trim().slice(0, n);

export function themeOf(u) {
  let t = {};
  try { t = JSON.parse(u.profile_theme || '{}') || {}; } catch { t = {}; }
  return {
    accent: colorOk(t.accent) ? t.accent : '',
    bg: PROFILE_BGS.some(([c]) => c === t.bg) ? t.bg : '',
    header: Number(t.header) || 0,
    back: Number(t.back) || 0,
  };
}
export function top8Of(u) { try { const l = JSON.parse(u.top8 || '[]'); return Array.isArray(l) ? l.map(Number).filter(Boolean).slice(0, 8) : []; } catch { return []; } }

export function mountSocial(app, ctx, F, { notifier, mentions }) {
  const { q, now, tx, page, csrfField, canDelete, audit, refreshDirectory } = ctx;
  const photoOk = (id) => !!q("SELECT 1 FROM files WHERE id = ? AND kind = 'photo' AND is_private = 0").get(Number(id));
  const audioOk = (id) => !!q("SELECT 1 FROM files WHERE id = ? AND kind = 'audio' AND is_private = 0").get(Number(id));
  // A theme whose header or background photo was deleted (or made private) just drops that picture.
  const liveTheme = (u) => { const t = themeOf(u); if (t.header && !photoOk(t.header)) t.header = 0; if (t.back && !photoOk(t.back)) t.back = 0; return t; };
  const photoUrl = (id) => (ctx.photos ? ctx.photos.webUrl(q('SELECT * FROM files WHERE id = ?').get(id) || { id }) : `/f/${id}`);

  // ---------- what the profile page shows ----------
  function wallHtml(req, u) {
    const before = Number(req.query.wall_before) || 0;
    const posts = q(`SELECT w.*, a.display_name AS author FROM wall_posts w JOIN users a ON a.id = w.user_id
                     WHERE w.profile_id = ? AND w.parent_id IS NULL ${before ? 'AND w.id < ?' : ''} ORDER BY w.id DESC LIMIT 21`).all(u.id, ...(before ? [before] : []));
    const more = posts.length > 20; const list = posts.slice(0, 20);
    const resolve = mentions.resolver();
    const comments = (pid) => q('SELECT w.*, a.display_name AS author FROM wall_posts w JOIN users a ON a.id = w.user_id WHERE w.parent_id = ? ORDER BY w.id').all(pid);
    const canRemove = (p) => canDelete(req, p.user_id) || u.id === req.user.id;
    const first = shortName(u.display_name);
    return `<section class="card wall" id="wall">
      <h2>🧱 ${esc(first)}'s wall</h2>
      <form method="post" action="/family/${u.id}/wall" class="stack wall-form">${csrfField(req)}
        <textarea name="body" rows="2" maxlength="2000" required placeholder="${u.id === req.user.id ? 'Post something on your wall… (@ to mention)' : `Write on ${esc(first)}'s wall… (@ to mention)`}" data-mentions aria-label="Write on the wall"></textarea>
        <div><button class="btn small primary">Post</button></div>
      </form>
      ${list.length ? `<ul class="wall-list">${list.map((p) => `
        <li class="wall-post" id="w${p.id}">
          <div class="wall-head">${avatar(p.author, 'sm')}<b><a href="/family/${p.user_id}">${nameTag(p.author)}</a></b><span class="muted small">${when(p.created_at)}</span>
            ${canRemove(p) ? `<form method="post" action="/wall/${p.id}/delete" class="push" data-confirm="Delete this wall post and its comments?">${csrfField(req)}<button class="link danger small">Delete</button></form>` : ''}</div>
          <div class="wall-body">${richWithMentions(p.body, resolve, esc, { meId: req.user.id })}</div>
          ${reactionBar(`/wall/${p.id}/react`, reactionSummary(q, 'wall', p.id, req.user.id), csrfField(req))}
          <ul class="wall-comments">${comments(p.id).map((c) => `<li id="w${c.id}">${avatar(c.author, 'sm')}<div class="grow"><b><a href="/family/${c.user_id}">${nameTag(c.author)}</a></b> <span class="muted small">${when(c.created_at)}</span>
            ${canRemove(c) ? `<form method="post" action="/wall/${c.id}/delete" class="inline-form">${csrfField(req)}<button class="link danger small" aria-label="Delete comment">✕</button></form>` : ''}
            <div>${richWithMentions(c.body, resolve, esc, { meId: req.user.id })}</div></div></li>`).join('')}</ul>
          <form method="post" action="/wall/${p.id}/comment" class="row wall-reply">${csrfField(req)}<input name="body" maxlength="1000" required placeholder="Write a comment…" aria-label="Write a comment" data-mentions><button class="btn small">Reply</button></form>
        </li>`).join('')}</ul>` : '<p class="muted">Nothing on the wall yet. Be the first!</p>'}
      ${more ? `<p><a class="btn small" href="/family/${u.id}?wall_before=${list.at(-1).id}#wall">Older posts ›</a></p>` : ''}
    </section>
    <script src="/static/js/mention-pop.js" defer></script>`;
  }

  function songHtml(u) {
    if (!u.profile_song) return '';
    const f = q("SELECT id, original_name, caption FROM files WHERE id = ? AND kind = 'audio' AND is_private = 0").get(u.profile_song);
    if (!f) return '';
    const name = f.caption || f.original_name.replace(/\.[^.]+$/, '');
    return `<div class="profile-song" data-profile-song><button type="button" class="song-play" aria-label="Play ${esc(name)}">▶</button>
      <div class="grow"><span class="muted small">🎵 Profile song</span><b class="song-name">${esc(name)}</b><span class="song-bar"><i></i></span></div>
      <label class="check small song-auto" title="Start profile songs by themselves when a page opens (browsers may still ask for a tap)"><input type="checkbox" data-song-auto> Autoplay</label>
      <audio src="/f/${f.id}" preload="none" loop></audio></div>`;
  }

  function top8Html(req, u) {
    const ids = top8Of(u);
    if (!ids.length) return u.id === req.user.id ? '<section class="card top8"><h2>⭐ Top 8</h2><p class="muted">Pick your Top 8 on <a href="/account#page">your account page</a>.</p></section>' : '';
    const people = ids.map((id) => q('SELECT id, display_name, disabled FROM users WHERE id = ?').get(id)).filter((p) => p && !p.disabled);
    if (!people.length) return '';
    return `<section class="card top8"><h2>⭐ ${esc(shortName(u.display_name))}'s Top 8</h2>
      <div class="top8-grid">${people.map((p, i) => `<a href="/family/${p.id}" class="top8-item"><span class="top8-rank">${i + 1}</span>${avatar(p.display_name, 'lg')}<span>${nameTag(p.display_name, shortName(p.display_name))}</span></a>`).join('')}</div></section>`;
  }

  function storiesOf(uid, viewer) {
    return q(`SELECT s.*, f.kind, f.mime, (SELECT COUNT(*) FROM story_views v WHERE v.story_id = s.id) AS views,
                     EXISTS(SELECT 1 FROM story_views v WHERE v.story_id = s.id AND v.user_id = ?) AS seen
              FROM stories s JOIN files f ON f.id = s.file_id WHERE s.user_id = ? AND s.expires_at > ? ORDER BY s.id`).all(viewer, uid, now());
  }

  // The bits the profile page (profile.js) puts together.
  ctx.profileParts = (req, u) => {
    const t = liveTheme(u);
    const style = [t.accent && `--p-accent:${t.accent}`, t.bg && `--p-bg:${t.bg}`, t.back && `--p-back:url(${photoUrl(t.back)})`].filter(Boolean).join(';');
    const live = storiesOf(u.id, req.user.id);
    return {
      wrapClass: `profile-page${t.back ? ' has-back' : ''}${t.bg ? ' has-bg' : ''}${t.accent ? ' has-accent' : ''}`,
      style,
      banner: t.header ? `<div class="profile-banner" style="background-image:url(${photoUrl(t.header)})" role="img" aria-label="Profile header picture"></div>` : '',
      story: live.length ? `<button type="button" class="story-ring${live.every((s) => s.seen) ? ' seen' : ''}" data-story-user="${u.id}" title="See ${esc(shortName(u.display_name))}'s story">⭕ Story (${live.length})</button>` : '',
      song: songHtml(u),
      top8: top8Html(req, u),
      wall: wallHtml(req, u),
    };
  };

  // ---------- the wall ----------
  const userById = (id) => q('SELECT * FROM users WHERE id = ? AND disabled = 0').get(Number(id));
  // where: a phrase, or (id) => a phrase for that person ("on your wall" for the wall's owner).
  function tellMentions(body, actor, where, url, ref) {
    const got = new Set();
    for (const [id, why] of mentions.targets(mentions.parse(body), actor.id)) {
      const w = typeof where === 'function' ? where(id) : where;
      for (const uid of notifier.notify({ to: [id], type: 'mention', actor: actor.id, title: `${mentions.titleFor(actor.display_name, why)} ${w}`, body: snippet(body), url, ref, urgent: true })) got.add(uid);
    }
    return got;
  }
  app.post('/family/:id(\\d+)/wall', (req, res) => {
    const u = userById(req.params.id);
    if (!u) return res.status(404).send('No such member.');
    const body = clean(req.body.body, 2000);
    if (!body) return res.redirect(`/family/${u.id}#wall`);
    const id = Number(q('INSERT INTO wall_posts (profile_id, user_id, body, created_at) VALUES (?,?,?,?)').run(u.id, req.user.id, body, now()).lastInsertRowid);
    const url = `/family/${u.id}#w${id}`;
    const got = tellMentions(body, req.user, (to) => (to === u.id ? 'on your wall' : u.id === req.user.id ? 'on their wall' : `on ${u.display_name}'s wall`), url, `wall:${id}`);
    if (u.id !== req.user.id && !got.has(u.id)) notifier.notify({ to: [u.id], type: 'wall', actor: req.user.id, title: `${req.user.display_name} wrote on your wall`, body: snippet(body), url, ref: `wall:${id}` });
    res.redirect(url);
  });
  app.post('/wall/:id(\\d+)/comment', (req, res) => {
    const p = q('SELECT * FROM wall_posts WHERE id = ? AND parent_id IS NULL').get(Number(req.params.id));
    if (!p) return res.status(404).send('That wall post is gone.');
    const body = clean(req.body.body, 1000);
    if (!body) return res.redirect(`/family/${p.profile_id}#w${p.id}`);
    const id = Number(q('INSERT INTO wall_posts (profile_id, user_id, parent_id, body, created_at) VALUES (?,?,?,?,?)').run(p.profile_id, req.user.id, p.id, body, now()).lastInsertRowid);
    const url = `/family/${p.profile_id}#w${id}`;
    const got = tellMentions(body, req.user, 'in a wall comment', url, `wall:${id}`);
    const people = new Set([p.user_id, p.profile_id, ...q('SELECT DISTINCT user_id FROM wall_posts WHERE parent_id = ?').all(p.id).map((r) => r.user_id)]);
    const to = [...people].filter((x) => x !== req.user.id && !got.has(x));
    notifier.notify({ to, type: 'wall', actor: req.user.id, title: (n) => (n > 1 ? `${n} new comments on a wall post` : `${req.user.display_name} commented on a wall post`), body: `${req.user.display_name}: ${snippet(body, 120)}`, url, ref: `wallpost:${p.id}`, merge: true, pushEvery: 60_000 });
    res.redirect(url);
  });
  app.post('/wall/:id(\\d+)/delete', (req, res) => {
    const p = q('SELECT * FROM wall_posts WHERE id = ?').get(Number(req.params.id));
    if (!p || !(canDelete(req, p.user_id) || p.profile_id === req.user.id)) return res.status(403).send('You can delete your own posts, and anything on your own wall.');
    q('DELETE FROM wall_posts WHERE id = ?').run(p.id);
    res.redirect(`/family/${p.profile_id}#wall`);
  });
  app.post('/wall/:id(\\d+)/react', (req, res) => {
    const p = q('SELECT id, profile_id FROM wall_posts WHERE id = ?').get(Number(req.params.id));
    if (!p) return res.status(404).send('Not found');
    const list = toggleReaction(q, 'wall', p.id, req.user.id, String(req.body.emoji || ''), now());
    if (req.accepts(['html', 'json']) === 'json') return res.json({ reactions: list });
    res.redirect(`/family/${p.profile_id}#w${p.id}`);
  });

  // ---------- your profile page settings (account page) ----------
  ctx.profilePageForm = (req, u) => {
    const t = liveTheme(u);
    const top = top8Of(u);
    const members = q('SELECT id, display_name FROM users WHERE disabled = 0 AND id != ? ORDER BY display_name COLLATE NOCASE').all(u.id);
    const songs = q("SELECT id, original_name, caption FROM files WHERE kind = 'audio' AND is_private = 0 AND id NOT IN (SELECT file_id FROM chat WHERE voice_secs IS NOT NULL AND file_id IS NOT NULL) ORDER BY created_at DESC LIMIT 300").all();
    const [bm, bd, by] = (() => { const m = /^(?:(\d{4})-)?(\d{2})-(\d{2})$/.exec(u.birthday || ''); return m ? [Number(m[2]), Number(m[3]), m[1] || ''] : [0, 0, '']; })();
    const pic = (id, field, label) => (id ? `<span class="theme-pic"><img src="${photoUrl(id)}" alt=""><label class="check small"><input type="checkbox" name="clear_${field}" value="1"> Remove the ${label}</label></span>` : `<span class="muted small">None. Open any photo in Photo/Vid &amp; Files and press “Use on my profile”.</span>`);
    return `<section class="card" id="page">
      <h2>Your profile page</h2>
      ${req.query.ok === 'page' ? '<p class="ok">Profile page saved.</p>' : ''}
      <form method="post" action="/account/page" class="stack">${csrfField(req)}
        <fieldset class="colorset"><legend>Accent color</legend>
          <div class="swatches" data-target="theme-accent">
            <button type="button" class="swatch none${t.accent ? '' : ' on'}" data-color="" title="Site default" aria-label="Site default">A</button>
            ${SWATCHES.map((c) => `<button type="button" class="swatch${c === t.accent ? ' on' : ''}" data-color="${c}" style="background:${c}" aria-label="Color ${c}"></button>`).join('')}
          </div><input type="hidden" name="accent" id="theme-accent" value="${esc(t.accent)}"></fieldset>
        <label>Page background<select name="bg">${PROFILE_BGS.map(([c, l]) => `<option value="${c}"${c === t.bg ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <div class="grid-2"><div><span class="label-like">Header picture</span>${pic(t.header, 'header', 'header')}</div><div><span class="label-like">Background picture</span>${pic(t.back, 'back', 'background')}</div></div>
        <label>🎵 Profile song <span class="muted small">(plays on your page; any song uploaded to Photo/Vid &amp; Files)</span>
          <select name="song"><option value="">No song</option>${songs.map((s) => `<option value="${s.id}"${s.id === u.profile_song ? ' selected' : ''}>${esc(s.caption || s.original_name)}</option>`).join('')}</select></label>
        <fieldset class="top8-pick"><legend>⭐ Top 8 <span class="muted small">(your favorite people, in order)</span></legend>
          <div class="grid-4">${Array.from({ length: 8 }, (_, i) => `<label class="small">#${i + 1}<select name="top8">${['<option value="">—</option>', ...members.map((m) => `<option value="${m.id}"${top[i] === m.id ? ' selected' : ''}>${esc(m.display_name)}</option>`)].join('')}</select></label>`).join('')}</div></fieldset>
        <fieldset class="bday"><legend>🎂 Birthday <span class="muted small">(goes on the family calendar, and everyone gets a reminder on the day)</span></legend>
          <div class="row"><select name="bday_month" aria-label="Month"><option value="">Month</option>${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'].map((m, i) => `<option value="${i + 1}"${bm === i + 1 ? ' selected' : ''}>${m}</option>`).join('')}</select>
          <select name="bday_day" aria-label="Day"><option value="">Day</option>${Array.from({ length: 31 }, (_, i) => `<option${bd === i + 1 ? ' selected' : ''}>${i + 1}</option>`).join('')}</select>
          <input name="bday_year" inputmode="numeric" maxlength="4" value="${esc(by)}" placeholder="Year (optional)" class="year-in" aria-label="Year (optional)"></div>
          <p class="muted small">Leave the year empty if you'd rather not share your age.</p></fieldset>
        <div><button class="btn primary">Save profile page</button> <a class="btn" href="/family/${u.id}">See my page</a></div>
      </form>
    </section>`;
  };
  app.post('/account/page', (req, res) => {
    const u = q('SELECT * FROM users WHERE id = ?').get(req.user.id);
    const t = liveTheme(u);
    const accent = colorOk(String(req.body.accent || '')) ? String(req.body.accent) : '';
    const bg = PROFILE_BGS.some(([c]) => c === req.body.bg) ? String(req.body.bg) : '';
    const theme = { accent, bg, header: req.body.clear_header === '1' ? 0 : t.header, back: req.body.clear_back === '1' ? 0 : t.back };
    const song = req.body.song && audioOk(req.body.song) ? Number(req.body.song) : null;
    const top = [...new Set([].concat(req.body.top8 || []).map(Number).filter((id) => id && id !== u.id && userById(id)))].slice(0, 8);
    const m = Number(req.body.bday_month); const d = Number(req.body.bday_day); const y = String(req.body.bday_year || '').trim();
    let birthday = '';
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) birthday = `${/^(19|20)\d{2}$/.test(y) ? `${y}-` : ''}${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    q('UPDATE users SET profile_theme = ?, profile_song = ?, top8 = ?, birthday = ? WHERE id = ?').run(JSON.stringify(theme), song, JSON.stringify(top), birthday, u.id);
    res.redirect('/account?ok=page#page');
  });
  // From a photo page: use this picture as my profile header or background.
  app.post('/media/:id(\\d+)/profile', (req, res) => {
    const id = Number(req.params.id);
    if (!photoOk(id)) return res.status(400).send('Only photos that are not private can go on a profile.');
    const u = q('SELECT * FROM users WHERE id = ?').get(req.user.id);
    const t = liveTheme(u);
    if (req.body.as === 'back') t.back = id; else t.header = id;
    q('UPDATE users SET profile_theme = ? WHERE id = ?').run(JSON.stringify(t), u.id);
    res.redirect(`/family/${u.id}`);
  });

  // ---------- status board (Home) ----------
  ctx.statusCard = (req) => {
    const people = q("SELECT id, display_name, status_emoji, status_text, status_at FROM users WHERE disabled = 0 AND (status_text != '' OR status_emoji != '') ORDER BY status_at DESC, display_name LIMIT 12").all();
    const meU = q('SELECT status_emoji, status_text FROM users WHERE id = ?').get(req.user.id);
    return `<section class="card status-card">
      <div class="card-head"><h2>💬 What everyone's up to</h2></div>
      <form method="post" action="/status" class="row status-form">${csrfField(req)}
        <input name="status_emoji" value="${esc(meU.status_emoji)}" maxlength="20" class="icon-in" placeholder="🙂" aria-label="Status emoji">
        <input name="status_text" value="${esc(meU.status_text)}" maxlength="60" placeholder="What are you up to?" class="grow" aria-label="Your status">
        <button class="btn small primary">Update</button></form>
      ${people.length ? `<ul class="status-list">${people.map((p) => `<li><a href="/family/${p.id}">${avatar(p.display_name, 'sm')}</a><span><b>${nameTag(p.display_name, shortName(p.display_name))}</b> ${esc(p.status_emoji)} ${esc(p.status_text)}</span>${p.status_at ? `<span class="muted small">${when(p.status_at)}</span>` : ''}</li>`).join('')}</ul>` : '<p class="muted small">Nobody has a status yet. Be the first!</p>'}
    </section>`;
  };
  app.post('/status', (req, res) => {
    let emoji = String(req.body.status_emoji || '').trim();
    if (emoji && !emojiOk(emoji)) emoji = '';
    const text = clean(req.body.status_text, 60).replace(/\n/g, ' ');
    q('UPDATE users SET status_emoji = ?, status_text = ?, status_at = ? WHERE id = ?').run(emoji, text, now(), req.user.id);
    refreshDirectory?.();
    res.redirect('/');
  });

  // ---------- stories ----------
  app.get('/api/stories', (req, res) => {
    const rows = q(`SELECT s.id, s.user_id, s.caption, s.created_at, s.file_id, f.kind, u.display_name,
                           EXISTS(SELECT 1 FROM story_views v WHERE v.story_id = s.id AND v.user_id = ?) AS seen,
                           (SELECT COUNT(*) FROM story_views v WHERE v.story_id = s.id AND v.user_id != s.user_id) AS views
                    FROM stories s JOIN files f ON f.id = s.file_id JOIN users u ON u.id = s.user_id
                    WHERE s.expires_at > ? ORDER BY s.id`).all(req.user.id, now());
    const people = new Map();
    for (const r of rows) {
      const p = people.get(r.user_id) || { user_id: r.user_id, name: r.display_name, mine: r.user_id === req.user.id, items: [] };
      const f = q('SELECT * FROM files WHERE id = ?').get(r.file_id);
      p.items.push({ id: r.id, kind: r.kind, src: r.kind === 'photo' && ctx.photos ? ctx.photos.webUrl(f) : `/f/${r.file_id}`, caption: r.caption, at: r.created_at, seen: !!r.seen, views: p.mine ? r.views : undefined });
      people.set(r.user_id, p);
    }
    // Mine first, then people with something I have not seen, newest first.
    const list = [...people.values()].sort((a, b) => (b.mine - a.mine) || (a.items.every((i) => i.seen) - b.items.every((i) => i.seen)) || (b.items.at(-1).at - a.items.at(-1).at));
    res.json({ people: list });
  });
  app.get('/api/stories/:id(\\d+)/viewers', (req, res) => {
    const s = q('SELECT * FROM stories WHERE id = ?').get(Number(req.params.id));
    if (!s || s.user_id !== req.user.id) return res.status(403).json({ error: 'Only you can see who looked at your story.' });
    res.json({ viewers: q('SELECT u.display_name AS name, v.at FROM story_views v JOIN users u ON u.id = v.user_id WHERE v.story_id = ? AND v.user_id != ? ORDER BY v.at DESC').all(s.id, s.user_id) });
  });
  app.post('/api/stories/:id(\\d+)/seen', (req, res) => {
    const s = q('SELECT id FROM stories WHERE id = ? AND expires_at > ?').get(Number(req.params.id), now());
    if (s) q('INSERT OR IGNORE INTO story_views (story_id, user_id, at) VALUES (?,?,?)').run(s.id, req.user.id, now());
    res.json({ ok: true });
  });
  app.post('/stories', F.withChatUpload('file'), (req, res) => {
    const f = req.file;
    if (!f) return res.status(400).send('Choose a photo or video for your story.');
    if (!/^(image|video)\//.test(f.mimetype || '')) { try { fs.rmSync(f.path, { force: true }); } catch { /* temp file */ } return res.status(400).send('A story is a photo or a video.'); }
    const keep = req.body.keep === '1';
    const [fileId] = F.saveFiles(req, { folderId: F.systemFolder('stories'), caption: clean(req.body.caption, 140), via: 'story' });
    const id = Number(q('INSERT INTO stories (user_id, file_id, caption, keep, created_at, expires_at) VALUES (?,?,?,?,?,?)').run(req.user.id, fileId, clean(req.body.caption, 140), keep ? 1 : 0, now(), now() + STORY_MS).lastInsertRowid);
    q('INSERT OR IGNORE INTO story_views (story_id, user_id, at) VALUES (?,?,?)').run(id, req.user.id, now());
    const others = mentions.users().map((x) => x.id).filter((x) => x !== req.user.id);
    notifier.notify({ to: others, type: 'stories', actor: req.user.id, title: `${req.user.display_name} posted a story`, body: clean(req.body.caption, 100), url: `/?story=${req.user.id}`, ref: `story:${req.user.id}`, merge: true, pushEvery: 3600_000 });
    if (req.accepts(['html', 'json']) === 'json') return res.json({ ok: true, id });
    res.redirect('/');
  });
  app.post('/api/stories/:id(\\d+)/delete', (req, res) => {
    const s = q('SELECT * FROM stories WHERE id = ?').get(Number(req.params.id));
    if (!s || !canDelete(req, s.user_id)) return res.status(403).json({ error: 'You can only delete your own story.' });
    endStory(s, req.user.id);
    res.json({ ok: true });
  });
  // When a story ends its picture goes too, unless the person chose to keep it.
  function endStory(s, actorId) {
    const f = s.file_id ? q('SELECT * FROM files WHERE id = ?').get(s.file_id) : null;
    q('DELETE FROM stories WHERE id = ?').run(s.id);
    if (f && !s.keep && f.folder_id === F.systemFolder('stories')) F.deleteFileRow(f, actorId, 'story ended');
  }
  function sweep() {
    try { for (const s of q('SELECT * FROM stories WHERE expires_at <= ?').all(now())) endStory(s, s.user_id); } catch (e) { console.error('story cleanup failed:', e.message); }
  }
  setInterval(sweep, 10 * 60_000).unref();
  setTimeout(sweep, 15_000).unref();

  // The row of story circles on Home (the viewer is public/js/stories.js).
  ctx.storyBar = (req) => `<section class="story-bar" id="story-bar" data-me="${req.user.id}">
      <form class="story-add" method="post" action="/stories" enctype="multipart/form-data">${csrfField(req)}
        <label class="story-circle add" title="Add to your story">＋<input type="file" name="file" accept="image/*,video/*" hidden data-story-file></label><span>Your story</span></form>
      <div class="story-people"></div>
    </section>`;

  return { themeOf, top8Of };
}
