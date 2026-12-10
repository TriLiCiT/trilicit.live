// @ suggestions in the forum's message boxes (the chat has its own, built into chat.js).
// Type @ and the first letters of a name, a group, or everyone / here / admins, then press Tab or Enter, or tap one.
(() => {
  const areas = document.querySelectorAll('textarea[data-mentions]');
  if (!areas.length) return;
  const COLOR = /^#[0-9a-f]{6}$/i;
  const SPECIALS = [
    { special: 'everyone', icon: '📣', note: 'alert all members' },
    { special: 'here', icon: '🟢', note: 'whoever is online now' },
    { special: 'admins', icon: '🛡️', note: 'the admins' },
  ];
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const hue = (name) => { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
  const initials = (name) => name.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

  let members = []; let groups = [];
  fetch('/api/members').then((r) => r.json()).then((d) => { members = d.members || []; groups = d.groups || []; }).catch(() => { /* no suggestions, typing @name still works */ });

  const pop = el('div', 'pop float mention-pop'); pop.id = 'mention-pop'; pop.setAttribute('role', 'listbox'); pop.hidden = true;
  document.body.append(pop);
  let area = null; let items = []; let idx = 0;

  function close() { pop.hidden = true; items = []; if (area) area.removeAttribute('aria-expanded'); }

  function avatarEl(u) {
    const a = el('span', 'avatar sm');
    if (u.avatar && u.avatar.startsWith('/avatar/')) { a.classList.add('has-img'); const img = el('img'); img.src = u.avatar; img.alt = ''; a.append(img); }
    else { a.style.setProperty('--h', hue(u.name)); a.textContent = initials(u.name); }
    return a;
  }

  function place() {
    const r = area.getBoundingClientRect();
    const h = pop.offsetHeight; const w = pop.offsetWidth;
    const below = r.bottom + 4; const room = window.innerHeight - below - 8;
    const top = h <= room || r.top < h + 12 ? Math.min(below, Math.max(8, window.innerHeight - h - 8)) : r.top - h - 4;
    pop.style.top = `${Math.max(8, top)}px`;
    pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
  }

  function show(list) {
    items = list; idx = 0;
    if (!list.length) { close(); return; }
    pop.replaceChildren();
    list.forEach((it, i) => {
      const b = el('button', `opt${i === 0 ? ' on' : ''}`); b.type = 'button'; b.setAttribute('role', 'option');
      if (it.special) b.append(el('span', 'emo', it.icon), el('span', '', `@${it.special}`), el('span', 'muted', it.note));
      else if (it.group) b.append(el('span', 'emo', '👥'), el('span', '', `@${it.group}`), el('span', 'muted', `${it.n} ${it.n === 1 ? 'person' : 'people'}`));
      else {
        const nm = el('span', 'uname', it.name); if (COLOR.test(it.color || '')) nm.style.color = it.color;
        b.append(avatarEl(it), nm, el('span', 'muted', `@${it.username}`));
      }
      b.addEventListener('mousedown', (e) => { e.preventDefault(); choose(i); });
      pop.append(b);
    });
    pop.hidden = false; area.setAttribute('aria-expanded', 'true');
    place();
  }

  function move(d) {
    idx = (idx + d + items.length) % items.length;
    [...pop.children].forEach((c, i) => c.classList.toggle('on', i === idx));
    pop.children[idx].scrollIntoView({ block: 'nearest' });
  }

  function choose(i) {
    const it = items[i]; if (!it || !area) return;
    const pos = area.selectionStart; const before = area.value.slice(0, pos); const after = area.value.slice(pos);
    const next = before.replace(/@[a-z0-9._-]*$/i, `@${it.special || it.group || it.username} `);
    area.value = next + after; area.selectionStart = area.selectionEnd = next.length;
    close(); area.focus();
  }

  function suggest() {
    if (!area) return;
    const before = area.value.slice(0, area.selectionStart);
    const at = /(?:^|[\s(])@([a-z0-9._-]*)$/i.exec(before);
    if (!at) { close(); return; }
    const p = at[1].toLowerCase();
    const list = members.filter((u) => u.username.toLowerCase().startsWith(p) || u.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(p)) || u.name.toLowerCase().startsWith(p)).slice(0, 6);
    groups.filter((g) => g.slug.toLowerCase().startsWith(p)).slice(0, 3).forEach((g) => list.push({ group: g.slug, n: g.n }));
    SPECIALS.filter((s) => s.special.startsWith(p)).forEach((s) => list.push(s));
    show(list);
  }

  areas.forEach((a) => {
    a.setAttribute('aria-autocomplete', 'list'); a.setAttribute('aria-controls', pop.id);
    a.addEventListener('input', () => { area = a; suggest(); });
    a.addEventListener('click', () => { area = a; suggest(); });
    a.addEventListener('blur', () => { setTimeout(() => { if (area === a && document.activeElement !== a) close(); }, 120); });
    a.addEventListener('keydown', (e) => {
      if (pop.hidden || !items.length || area !== a) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); move(1); } else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); choose(idx); } else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
  });
  window.addEventListener('resize', close);
  window.addEventListener('scroll', () => { if (!pop.hidden) place(); }, { passive: true, capture: true });
})();
