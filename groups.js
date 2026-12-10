// Ping groups the admin makes (@cousins, @kids, @game-night). Anyone can type @groupname in chat or the forum
// to alert everyone in the group.
import { esc, avatar } from './views.js';
import { isReserved } from './mentions.js';

export const slugFrom = (name) => String(name || '').toLowerCase().trim().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 24);

export function mountGroups(app, ctx) {
  const { q, now, tx, page, csrfField, requireAdmin, audit } = ctx;
  const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);

  function view(req, { msg = '', error = '' } = {}) {
    const groups = q('SELECT * FROM groups ORDER BY slug').all();
    const users = q('SELECT id, display_name FROM users WHERE disabled = 0 ORDER BY display_name COLLATE NOCASE').all();
    const members = new Map();
    for (const m of q('SELECT group_id, user_id FROM group_members').all()) members.set(m.group_id, new Set([...(members.get(m.group_id) || []), m.user_id]));
    return page(req, {
      title: 'Ping groups', active: 'admin', body: `
    <p><a href="/admin" class="muted">← Members</a></p>
    <h1>Ping groups</h1>
    <p class="muted">Make a group, add the people in it, and anyone can type <span class="mono">@groupname</span> in chat or the forum to alert all of them at once. These words also work for everybody: <span class="mono">@everyone</span> (all members), <span class="mono">@here</span> (whoever is online right now) and <span class="mono">@admins</span>.</p>
    ${msg ? `<p class="ok">${esc(msg)}</p>` : ''}${error ? `<p class="error">${esc(error)}</p>` : ''}
    <section class="card stack">
      <h2>New group</h2>
      <form method="post" action="/admin/groups" class="row">${csrfField(req)}
        <input name="name" required maxlength="40" placeholder="Group name, e.g. Cousins" aria-label="Group name" class="grow">
        <button class="btn primary">Make group</button></form>
    </section>
    ${groups.map((g) => `
    <section class="card stack">
      <div class="card-head"><h2 style="text-transform:none"><span class="mono">@${esc(g.slug)}</span> · ${esc(g.name)}</h2>
        <form method="post" action="/admin/groups/${g.id}/delete" data-confirm="Delete the group @${esc(g.slug)}? Nobody is removed from the site.">${csrfField(req)}<button class="btn small danger">Delete group</button></form></div>
      <form method="post" action="/admin/groups/${g.id}/members" class="stack">${csrfField(req)}
        <div class="member-checks">${users.map((u) => `<label class="check"><input type="checkbox" name="u${u.id}" value="1"${members.get(g.id)?.has(u.id) ? ' checked' : ''}> ${avatar(u.display_name, 'sm')} ${esc(u.display_name)}</label>`).join('')}</div>
        <div><button class="btn primary">Save members</button></div>
      </form>
      <form method="post" action="/admin/groups/${g.id}/rename" class="row">${csrfField(req)}
        <input name="name" maxlength="40" value="${esc(g.name)}" aria-label="Group name"><button class="btn small">Rename</button>
        <span class="muted small">(the @word stays <span class="mono">@${esc(g.slug)}</span>)</span></form>
    </section>`).join('')}
    ${groups.length ? '' : '<p class="muted">No groups yet.</p>'}`,
    });
  }

  app.get('/admin/groups', requireAdmin, (req, res) => res.send(view(req)));

  app.post('/admin/groups', requireAdmin, (req, res) => {
    const name = cleanName(req.body.name);
    const slug = slugFrom(name);
    if (!name || slug.length < 2) return res.status(400).send(view(req, { error: 'Pick a name with at least two letters or numbers.' }));
    if (isReserved(slug)) return res.status(400).send(view(req, { error: `"${slug}" is a special word (@everyone, @here, @admins). Pick another name.` }));
    if (q('SELECT 1 FROM users WHERE username = ?').get(slug)) return res.status(400).send(view(req, { error: `Someone already uses the username "${slug}". Pick another group name.` }));
    if (q('SELECT 1 FROM groups WHERE slug = ?').get(slug)) return res.status(400).send(view(req, { error: `There is already a group called @${slug}.` }));
    q('INSERT INTO groups (slug, name, created_by, created_at) VALUES (?,?,?,?)').run(slug, name, req.user.id, now());
    audit(req.user.id, 'group_add', null, { slug });
    res.redirect('/admin/groups');
  });
  const groupOr404 = (req, res) => {
    const g = q('SELECT * FROM groups WHERE id = ?').get(Number(req.params.id));
    if (!g) res.status(404).send(view(req, { error: 'No such group.' }));
    return g;
  };
  app.post('/admin/groups/:id(\\d+)/members', requireAdmin, (req, res) => {
    const g = groupOr404(req, res); if (!g) return;
    const active = q('SELECT id FROM users WHERE disabled = 0').all().map((u) => u.id);
    tx(() => {
      q('DELETE FROM group_members WHERE group_id = ?').run(g.id);
      for (const id of active) if (req.body[`u${id}`] === '1') q('INSERT INTO group_members (group_id, user_id) VALUES (?,?)').run(g.id, id);
    });
    audit(req.user.id, 'group_members', g.id, { slug: g.slug });
    res.redirect('/admin/groups');
  });
  app.post('/admin/groups/:id(\\d+)/rename', requireAdmin, (req, res) => {
    const g = groupOr404(req, res); if (!g) return;
    const name = cleanName(req.body.name);
    if (name) q('UPDATE groups SET name = ? WHERE id = ?').run(name, g.id);
    res.redirect('/admin/groups');
  });
  app.post('/admin/groups/:id(\\d+)/delete', requireAdmin, (req, res) => {
    const g = groupOr404(req, res); if (!g) return;
    q('DELETE FROM groups WHERE id = ?').run(g.id);
    audit(req.user.id, 'group_delete', g.id, { slug: g.slug });
    res.redirect('/admin/groups');
  });
}
