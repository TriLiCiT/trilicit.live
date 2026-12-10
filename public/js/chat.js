// Family chat in the browser. Everything that came from another person is put on the page with
// textContent / DOM calls (never innerHTML), so a message can never run code.
(() => {
  const root = document.getElementById('chat');
  const box = document.getElementById('messages');
  const form = document.getElementById('chat-form');
  const input = document.getElementById('chat-input');
  const sendBtn = document.getElementById('send');
  const onlineEl = document.getElementById('online');
  const jump = document.getElementById('jump');
  const replybar = document.getElementById('replybar');
  const attachbar = document.getElementById('attachbar');
  const fileInput = document.getElementById('chat-file');
  const mentionPop = document.getElementById('mention-pop');
  const emojiPop = document.getElementById('emoji-pop');
  const gifPop = document.getElementById('gif-pop');
  const CSRF = document.querySelector('meta[name=csrf]')?.content || '';
  const ME = Number(document.querySelector('meta[name=me]')?.content || 0);
  const ME_NAME = document.querySelector('.me-name')?.textContent || '';
  const IS_ADMIN = root.dataset.admin === '1';
  const GIPHY = root.dataset.giphy || '';
  const baseTitle = document.title;

  let rev = 0; let oldestId = 0; let hasMore = false; let polling = false; let unread = 0;
  let replyTo = null; let attach = null; let members = []; let myUser = '';
  let pinned = true; let sending = false;
  const msgs = new Map(); // id -> { data, el }
  const COLOR = /^#[0-9a-f]{6}$/i;

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const hue = (name) => { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
  const initials = (name) => name.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  const fmtTime = (ms) => {
    const d = new Date(ms); const t = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${t}`;
  };
  const dayOf = (ms) => new Date(ms).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  const nearBottom = () => box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  const toBottom = () => { box.scrollTop = box.scrollHeight; pinned = true; jump.hidden = true; };

  function avatarEl(m) {
    const a = el('span', 'avatar sm'); a.title = m.author;
    if (m.avatar && m.avatar.startsWith('/avatar/')) {
      a.classList.add('has-img');
      const img = el('img'); img.src = m.avatar; img.alt = ''; img.loading = 'lazy'; a.append(img);
    } else { a.style.setProperty('--h', hue(m.author)); a.textContent = initials(m.author); }
    return a;
  }

  // ----- message text: links and @mentions -----
  function renderText(target, m) {
    const known = new Map((m.mentions || []).map((x) => [x.u.toLowerCase(), x.n]));
    const re = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])|(^|[^\w@])@([a-z0-9._-]{1,24})/gi;
    const text = m.body || ''; let i = 0; let hit;
    while ((hit = re.exec(text))) {
      target.append(text.slice(i, hit.index));
      i = hit.index + hit[0].length;
      if (hit[1]) {
        let ok = true; try { const u = new URL(hit[1]); ok = u.protocol === 'http:' || u.protocol === 'https:'; } catch { ok = false; }
        if (!ok) { target.append(hit[1]); continue; }
        const a = el('a', '', hit[1]); a.href = hit[1]; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow'; target.append(a); continue;
      }
      target.append(hit[2]); // the character before the @ (a space, or nothing)
      let cand = hit[3].toLowerCase();
      if (cand === 'everyone' && m.everyone) { target.append(el('span', 'mention everyone', '@everyone')); continue; }
      while (cand && !known.has(cand)) cand = cand.slice(0, -1);
      if (!cand) { target.append(`@${hit[3]}`); continue; }
      const span = el('span', `mention${cand === myUser ? ' me' : ''}`, `@${known.get(cand)}`);
      target.append(span, hit[3].slice(cand.length));
    }
    target.append(text.slice(i));
    if (/^(?:\p{Extended_Pictographic}[️‍\u{1F3FB}-\u{1F3FF}\p{Extended_Pictographic}]*\s*){1,3}$/u.test(text.trim())) target.classList.add('jumbo');
  }

  function renderAttachment(bubble, m) {
    const media = (child) => { const w = el('div', 'chat-media'); w.append(child); bubble.append(w); };
    if (m.gif && m.gif.startsWith('https://')) {
      const img = el('img'); img.src = m.gif; img.alt = 'GIF'; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
      img.addEventListener('load', () => { if (pinned) toBottom(); });
      media(img);
    }
    const f = m.file;
    if (!f) return;
    if (f.kind === 'photo') {
      const a = el('a'); a.href = f.page; a.target = '_blank'; a.rel = 'noopener';
      const img = el('img'); img.src = f.url; img.alt = f.name; img.loading = 'lazy';
      img.addEventListener('load', () => { if (pinned) toBottom(); });
      a.append(img); media(a);
    } else if (f.kind === 'video') {
      const v = el('video'); v.src = f.url; v.controls = true; v.preload = 'metadata'; v.playsInline = true; media(v);
    } else if (f.kind === 'audio') {
      const a = el('audio', 'chat-aud'); a.src = f.url; a.controls = true; a.preload = 'none'; bubble.append(a);
    } else {
      const a = el('a', 'file-chip', `📄 ${f.name}`); a.href = f.page; a.target = '_blank'; a.rel = 'noopener'; bubble.append(a);
    }
  }

  // ----- one message -----
  function build(m) {
    const mine = m.user_id === ME;
    const row = el('div', `msg${mine ? ' mine' : ''}`); row.dataset.id = m.id;
    const mentionsMe = !mine && ((m.mentions || []).some((x) => x.u.toLowerCase() === myUser) || m.everyone);
    if (mentionsMe) row.classList.add('mentioned');
    const bubble = el('div', 'bubble');
    const meta = el('div', 'meta');
    if (mine) meta.append(el('span', 'who', 'You'));
    else {
      const name = el('span', 'uname', m.author);
      if (COLOR.test(m.color)) name.style.color = m.color; else name.classList.add('who');
      meta.append(name);
    }
    if (m.status) meta.append(el('span', '', m.status));
    const time = el('time', '', fmtTime(m.created_at)); time.dateTime = new Date(m.created_at).toISOString();
    time.title = new Date(m.created_at).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' });
    meta.append(time);
    bubble.append(meta);

    if (m.reply) {
      const quote = el('div', `quote${m.reply.deleted ? ' gone' : ''}`);
      if (m.reply.deleted) quote.textContent = 'The message you replied to was deleted';
      else {
        quote.append(el('b', '', `↩ ${m.reply.author}`), el('span', 'snip', m.reply.snippet));
        quote.addEventListener('click', () => goTo(m.reply.id));
      }
      bubble.append(quote);
    }
    const text = el('div', 'text'); renderText(text, m); bubble.append(text);
    renderAttachment(bubble, m);

    const reactions = el('div', 'reactions');
    for (const r of m.reactions || []) {
      const b = el('button', `react${r.mine ? ' mine' : ''}`); b.type = 'button';
      b.title = r.names.join(', ');
      b.append(el('span', '', r.emoji), el('span', 'n', String(r.n)));
      b.addEventListener('click', () => react(m.id, r.emoji));
      reactions.append(b);
    }
    bubble.append(reactions);

    const actions = el('div', 'msg-actions');
    const act = (label, title, fn) => { const b = el('button', '', label); b.type = 'button'; b.title = title; b.setAttribute('aria-label', title); b.addEventListener('click', (e) => { e.stopPropagation(); fn(b); }); actions.append(b); };
    act('👍', 'React with thumbs up', () => react(m.id, '👍'));
    act('❤️', 'React with a heart', () => react(m.id, '❤️'));
    act('😂', 'React with laughing', () => react(m.id, '😂'));
    act('➕', 'More reactions', (b) => openEmoji(b, (ch) => react(m.id, ch), true));
    act('↩', 'Reply', () => startReply(m));
    if (mine || IS_ADMIN) act('🗑', 'Delete', () => del(m));
    bubble.append(actions);

    row.append(avatarEl(m), bubble);
    row.addEventListener('click', (e) => {
      if (e.target.closest('a, button, input, .quote, video, audio')) return;
      const on = row.classList.contains('focus');
      box.querySelectorAll('.msg.focus').forEach((x) => x.classList.remove('focus'));
      if (!on) row.classList.add('focus');
    });
    return row;
  }

  // ----- the list: add, update, remove, keep in order -----
  function place(row, id) {
    let before = null;
    for (const [oid, o] of msgs) { if (oid > id && (!before || oid < before.id)) before = { id: oid, el: o.el }; }
    if (before) box.insertBefore(row, before.el); else box.append(row);
  }
  function separators() {
    box.querySelectorAll('.day').forEach((d) => d.remove());
    let last = '';
    for (const row of [...box.querySelectorAll('.msg')]) {
      const day = dayOf(msgs.get(Number(row.dataset.id)).data.created_at);
      if (day !== last) { last = day; box.insertBefore(el('div', 'day', day), row); }
    }
  }
  function apply(list, { fromPoll = true } = {}) {
    let added = false; let mentionedNew = false; let fromOthers = 0;
    const stick = pinned || nearBottom();
    for (const m of list) {
      const have = msgs.get(m.id);
      if (m.deleted) {
        if (have) { have.el.remove(); msgs.delete(m.id); }
        for (const o of msgs.values()) if (o.data.reply?.id === m.id) { o.data.reply.deleted = true; const n = build(o.data); o.el.replaceWith(n); o.el = n; }
        continue;
      }
      if (have) { const n = build(m); have.el.replaceWith(n); have.data = m; have.el = n; continue; }
      if (fromPoll && hasMore && m.id < oldestId) continue; // an old message that changed (a reaction, say): not loaded here
      const row = build(m);
      msgs.set(m.id, { data: m, el: row });
      place(row, m.id);
      added = true;
      if (m.user_id !== ME) { fromOthers += 1; if ((m.mentions || []).some((x) => x.u.toLowerCase() === myUser) || m.everyone) mentionedNew = true; }
    }
    if (list.length) separators();
    box.querySelector('.empty')?.remove();
    if (!msgs.size) box.append(el('p', 'muted center empty', 'No messages yet. Say hi!'));
    oldestId = msgs.size ? Math.min(...msgs.keys()) : 0;
    box.querySelector('.older')?.remove();
    if (hasMore) {
      const b = el('button', 'btn small older', 'Load earlier messages'); b.type = 'button'; b.addEventListener('click', loadOlder);
      box.prepend(b);
    }
    if (added) {
      const mineNew = list.some((m) => !m.deleted && m.user_id === ME && !fromPoll);
      if (stick || mineNew) toBottom(); else if (fromOthers) { jump.hidden = false; jump.textContent = '↓ New messages'; }
      const maxId = Math.max(...msgs.keys(), 0);
      try { localStorage.setItem('chatSeen', String(maxId)); } catch {}
      if (fromPoll && fromOthers && document.hidden) { unread += fromOthers; document.title = `(${unread}) ${baseTitle}`; }
      if (mentionedNew && !document.hidden) markRead();
    }
  }

  async function loadOlder() {
    if (!hasMore || !oldestId) return false;
    const before = box.scrollHeight - box.scrollTop;
    const r = await fetch(`/api/chat?before=${oldestId}`);
    if (!r.ok) return false;
    const data = await r.json();
    hasMore = data.hasMore;
    apply(data.messages, { fromPoll: false });
    box.scrollTop = box.scrollHeight - before; pinned = false;
    return data.messages.length > 0;
  }
  async function goTo(id) {
    for (let tries = 0; tries < 6 && !msgs.has(id); tries++) { if (!(await loadOlder())) break; }
    const hit = msgs.get(id);
    if (!hit) return;
    hit.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    hit.el.classList.remove('flash'); void hit.el.offsetWidth; hit.el.classList.add('flash');
  }

  // ----- talking to the server -----
  const headers = { 'Content-Type': 'application/json', 'X-CSRF': CSRF };
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const r = await fetch(`/api/chat?since=${rev}`, { cache: 'no-store' });
      if (r.status === 401) { location.href = '/login'; return; }
      if (!r.ok) return;
      const data = await r.json();
      const first = rev === 0;
      if (first) { hasMore = !!data.hasMore; box.textContent = ''; }
      apply(data.messages, { fromPoll: !first });
      if (first) toBottom();
      rev = data.rev ?? rev;
      const others = (data.online || []).filter((n) => n !== ME_NAME);
      onlineEl.textContent = others.length ? `Here now: ${others.join(', ')}` : 'Nobody else is here';
      if (first && !document.hidden) markRead();
      if (data.more) { polling = false; poll(); return; }
    } catch { /* offline: try again next time */ } finally { polling = false; }
  }
  function markRead() { fetch('/api/chat/read', { method: 'POST', headers }).then(() => { const b = document.getElementById('mention-badge'); if (b) b.hidden = true; }).catch(() => {}); }

  async function react(id, emoji) {
    const r = await fetch(`/api/chat/${id}/react`, { method: 'POST', headers, body: JSON.stringify({ emoji }) });
    if (r.ok) apply([(await r.json()).message], { fromPoll: false });
    else { const e = await r.json().catch(() => ({})); if (e.error) alert(e.error); }
  }
  async function del(m) {
    if (!confirm(m.user_id === ME ? 'Delete this message?' : `Delete this message from ${m.author}?`)) return;
    const r = await fetch(`/api/chat/${m.id}/delete`, { method: 'POST', headers });
    if (r.ok) apply([{ id: m.id, deleted: true }], { fromPoll: false });
  }

  function startReply(m) {
    replyTo = m;
    document.getElementById('reply-name').textContent = m.author;
    document.getElementById('reply-snip').textContent = m.body ? m.body.replace(/\s+/g, ' ').slice(0, 80) : m.gif ? 'GIF' : m.file ? m.file.name : '';
    replybar.hidden = false; input.focus();
  }
  function stopReply() { replyTo = null; replybar.hidden = true; }
  document.getElementById('reply-cancel').addEventListener('click', stopReply);

  function setAttach(file) {
    attach = file;
    attachbar.hidden = !file;
    document.getElementById('attach-name').textContent = file ? `${file.name} (${file.size < 1048576 ? `${Math.max(1, Math.round(file.size / 1024))} KB` : `${(file.size / 1048576).toFixed(1)} MB`})` : '';
    if (!file) fileInput.value = '';
    else input.focus();
  }
  document.getElementById('attach-cancel').addEventListener('click', () => setAttach(null));
  fileInput.addEventListener('change', () => { if (fileInput.files[0]) setAttach(fileInput.files[0]); });
  input.addEventListener('paste', (e) => { const f = [...(e.clipboardData?.files || [])][0]; if (f) { e.preventDefault(); setAttach(f); } });
  ['dragover', 'drop'].forEach((ev) => root.addEventListener(ev, (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    if (ev === 'drop' && e.dataTransfer.files[0]) setAttach(e.dataTransfer.files[0]);
  }));

  function giphyPageToMedia(text) { // https://giphy.com/gifs/funny-cat-3o7TKtnuHOHHUjR38Y -> the picture itself
    const m = /^https:\/\/(?:www\.)?giphy\.com\/(?:gifs|stickers)\/([\w-]+)\/?(?:\?\S*)?$/i.exec(text);
    const id = m && m[1].split('-').pop();
    return id ? `https://media.giphy.com/media/${id}/giphy.gif` : '';
  }

  async function send(gifUrl = '') {
    if (sending) return;
    let text = input.value.trim();
    if (!text && !attach && !gifUrl) return;
    sending = true; sendBtn.disabled = true;
    try {
      if (/:[a-z0-9_+-]{2,}:/i.test(text)) { try { await EmojiPicker.load(); text = EmojiPicker.replaceShortcodes(text); } catch {} }
      if (!gifUrl && !attach) { const g = giphyPageToMedia(text); if (g) { gifUrl = g; text = ''; } }
      let r;
      if (attach) {
        r = await new Promise((resolve) => {
          const fd = new FormData();
          fd.append('body', text); if (replyTo) fd.append('reply_to', String(replyTo.id));
          fd.append('file', attach); // the file goes last
          const x = new XMLHttpRequest(); x.open('POST', '/api/chat/upload'); x.setRequestHeader('X-CSRF', CSRF);
          x.upload.onprogress = (e) => { if (e.lengthComputable) document.getElementById('attach-name').textContent = `Sending… ${Math.round((e.loaded / e.total) * 100)}%`; };
          x.onload = () => resolve({ ok: x.status < 400, status: x.status, text: x.responseText });
          x.onerror = () => resolve({ ok: false, status: 0, text: 'The upload failed. Check your connection.' });
          x.send(fd);
        });
      } else {
        const res = await fetch('/api/chat', { method: 'POST', headers, body: JSON.stringify({ body: text, gif_url: gifUrl || undefined, reply_to: replyTo?.id }) });
        r = { ok: res.ok, status: res.status, text: await res.text() };
      }
      if (!r.ok) {
        let msg = r.text; try { msg = JSON.parse(r.text).error || msg; } catch {}
        alert(msg && msg.length < 200 ? msg : 'Message not sent. Please try again.');
        return;
      }
      input.value = ''; input.style.height = ''; stopReply(); setAttach(null); closePops();
      apply([JSON.parse(r.text).message], { fromPoll: false });
      poll();
    } finally { sending = false; sendBtn.disabled = false; input.focus(); }
  }
  form.addEventListener('submit', (e) => { e.preventDefault(); send(); });

  // ----- typing: @mentions and :emoji: suggestions -----
  let popItems = []; let popIndex = 0; let popKind = '';
  function closePops() { mentionPop.hidden = true; popItems = []; emojiPop.hidden = true; gifPop.hidden = true; EmojiPicker.close(); document.getElementById('btn-emoji').classList.remove('on'); document.getElementById('btn-gif').classList.remove('on'); }
  function showPop(kind, items) {
    popKind = kind; popItems = items; popIndex = 0;
    if (!items.length) { mentionPop.hidden = true; return; }
    mentionPop.replaceChildren();
    items.forEach((it, i) => {
      const b = el('button', `opt${i === 0 ? ' on' : ''}`); b.type = 'button'; b.setAttribute('role', 'option');
      if (kind === 'emoji') b.append(el('span', 'emo', it.ch), el('span', '', `:${it.code}:`));
      else if (it.everyone) b.append(el('span', 'emo', '📣'), el('span', '', '@everyone'), el('span', 'muted', 'notify all'));
      else {
        b.append(avatarEl({ author: it.name, avatar: it.avatar }), el('span', 'uname', it.name), el('span', 'muted', `@${it.username}`));
        if (COLOR.test(it.color)) b.firstChild.nextSibling.style.color = it.color;
      }
      b.addEventListener('mousedown', (e) => { e.preventDefault(); choose(i); });
      mentionPop.append(b);
    });
    mentionPop.hidden = false;
  }
  function moveSel(d) {
    popIndex = (popIndex + d + popItems.length) % popItems.length;
    [...mentionPop.children].forEach((c, i) => c.classList.toggle('on', i === popIndex));
    mentionPop.children[popIndex].scrollIntoView({ block: 'nearest' });
  }
  function choose(i) {
    const it = popItems[i]; if (!it) return;
    const pos = input.selectionStart; const before = input.value.slice(0, pos); const after = input.value.slice(pos);
    const re = popKind === 'emoji' ? /:[a-z0-9_+-]{2,}$/i : /@[a-z0-9._-]*$/i;
    const ins = popKind === 'emoji' ? `${it.ch} ` : `@${it.everyone ? 'everyone' : it.username} `;
    const next = before.replace(re, ins);
    input.value = next + after; input.selectionStart = input.selectionEnd = next.length;
    mentionPop.hidden = true; popItems = []; input.focus();
  }
  async function suggestFor() {
    const before = input.value.slice(0, input.selectionStart);
    const at = /(?:^|[\s(])@([a-z0-9._-]*)$/i.exec(before);
    if (at) {
      const p = at[1].toLowerCase();
      const list = members.filter((u) => u.username.toLowerCase().startsWith(p) || u.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(p)) || u.name.toLowerCase().startsWith(p)).slice(0, 7);
      if ('everyone'.startsWith(p)) list.push({ everyone: true });
      showPop('mention', list); return;
    }
    const em = /(?:^|\s):([a-z0-9_+-]{2,})$/i.exec(before);
    if (em) {
      try { await EmojiPicker.load(); } catch { return; }
      if (input.value.slice(0, input.selectionStart) === before) showPop('emoji', EmojiPicker.suggest(em[1]));
      return;
    }
    mentionPop.hidden = true; popItems = [];
  }
  input.addEventListener('input', () => { input.style.height = ''; input.style.height = `${Math.min(input.scrollHeight, 160)}px`; suggestFor(); });
  input.addEventListener('click', suggestFor);
  input.addEventListener('keydown', (e) => {
    if (!mentionPop.hidden && popItems.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveSel(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); moveSel(-1); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); choose(popIndex); return; }
      if (e.key === 'Escape') { mentionPop.hidden = true; popItems = []; return; }
    }
    if (e.key === 'Escape') { if (replyTo) stopReply(); else if (attach) setAttach(null); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });

  // ----- emoji and GIF panels -----
  function insertAtCaret(text) {
    const s = input.selectionStart ?? input.value.length; const e = input.selectionEnd ?? s;
    input.value = input.value.slice(0, s) + text + input.value.slice(e);
    input.selectionStart = input.selectionEnd = s + text.length; input.focus();
  }
  function openEmoji(anchor, onPick, floatingNearAnchor = false) {
    gifPop.hidden = true; mentionPop.hidden = true;
    EmojiPicker.open(floatingNearAnchor ? { anchor, onPick } : { host: emojiPop, anchor, onPick });
  }
  document.getElementById('btn-emoji').addEventListener('click', (e) => openEmoji(e.currentTarget, (ch) => insertAtCaret(ch)));

  let gifTimer = 0;
  function openGif(anchor) {
    EmojiPicker.close(); mentionPop.hidden = true;
    if (!gifPop.hidden) { gifPop.hidden = true; anchor.classList.remove('on'); return; }
    anchor.classList.add('on'); gifPop.hidden = false; gifPop.replaceChildren();
    if (!GIPHY) {
      const note = el('div', 'gif-note');
      note.append(
        el('b', '', 'Send a GIF'),
        el('span', '', 'Paste a GIPHY link into the message box (a giphy.com/gifs/… link works), or send a GIF from your device with the 📎 button.'),
        el('span', 'muted', 'GIF search switches on when the site admin adds a GIPHY key.'),
      );
      gifPop.append(note); return;
    }
    const search = el('input', 'gif-search'); search.type = 'search'; search.placeholder = 'Search GIPHY'; search.setAttribute('aria-label', 'Search GIFs');
    const grid = el('div', 'gif-grid'); const foot = el('div', 'gif-foot', 'Powered by GIPHY');
    gifPop.append(search, grid, foot);
    const run = async () => {
      const term = search.value.trim();
      const url = new URL(`https://api.giphy.com/v1/gifs/${term ? 'search' : 'trending'}`);
      url.searchParams.set('api_key', GIPHY); url.searchParams.set('limit', '24'); url.searchParams.set('rating', 'pg'); if (term) url.searchParams.set('q', term);
      grid.replaceChildren(el('p', 'muted center', 'Loading…'));
      try {
        const r = await fetch(url, { referrerPolicy: 'no-referrer' }); const j = await r.json();
        grid.replaceChildren();
        if (!j.data?.length) { grid.append(el('p', 'muted center', 'No GIFs found.')); return; }
        for (const g of j.data) {
          const small = g.images?.fixed_width_small?.url || g.images?.fixed_height_small?.url; const full = g.images?.fixed_height?.url || g.images?.original?.url;
          if (!small || !full) continue;
          const b = el('button'); b.type = 'button'; b.title = g.title || 'GIF';
          const img = el('img'); img.src = small; img.alt = g.title || 'GIF'; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
          b.append(img); b.addEventListener('click', () => send(full)); grid.append(b);
        }
      } catch { grid.replaceChildren(el('p', 'muted center', 'GIFs could not load right now.')); }
    };
    search.addEventListener('input', () => { clearTimeout(gifTimer); gifTimer = setTimeout(run, 350); });
    run(); search.focus();
  }
  document.getElementById('btn-gif').addEventListener('click', (e) => openGif(e.currentTarget));
  document.addEventListener('mousedown', (e) => {
    if (!gifPop.hidden && !gifPop.contains(e.target) && !e.target.closest('#btn-gif')) { gifPop.hidden = true; document.getElementById('btn-gif').classList.remove('on'); }
    if (!mentionPop.hidden && !mentionPop.contains(e.target) && e.target !== input) { mentionPop.hidden = true; popItems = []; }
  });

  // ----- scrolling, tab title, polling rhythm -----
  box.addEventListener('scroll', () => { pinned = nearBottom(); if (pinned) jump.hidden = true; }, { passive: true });
  jump.addEventListener('click', toBottom);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { unread = 0; document.title = baseTitle; poll(); markRead(); } });

  fetch('/api/members').then((r) => r.json()).then((d) => {
    members = d.members || [];
    myUser = (members.find((u) => u.id === ME)?.username || '').toLowerCase();
    if (rev) { for (const o of msgs.values()) { const n = build(o.data); o.el.replaceWith(n); o.el = n; } }
  }).catch(() => {});

  poll();
  const tick = () => { poll(); setTimeout(tick, document.hidden ? 15000 : 2000); };
  setTimeout(tick, 2000);
})();
