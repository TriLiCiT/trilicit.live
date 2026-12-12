// Family chat in the browser. Everything that came from another person is put on the page with
// textContent / DOM calls (never innerHTML), so a message can never run code.
(() => {
  // Short friendly name: first word, but "Aunt May" stays "Aunt May" (same rule as views.js shortName).
  const SHORT_TITLES = /^(aunt|auntie|aunty|tia|tía|uncle|unc|tio|tío|grandma|grandpa|granny|grammy|gramma|grampa|gran|nana|nanna|papa|pop|pops|poppy|mama|momma|mom|mommy|dad|daddy|abuela|abuelo|cousin|cuz|big|lil|little|sister|sis|brother|bro|mr|mrs|ms|miss|dr|baby)\.?$/i;
  const shortName = (n) => { const w = String(n || '').trim().split(/\s+/); return w.length > 1 && SHORT_TITLES.test(w[0]) ? `${w[0]} ${w[1]}` : w[0] || ''; };
  const root = document.getElementById('chat');
  const box = document.getElementById('messages');
  const tview = document.getElementById('thread-view');
  const tbar = document.getElementById('thread-bar');
  const tpanel = document.getElementById('thread-panel');
  const mainSec = document.getElementById('chat-main');
  const composer = document.getElementById('composer');
  const writeMain = document.getElementById('write-main');
  const writeThread = document.getElementById('write-thread');
  const narrow = window.matchMedia('(max-width: 999px)');
  const touch = window.matchMedia('(hover: none)');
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
  const pollPop = document.getElementById('poll-pop');
  const CSRF = document.querySelector('meta[name=csrf]')?.content || '';
  const ME = Number(document.querySelector('meta[name=me]')?.content || 0);
  const ME_NAME = document.querySelector('.me-name')?.textContent || '';
  const IS_ADMIN = root.dataset.admin === '1';
  const GIPHY = root.dataset.giphy || '';
  const baseTitle = document.title;
  const PLACEHOLDER = input.placeholder;

  let rev = 0; let hasMore = false; let polling = false; let unread = 0;
  let replyTo = null; let attach = null; let members = []; let groups = []; let myUser = '';
  let sending = false;
  // Two lists share all the code below: the main chat, and the thread that is open (if any).
  const main = { box, msgs: new Map(), pinned: true, oldestId: 0, isThread: false };
  const thr = { box: tview, msgs: new Map(), pinned: true, oldestId: 0, isThread: true, root: 0, rootData: null, rootEl: null };
  let cur = main; // where the box at the bottom posts to
  const COLOR = /^#[0-9a-f]{6}$/i;
  const FONT = /^[a-z0-9-]{1,24}$/;
  const EFFECT = /^(?:glow|gradient|shimmer)$/;

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const hue = (name) => { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
  const initials = (name) => name.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  const fmtTime = (ms) => {
    const d = new Date(ms); const t = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${t}`;
  };
  const ago = (ms) => {
    const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (m < 1) return 'just now'; if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60); if (h < 24) return `${h} hr ago`;
    return fmtTime(ms);
  };
  const dayOf = (ms) => new Date(ms).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  const nearBottom = (L) => L.box.scrollHeight - L.box.scrollTop - L.box.clientHeight < 140;
  const toBottom = (L) => { L.box.scrollTop = L.box.scrollHeight; L.pinned = true; if (L === main) jump.hidden = true; };

  function avatarEl(m) {
    const a = el('span', 'avatar sm'); a.title = m.author;
    if (m.avatar && m.avatar.startsWith('/avatar/')) {
      a.classList.add('has-img');
      const img = el('img'); img.src = window.SmithsPrefs?.still && m.avatar_still ? m.avatar_still : m.avatar; img.alt = ''; img.loading = 'lazy'; a.append(img);
    } else { a.style.setProperty('--h', hue(m.author)); a.textContent = initials(m.author); }
    return a;
  }
  // A name in the font, color and effect its owner picked (all values are checked before they are used).
  function nameEl(m, plainClass = 'who') {
    const n = el('span', 'uname', m.author);
    const font = FONT.test(m.font || '') ? m.font : ''; const effect = EFFECT.test(m.effect || '') ? m.effect : '';
    if (font) n.classList.add(`nf-${font}`);
    if (effect) n.classList.add(`ne-${effect}`);
    if (COLOR.test(m.color || '')) { n.style.color = m.color; n.style.setProperty('--nc', m.color); }
    if (COLOR.test(m.color2 || '')) n.style.setProperty('--nc2', m.color2);
    if (!COLOR.test(m.color || '') && !font && !effect) { n.classList.remove('uname'); n.classList.add(plainClass); }
    return n;
  }

  // ----- message text: links and @mentions (people, groups, @everyone, @here, @admins) -----
  function renderText(target, m) {
    const known = new Map();
    (m.mentions || []).forEach((x) => known.set(x.u.toLowerCase(), { kind: 'user', label: x.n, u: x.u.toLowerCase() }));
    (m.groups || []).forEach((g) => known.set(g.s.toLowerCase(), { kind: 'group', label: g.s }));
    ['everyone', 'here', 'admins'].forEach((w) => { if (m[w]) known.set(w, { kind: w, label: w }); });
    const text = m.body || '';
    // @mentions in the plain stretches between links.
    const plain = (part) => {
      const re = /(^|[^\w@])@([a-z0-9._-]{1,24})/gi; let i = 0; let hit;
      while ((hit = re.exec(part))) {
        target.append(part.slice(i, hit.index), hit[1]); // the character before the @ (a space, or nothing)
        i = hit.index + hit[0].length;
        let cand = hit[2].toLowerCase();
        while (cand && !known.has(cand)) cand = cand.slice(0, -1);
        if (!cand) { target.append(`@${hit[2]}`); continue; }
        const k = known.get(cand);
        const span = k.kind === 'user' ? el('span', `mention${cand === myUser ? ' me' : ''}`, `@${k.label}`)
          : k.kind === 'group' ? el('span', 'mention group', `@${k.label}`) : el('span', 'mention everyone', `@${k.label}`);
        target.append(span, hit[2].slice(cand.length));
      }
      target.append(part.slice(i));
    };
    // Links: web links open in a new tab; links to this site show what they point at (public/js/links.js).
    let i = 0;
    for (const l of window.SiteLinks ? window.SiteLinks.find(text) : []) {
      plain(text.slice(i, l.index));
      target.append(window.SiteLinks.make(l.raw, l.kind));
      i = l.index + l.length;
    }
    plain(text.slice(i));
    if (/^(?:\p{Extended_Pictographic}[️‍\u{1F3FB}-\u{1F3FF}\p{Extended_Pictographic}]*\s*){1,3}$/u.test(text.trim())) target.classList.add('jumbo');
  }

  function renderAttachment(bubble, m, L) {
    const media = (child) => { const w = el('div', 'chat-media'); w.append(child); bubble.append(w); };
    if (m.gif && m.gif.startsWith('https://')) {
      const img = el('img'); img.src = m.gif; img.alt = 'GIF'; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
      img.addEventListener('load', () => { if (L.pinned) toBottom(L); });
      media(img);
    }
    const f = m.file;
    if (!f) return;
    if (m.voice != null) { bubble.append(voicePlayer(f.url, m.voice)); return; }
    if (f.kind === 'photo') {
      const a = el('a'); a.href = f.page; a.target = '_blank'; a.rel = 'noopener';
      const img = el('img'); img.src = f.url; img.alt = f.name; img.loading = 'lazy';
      img.addEventListener('load', () => { if (L.pinned) toBottom(L); });
      a.append(img); media(a);
    } else if (f.kind === 'video') {
      const v = el('video'); v.src = f.url; v.controls = true; v.preload = 'metadata'; v.playsInline = true; media(v);
    } else if (f.kind === 'audio') {
      const a = el('audio', 'chat-aud'); a.src = f.url; a.controls = true; a.preload = 'none'; bubble.append(a);
    } else {
      const a = el('a', 'file-chip', `📄 ${f.name}`); a.href = f.page; a.target = '_blank'; a.rel = 'noopener'; bubble.append(a);
    }
  }

  // A voice message: play/pause, a bar you can tap to jump, the time, and a speed button.
  const fmtDur = (s) => { s = Math.max(0, Math.round(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  function voicePlayer(url, secs) {
    const w = el('div', 'voice-msg');
    const play = el('button', 'vm-play', '▶'); play.type = 'button'; play.setAttribute('aria-label', 'Play voice message');
    const bar = el('div', 'vm-bar'); const fill = el('i'); bar.append(fill);
    const time = el('span', 'vm-time', fmtDur(secs));
    const speed = el('button', 'vm-speed', '1×'); speed.type = 'button'; speed.title = 'Playback speed';
    const a = new Audio(); a.preload = 'none'; a.src = url;
    const total = () => (Number.isFinite(a.duration) && a.duration > 0 ? a.duration : secs || 0);
    play.addEventListener('click', () => {
      if (a.paused) { document.querySelectorAll('.voice-msg.playing').forEach((x) => x !== w && x.dispatchEvent(new Event('stopvoice'))); a.play().catch(() => {}); } else a.pause();
    });
    w.addEventListener('stopvoice', () => a.pause());
    a.addEventListener('play', () => { play.textContent = '❚❚'; w.classList.add('playing'); });
    a.addEventListener('pause', () => { play.textContent = '▶'; w.classList.remove('playing'); });
    a.addEventListener('timeupdate', () => { const t = total(); fill.style.width = t ? `${Math.min(100, (a.currentTime / t) * 100)}%` : '0'; time.textContent = `${fmtDur(a.currentTime)} / ${fmtDur(t)}`; });
    a.addEventListener('ended', () => { fill.style.width = '0'; time.textContent = fmtDur(total()); });
    bar.addEventListener('click', (e) => { const r = bar.getBoundingClientRect(); const t = total(); if (!t) return; a.currentTime = ((e.clientX - r.left) / r.width) * t; if (a.paused) a.play().catch(() => {}); });
    speed.addEventListener('click', () => { const next = { 1: 1.5, 1.5: 2, 2: 1 }[a.playbackRate] || 1; a.playbackRate = next; speed.textContent = `${next}×`; });
    w.append(el('span', 'vm-icon', '🎤'), play, bar, time, speed);
    return w;
  }

  // ----- one message -----
  function build(m, L, { asRoot = false } = {}) {
    const mine = m.user_id === ME;
    const row = el('div', `msg${mine ? ' mine' : ''}`); row.dataset.id = m.id;
    if (!mine && m.to_me) row.classList.add('mentioned');
    const bubble = el('div', 'bubble');
    const meta = el('div', 'meta');
    if (mine) meta.append(el('span', 'who', 'You')); else meta.append(nameEl(m));
    if (m.status) meta.append(el('span', '', m.status));
    const time = el('time', '', new Date(m.created_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })); time.dateTime = new Date(m.created_at).toISOString();
    time.title = new Date(m.created_at).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' });
    meta.append(time);
    bubble.append(meta);

    if (m.reply) {
      const quote = el('div', `quote${m.reply.deleted ? ' gone' : ''}`);
      if (m.reply.deleted) quote.textContent = 'The message you replied to was deleted';
      else {
        quote.append(el('b', '', `↩ ${m.reply.author}`), el('span', 'snip', m.reply.snippet));
        quote.addEventListener('click', () => goTo(m.reply.id, L));
      }
      bubble.append(quote);
    }
    if (m.poll && window.SmithsPoll) bubble.append(window.SmithsPoll.build(m.poll));
    else { const text = el('div', 'text'); renderText(text, m); bubble.append(text); }
    renderAttachment(bubble, m, L);

    const reactions = el('div', 'reactions');
    for (const r of m.reactions || []) {
      const b = el('button', `react${r.mine ? ' mine' : ''}`); b.type = 'button';
      b.title = r.names.join(', ');
      b.append(el('span', '', r.emoji), el('span', 'n', String(r.n)));
      b.addEventListener('click', () => react(m.id, r.emoji));
      reactions.append(b);
    }
    bubble.append(reactions);

    if (!asRoot && !m.thread_root && m.thread && m.thread.n) {
      const chip = el('button', 'thread-chip'); chip.type = 'button';
      chip.append(el('span', '', `🧵 ${m.thread.n} ${m.thread.n === 1 ? 'reply' : 'replies'}`), el('span', 'muted', ` · ${m.thread.last_author} ${ago(m.thread.last_at)}`));
      if (m.thread.unread) chip.append(el('span', 'count-badge', `${m.thread.unread} new`));
      chip.addEventListener('click', (e) => { e.stopPropagation(); openThread(m.id); });
      bubble.append(chip);
    }

    const actions = el('div', 'msg-actions');
    const act = (label, title, fn) => { const b = el('button', '', label); b.type = 'button'; b.title = title; b.setAttribute('aria-label', title); b.addEventListener('click', (e) => { e.stopPropagation(); fn(b); }); actions.append(b); };
    act('👍', 'React with thumbs up', () => react(m.id, '👍'));
    act('❤️', 'React with a heart', () => react(m.id, '❤️'));
    act('😂', 'React with laughing', () => react(m.id, '😂'));
    act('➕', 'More reactions', (b) => openEmoji(b, (ch) => react(m.id, ch), true));
    act('↩', 'Reply', () => { if (L !== cur) setCur(L); startReply(m); });
    if (!asRoot && !m.thread_root && !L.isThread) act('🧵 Thread', 'Reply in a thread', () => openThread(m.id));
    act('🔗', 'Copy a link to this message', () => copyLink(m));
    if (mine || IS_ADMIN) act('🗑', 'Delete', () => del(m));
    bubble.append(actions);

    row.append(avatarEl(m), bubble);
    row.addEventListener('click', (e) => {
      if (e.target.closest('a, button, input, .quote, video, audio, .poll-box')) return;
      // Phones and tablets: tapping a message opens a menu with everything you can do with it.
      if (touch.matches) { openSheet(m, L, { asRoot }); return; }
      const on = row.classList.contains('focus');
      L.box.querySelectorAll('.msg.focus').forEach((x) => x.classList.remove('focus'));
      if (!on) row.classList.add('focus');
    });
    return row;
  }
  const rebuild = (o, L) => { const n = build(o.data, L); o.el.replaceWith(n); o.el = n; };

  // ----- a list: add, update, remove, keep in order -----
  function place(row, id, L) {
    let before = null;
    for (const [oid, o] of L.msgs) { if (oid > id && (!before || oid < before.id)) before = { id: oid, el: o.el }; }
    if (before) L.box.insertBefore(row, before.el); else L.box.append(row);
  }
  function separators(L) {
    L.box.querySelectorAll('.day').forEach((d) => d.remove());
    let last = '';
    for (const row of [...L.box.querySelectorAll('.msg:not(.thread-root)')]) {
      const day = dayOf(L.msgs.get(Number(row.dataset.id)).data.created_at);
      if (day !== last) { last = day; L.box.insertBefore(el('div', 'day', day), row); }
    }
  }
  // Adds, updates and removes messages in one list. Returns what happened, for the unread count and sounds.
  function applyTo(L, list, { fromPoll = true } = {}) {
    let added = false; let mentionedNew = false; let fromOthers = 0;
    const stick = L.pinned || nearBottom(L);
    for (const m of list) {
      const have = L.msgs.get(m.id);
      if (m.deleted) {
        if (have) { have.el.remove(); L.msgs.delete(m.id); }
        for (const o of L.msgs.values()) if (o.data.reply?.id === m.id) { o.data.reply.deleted = true; rebuild(o, L); }
        continue;
      }
      if (have) { have.data = m; rebuild(have, L); continue; }
      if (!L.isThread && fromPoll && hasMore && m.id < L.oldestId) continue; // an old message that changed (a reaction, say): not loaded here
      const row = build(m, L);
      L.msgs.set(m.id, { data: m, el: row });
      place(row, m.id, L);
      added = true;
      if (m.user_id !== ME) { fromOthers += 1; if (m.to_me) mentionedNew = true; }
    }
    if (list.length) separators(L);
    L.box.querySelector('.empty')?.remove();
    if (!L.msgs.size && !L.isThread) L.box.append(el('p', 'muted center empty', 'No messages yet. Say hi!'));
    L.oldestId = L.msgs.size ? Math.min(...L.msgs.keys()) : 0;
    if (!L.isThread) {
      L.box.querySelector('.older')?.remove();
      if (hasMore) {
        const b = el('button', 'btn small older', 'Load earlier messages'); b.type = 'button'; b.addEventListener('click', loadOlder);
        L.box.prepend(b);
      }
    }
    if (added) {
      const mineNew = list.some((m) => !m.deleted && m.user_id === ME && !fromPoll);
      if (stick || mineNew) toBottom(L); else if (fromOthers && L === main) { jump.hidden = false; jump.textContent = '↓ New messages'; }
      if (!L.isThread) { try { localStorage.setItem('chatSeen', String(Math.max(...L.msgs.keys(), 0))); } catch { /* ignore */ } }
      if (fromPoll && fromOthers && document.hidden) { unread += fromOthers; document.title = `(${unread}) ${baseTitle}`; }
      if (fromOthers && !document.hidden) { if (L.isThread) markThreadRead(thr.root); else markReadSoon(); }
    }
    return { added, mentionedNew };
  }

  // Everything that arrives goes to the main list, or to the open thread if it belongs there.
  function apply(list, opts = {}) {
    const top = list.filter((m) => !m.thread_root);
    const inThread = thr.root ? list.filter((m) => m.thread_root === thr.root) : [];
    const { mentionedNew } = applyTo(main, top, opts);
    if (readers.length) setTimeout(renderSeen, 0);
    if (mentionedNew && !document.hidden) markRead();
    if (thr.root) {
      for (const m of top) {
        if (m.id !== thr.root) continue;
        if (m.deleted) { closeThread(); alert('That thread was deleted.'); return; }
        thr.rootData = m;
        const n = build(m, thr, { asRoot: true }); n.classList.add('thread-root'); thr.rootEl.replaceWith(n); thr.rootEl = n;
      }
      if (inThread.length) applyTo(thr, inThread, opts);
      showThreadInfo();
    }
  }
  function showThreadInfo() {
    const n = thr.rootData?.thread?.n ?? thr.msgs.size;
    document.getElementById('thread-info').textContent = `${n} ${n === 1 ? 'reply' : 'replies'}`;
  }

  async function loadOlder() {
    if (!hasMore || !main.oldestId) return false;
    const before = box.scrollHeight - box.scrollTop;
    const r = await fetch(`/api/chat?before=${main.oldestId}`);
    if (!r.ok) return false;
    const data = await r.json();
    hasMore = data.hasMore;
    applyTo(main, data.messages, { fromPoll: false });
    box.scrollTop = box.scrollHeight - before; main.pinned = false;
    return data.messages.length > 0;
  }
  async function goTo(id, L = cur, maxPages = 6) {
    if (!L.isThread) for (let tries = 0; tries < maxPages && !L.msgs.has(id); tries++) { if (!(await loadOlder())) break; }
    const hit = L.msgs.get(id) || (L.isThread && id === L.root ? { el: L.rootEl } : null);
    if (!hit) return;
    hit.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    hit.el.classList.remove('flash'); void hit.el.offsetWidth; hit.el.classList.add('flash');
  }

  // ----- threads: replies kept together under one message -----
  async function openThread(rootId, { push = true, focus = 0 } = {}) {
    const r = await fetch(`/api/chat/thread/${rootId}`);
    if (!r.ok) { alert('That thread is gone.'); return; }
    const d = await r.json();
    thr.root = rootId; thr.rootData = d.root; thr.msgs.clear(); thr.box.replaceChildren(); thr.pinned = true;
    const rootRow = build(d.root, thr, { asRoot: true }); rootRow.classList.add('thread-root');
    thr.rootEl = rootRow; thr.box.append(rootRow);
    applyTo(thr, d.messages, { fromPoll: false });
    tpanel.hidden = false; root.classList.add('has-thread');
    if (narrow.matches) document.body.classList.add('thread-open');
    setCur(thr);
    closePops(); showThreadInfo();
    toBottom(thr);
    markThreadRead(rootId);
    if (push) history.pushState({ thread: rootId }, '', `/chat?thread=${rootId}`);
    if (focus) goTo(focus, thr); else input.focus();
  }
  function closeThread({ push = true } = {}) {
    if (!thr.root) return;
    thr.root = 0; thr.rootData = null; thr.rootEl = null; thr.msgs.clear(); thr.box.replaceChildren();
    tpanel.hidden = true; root.classList.remove('has-thread'); document.body.classList.remove('thread-open');
    setCur(main);
    closePops();
    if (push) history.pushState({}, '', '/chat');
    toBottom(main);
  }
  document.getElementById('thread-back').addEventListener('click', () => closeThread());
  document.getElementById('thread-close').addEventListener('click', () => closeThread());
  // One message box, used where you are writing: the main chat or the open thread (side by side on wide screens).
  function setCur(L) {
    if (cur !== L) stopReply();
    cur = L;
    (L === thr ? tpanel : mainSec).append(composer);
    input.placeholder = L === thr ? 'Reply in this thread… (@ to mention)' : PLACEHOLDER;
    writeMain.hidden = L === main || !thr.root;
    writeThread.hidden = L === thr || !thr.root;
    root.classList.toggle('writing-thread', L === thr);
  }
  writeMain.addEventListener('click', () => { setCur(main); input.focus(); });
  writeThread.addEventListener('click', () => { setCur(thr); input.focus(); });

  // ----- links to messages, and the phone menu -----
  function msgLink(m) { return `${location.origin}/chat?${m.thread_root ? `thread=${m.thread_root}&` : ''}m=${m.id}`; }
  async function copyText(text, what) {
    try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { prompt(`Copy this ${what.toLowerCase()}:`, text); }
  }
  function copyLink(m) { copyText(msgLink(m), 'Link'); }
  let toastEl = null; let toastTimer = 0;
  function toast(text) {
    if (!toastEl) { toastEl = el('div', 'chat-toast'); toastEl.setAttribute('role', 'status'); document.body.append(toastEl); }
    toastEl.textContent = text; toastEl.classList.add('on');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => toastEl.classList.remove('on'), 1800);
  }
  let sheet = null;
  function closeSheet() { if (sheet) { sheet.remove(); sheet = null; } }
  function openSheet(m, L, { asRoot = false } = {}) {
    closeSheet();
    if (m.deleted) return;
    sheet = el('div', 'msg-sheet');
    sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSheet(); });
    const card = el('div', 'sheet-card'); card.setAttribute('role', 'menu');
    const who = el('div', 'sheet-who muted small', `${m.user_id === ME ? 'You' : m.author}: ${(m.body || (m.voice != null ? '🎤 Voice message' : m.file ? '📎 Attachment' : m.gif_url ? 'GIF' : '')).slice(0, 80)}`);
    const reacts = el('div', 'sheet-reacts');
    for (const ch of ['👍', '❤️', '😂', '😮', '😢', '🙏']) {
      const b = el('button', '', ch); b.type = 'button'; b.setAttribute('aria-label', `React ${ch}`);
      b.addEventListener('click', () => { closeSheet(); react(m.id, ch); }); reacts.append(b);
    }
    const more = el('button', '', '➕'); more.type = 'button'; more.setAttribute('aria-label', 'More reactions');
    more.addEventListener('click', () => { closeSheet(); const target = (L.msgs.get(m.id)?.el || L.rootEl)?.querySelector('.bubble') || input; openEmoji(target, (ch) => react(m.id, ch), true); });
    reacts.append(more);
    card.append(who, reacts);
    const item = (label, fn, cls = '') => { const b = el('button', `sheet-item ${cls}`, label); b.type = 'button'; b.setAttribute('role', 'menuitem'); b.addEventListener('click', () => { closeSheet(); fn(); }); card.append(b); };
    item('↩  Reply', () => { if (L !== cur) setCur(L); startReply(m); });
    if (!asRoot && !m.thread_root && !L.isThread) item(m.thread?.n ? `🧵  Open the thread (${m.thread.n})` : '🧵  Reply in a thread', () => openThread(m.id));
    item('🔗  Copy link to this message', () => copyLink(m));
    if (m.body) item('📋  Copy text', () => copyText(m.body, 'Text'));
    if (m.user_id === ME || IS_ADMIN) item('🗑  Delete', () => del(m), 'danger');
    item('Cancel', () => {}, 'cancel');
    sheet.append(card);
    document.body.append(sheet);
    card.querySelector('button')?.focus({ preventScroll: true });
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && sheet) { e.stopPropagation(); closeSheet(); } }, true);
  window.addEventListener('popstate', () => {
    const t = Number(new URLSearchParams(location.search).get('thread') || 0);
    if (t && t !== thr.root) openThread(t, { push: false }); else if (!t && thr.root) closeThread({ push: false });
  });
  let threadReadAt = 0;
  function markThreadRead(id) {
    const t = Date.now(); if (t - threadReadAt < 1500) return; threadReadAt = t;
    fetch(`/api/chat/thread/${id}/read`, { method: 'POST', headers }).then(() => { rebuildRootChip(id); }).catch(() => {});
  }
  // The "N new" badge on the message above a thread goes away once you have read the thread.
  function rebuildRootChip(id) {
    const o = main.msgs.get(id);
    if (o?.data.thread?.unread) { o.data.thread.unread = 0; rebuild(o, main); }
  }

  // ----- seen by: each person's little picture sits under the last message they have read -----
  let readers = [];
  function renderSeen() {
    const ids = [...main.msgs.keys()].sort((a, b) => a - b);
    if (!ids.length) return;
    const at = new Map();
    for (const r of readers) {
      let target = 0;
      for (const id of ids) { if (id <= r.seen) target = id; else break; }
      if (!target) continue;
      at.set(target, [...(at.get(target) || []), r]);
    }
    main.box.querySelectorAll('.seen-row').forEach((x) => x.remove());
    for (const [id, list] of at) {
      const o = main.msgs.get(id); if (!o) continue;
      const rowEl = el('div', 'seen-row');
      rowEl.title = `Seen by ${list.map((r) => r.name).join(', ')}`;
      rowEl.setAttribute('aria-label', rowEl.title);
      for (const r of list.slice(0, 6)) {
        const s = el('span', 'seen-av');
        if (r.avatar) { const img = el('img'); img.src = r.avatar; img.alt = ''; s.append(img); } else { s.textContent = initials(r.name); s.style.background = `hsl(${hue(r.name)} 55% 40%)`; }
        rowEl.append(s);
      }
      if (list.length > 6) rowEl.append(el('span', 'seen-more', `+${list.length - 6}`));
      if (id === ids.at(-1) && o.data.user_id === ME) rowEl.append(el('span', 'seen-label', list.length === 1 ? `Seen by ${shortName(list[0].name)}` : `Seen by ${list.length}`));
      o.el.append(rowEl);
    }
  }

  // ----- talking to the server -----
  const headers = { 'Content-Type': 'application/json', 'X-CSRF': CSRF };
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const r = await fetch(`/api/chat?since=${rev}${document.hidden ? '' : '&f=1'}`, { cache: 'no-store' });
      if (r.status === 401) { location.href = '/login'; return; }
      if (!r.ok) return;
      const data = await r.json();
      const first = rev === 0;
      if (first) { hasMore = !!data.hasMore; box.textContent = ''; }
      apply(data.messages, { fromPoll: !first });
      if (first) { toBottom(main); await openFromAddress(); }
      rev = data.rev ?? rev;
      const others = (data.online || []).filter((n) => n !== ME_NAME);
      onlineEl.textContent = others.length ? `Here now: ${others.join(', ')}` : 'Nobody else is here';
      if (data.readers) { readers = data.readers; renderSeen(); }
      if (first && !document.hidden) markRead();
      if (data.more) { polling = false; poll(); return; }
    } catch { /* offline: try again next time */ } finally { polling = false; }
  }
  // Links from alerts look like /chat?m=123 (a message) or /chat?thread=12&m=130 (a message in a thread).
  async function openFromAddress() {
    const qs = new URLSearchParams(location.search);
    const t = Number(qs.get('thread') || 0); const m = Number(qs.get('m') || 0);
    if (t) await openThread(t, { push: false, focus: m });
    else if (m) goTo(m, main);
  }
  let readAt = 0;
  function markRead() {
    readAt = Date.now();
    fetch('/api/chat/read', { method: 'POST', headers }).then((r) => r.json()).then((j) => {
      const b = document.getElementById('mention-badge'); if (b) b.hidden = true;
      const bell = document.getElementById('bell-count'); if (bell && typeof j.unread === 'number') { bell.hidden = !j.unread; bell.textContent = j.unread > 9 ? '9+' : String(j.unread || ''); }
    }).catch(() => {});
  }
  function markReadSoon() { if (Date.now() - readAt > 5000) markRead(); }

  async function react(id, emoji) {
    const r = await fetch(`/api/chat/${id}/react`, { method: 'POST', headers, body: JSON.stringify({ emoji }) });
    if (r.ok) apply([(await r.json()).message], { fromPoll: false });
    else { const e = await r.json().catch(() => ({})); if (e.error) alert(e.error); }
  }
  async function del(m) {
    const root = !m.thread_root && m.thread?.n;
    if (!confirm(root ? 'Delete this message and the thread under it?' : m.user_id === ME ? 'Delete this message?' : `Delete this message from ${m.author}?`)) return;
    const r = await fetch(`/api/chat/${m.id}/delete`, { method: 'POST', headers });
    if (r.ok) {
      if (m.id === thr.root) { closeThread(); }
      apply([{ id: m.id, deleted: true, thread_root: m.thread_root || 0 }], { fromPoll: false });
      poll();
    }
  }

  function startReply(m) {
    replyTo = m;
    document.getElementById('reply-name').textContent = m.author;
    document.getElementById('reply-snip').textContent = m.body ? m.body.replace(/\s+/g, ' ').slice(0, 80) : m.poll ? m.poll.question : m.gif ? 'GIF' : m.file ? m.file.name : '';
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
    const threadRoot = cur === thr ? thr.root : 0;
    try {
      if (/:[a-z0-9_+-]{2,}:/i.test(text)) { try { await EmojiPicker.load(); text = EmojiPicker.replaceShortcodes(text); } catch { /* send as typed */ } }
      if (!gifUrl && !attach) { const g = giphyPageToMedia(text); if (g) { gifUrl = g; text = ''; } }
      let r;
      if (attach) {
        r = await new Promise((resolve) => {
          const fd = new FormData();
          fd.append('body', text); if (replyTo) fd.append('reply_to', String(replyTo.id)); if (threadRoot) fd.append('thread_root', String(threadRoot));
          fd.append('file', attach); // the file goes last
          const x = new XMLHttpRequest(); x.open('POST', '/api/chat/upload'); x.setRequestHeader('X-CSRF', CSRF);
          x.upload.onprogress = (e) => { if (e.lengthComputable) document.getElementById('attach-name').textContent = `Sending… ${Math.round((e.loaded / e.total) * 100)}%`; };
          x.onload = () => resolve({ ok: x.status < 400, status: x.status, text: x.responseText });
          x.onerror = () => resolve({ ok: false, status: 0, text: 'The upload failed. Check your connection.' });
          x.send(fd);
        });
      } else {
        const res = await fetch('/api/chat', { method: 'POST', headers, body: JSON.stringify({ body: text, gif_url: gifUrl || undefined, reply_to: replyTo?.id, thread_root: threadRoot || undefined }) });
        r = { ok: res.ok, status: res.status, text: await res.text() };
      }
      if (!r.ok) {
        let msg = r.text; try { msg = JSON.parse(r.text).error || msg; } catch { /* plain text */ }
        alert(msg && msg.length < 200 ? msg : 'Message not sent. Please try again.');
        return;
      }
      input.value = ''; input.style.height = ''; stopReply(); setAttach(null); closePops();
      apply([JSON.parse(r.text).message], { fromPoll: false });
      poll();
    } finally { sending = false; sendBtn.disabled = false; input.focus(); }
  }
  form.addEventListener('submit', (e) => { e.preventDefault(); send(); });

  // ----- voice messages: tap 🎤, talk, then Send (or Cancel) -----
  const recbar = document.getElementById('recbar');
  const recTime = document.getElementById('rec-time');
  let rec = null;
  const pickType = () => ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'].find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';
  async function startVoice() {
    if (rec) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { alert('This browser cannot record voice messages.'); return; }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); } catch { alert('The microphone is blocked. Allow it for this site in your browser settings, then try again.'); return; }
    const type = pickType();
    const mr = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 48000 } : undefined);
    const chunks = [];
    rec = { mr, stream, chunks, start: Date.now(), send: false, tick: null };
    mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    mr.onstop = async () => {
      const r = rec; rec = null;
      clearInterval(r.tick); r.stream.getTracks().forEach((t) => t.stop());
      recbar.hidden = true; form.hidden = false;
      if (!r.send || !chunks.length) return;
      const secs = (Date.now() - r.start) / 1000;
      if (secs < 0.8) return;
      const base = (mr.mimeType || type || 'audio/webm').split(';')[0];
      const ext = base.includes('mp4') ? 'm4a' : base.includes('ogg') ? 'ogg' : 'webm';
      const file = new File([new Blob(chunks, { type: base })], `voice-message-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${ext}`, { type: base });
      await sendVoice(file, secs);
    };
    mr.start(1000);
    recbar.hidden = false; form.hidden = true;
    rec.tick = setInterval(() => {
      const s = (Date.now() - rec.start) / 1000;
      recTime.textContent = fmtDur(s);
      if (s >= 300) { rec.send = true; rec.mr.stop(); }
    }, 250);
  }
  async function sendVoice(file, secs) {
    const threadRoot = cur === thr ? thr.root : 0;
    const fd = new FormData();
    fd.append('body', ''); fd.append('voice', '1'); fd.append('voice_secs', String(Math.round(secs * 10) / 10));
    if (replyTo) fd.append('reply_to', String(replyTo.id)); if (threadRoot) fd.append('thread_root', String(threadRoot));
    fd.append('file', file);
    const r = await fetch('/api/chat/upload', { method: 'POST', headers: { 'X-CSRF': CSRF }, body: fd });
    if (!r.ok) { alert((await r.text()).slice(0, 200) || 'The voice message did not send.'); return; }
    stopReply();
    apply([(await r.json()).message], { fromPoll: false });
    poll();
  }
  document.getElementById('btn-voice').addEventListener('click', startVoice);
  document.getElementById('rec-send').addEventListener('click', () => { if (rec) { rec.send = true; rec.mr.stop(); } });
  document.getElementById('rec-cancel').addEventListener('click', () => { if (rec) { rec.send = false; rec.mr.stop(); } });

  // ----- search -----
  const sPanel = document.getElementById('search-panel'); const sInput = document.getElementById('search-input'); const sResults = document.getElementById('search-results');
  const sBtn = document.getElementById('search-btn');
  const toggleSearch = (on) => { sPanel.hidden = !on; sBtn.setAttribute('aria-expanded', String(on)); if (on) sInput.focus(); };
  sBtn.addEventListener('click', () => toggleSearch(sPanel.hidden));
  document.getElementById('search-close').addEventListener('click', () => toggleSearch(false));
  let sLast = 0;
  async function runSearch(more = false) {
    const text = sInput.value.trim();
    if (text.length < 2) { sResults.textContent = 'Type at least 2 letters.'; return; }
    const r = await fetch(`/api/chat/search?q=${encodeURIComponent(text)}${more && sLast ? `&before=${sLast}` : ''}`);
    const data = await r.json();
    if (!more) sResults.textContent = '';
    if (!data.results.length && !more) { sResults.textContent = 'Nothing found.'; return; }
    const low = text.toLowerCase();
    for (const m of data.results) {
      const b = el('button', 'search-hit'); b.type = 'button';
      const head = el('div', 'sh-head'); head.append(el('b', '', m.author), el('span', 'muted small', `${new Date(m.created_at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}${m.thread_root ? ' · in a thread' : ''}`));
      const body = el('div', 'sh-body');
      const i = m.body.toLowerCase().indexOf(low);
      if (i >= 0) { body.append(m.body.slice(Math.max(0, i - 50), i)); body.append(el('mark', '', m.body.slice(i, i + text.length))); body.append(m.body.slice(i + text.length, i + text.length + 120)); } else body.textContent = m.body.slice(0, 160);
      b.append(head, body);
      b.addEventListener('click', async () => {
        toggleSearch(false);
        if (m.thread_root) await openThread(m.thread_root, { focus: m.id });
        else { if (cur === thr) closeThread(); await goTo(m.id, main, 60); }
      });
      sResults.append(b);
      sLast = m.id;
    }
    sResults.querySelector('.sh-more')?.remove();
    if (data.more) { const mb = el('button', 'btn small sh-more', 'Older results'); mb.type = 'button'; mb.addEventListener('click', () => runSearch(true)); sResults.append(mb); }
  }
  document.getElementById('search-form').addEventListener('submit', (e) => { e.preventDefault(); runSearch(false); });

  // ----- typing: @mentions and :emoji: suggestions -----
  let popItems = []; let popIndex = 0; let popKind = '';
  function closePops() {
    mentionPop.hidden = true; popItems = []; emojiPop.hidden = true; gifPop.hidden = true; pollPop.hidden = true; EmojiPicker.close();
    ['btn-emoji', 'btn-gif', 'btn-poll'].forEach((id) => document.getElementById(id).classList.remove('on'));
  }
  function showPop(kind, items) {
    popKind = kind; popItems = items; popIndex = 0;
    if (!items.length) { mentionPop.hidden = true; return; }
    mentionPop.replaceChildren();
    items.forEach((it, i) => {
      const b = el('button', `opt${i === 0 ? ' on' : ''}`); b.type = 'button'; b.setAttribute('role', 'option');
      if (kind === 'emoji') b.append(el('span', 'emo', it.ch), el('span', '', `:${it.code}:`));
      else if (it.special) b.append(el('span', 'emo', it.icon), el('span', '', `@${it.special}`), el('span', 'muted', it.note));
      else if (it.group) b.append(el('span', 'emo', '👥'), el('span', '', `@${it.group}`), el('span', 'muted', `${it.n} ${it.n === 1 ? 'person' : 'people'}`));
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
    const word = it.special || it.group || it.username;
    const ins = popKind === 'emoji' ? `${it.ch} ` : `@${word} `;
    const next = before.replace(re, ins);
    input.value = next + after; input.selectionStart = input.selectionEnd = next.length;
    mentionPop.hidden = true; popItems = []; input.focus();
  }
  const SPECIALS = [
    { special: 'everyone', icon: '📣', note: 'alert all members' },
    { special: 'here', icon: '🟢', note: 'whoever is online now' },
    { special: 'admins', icon: '🛡️', note: 'the admins' },
  ];
  async function suggestFor() {
    const before = input.value.slice(0, input.selectionStart);
    const at = /(?:^|[\s(])@([a-z0-9._-]*)$/i.exec(before);
    if (at) {
      const p = at[1].toLowerCase();
      const list = members.filter((u) => u.username.toLowerCase().startsWith(p) || u.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(p)) || u.name.toLowerCase().startsWith(p)).slice(0, 6);
      groups.filter((g) => g.slug.toLowerCase().startsWith(p)).slice(0, 3).forEach((g) => list.push({ group: g.slug, n: g.n }));
      SPECIALS.filter((s) => s.special.startsWith(p)).forEach((s) => list.push(s));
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
    if (e.key === 'Escape') { if (replyTo) stopReply(); else if (attach) setAttach(null); else if (thr.root) closeThread(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });

  // ----- emoji, GIF and poll panels -----
  function insertAtCaret(text) {
    const s = input.selectionStart ?? input.value.length; const e = input.selectionEnd ?? s;
    input.value = input.value.slice(0, s) + text + input.value.slice(e);
    input.selectionStart = input.selectionEnd = s + text.length; input.focus();
  }
  function openEmoji(anchor, onPick, floatingNearAnchor = false) {
    gifPop.hidden = true; mentionPop.hidden = true; pollPop.hidden = true;
    EmojiPicker.open(floatingNearAnchor ? { anchor, onPick } : { host: emojiPop, anchor, onPick });
  }
  document.getElementById('btn-emoji').addEventListener('click', (e) => openEmoji(e.currentTarget, (ch) => insertAtCaret(ch)));

  let gifTimer = 0;
  function openGif(anchor) {
    EmojiPicker.close(); mentionPop.hidden = true; pollPop.hidden = true;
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

  // A poll: question, 2 to 10 choices, and a few options
  function openPoll(anchor) {
    EmojiPicker.close(); mentionPop.hidden = true; gifPop.hidden = true;
    if (!pollPop.hidden) { pollPop.hidden = true; anchor.classList.remove('on'); return; }
    anchor.classList.add('on'); pollPop.hidden = false; pollPop.replaceChildren();
    const q = el('input'); q.maxLength = 200; q.placeholder = 'Ask a question…'; q.setAttribute('aria-label', 'Poll question');
    const opts = el('div', 'poll-form-opts');
    const addOpt = (val = '') => {
      if (opts.children.length >= 10) return;
      const i = el('input'); i.maxLength = 80; i.placeholder = `Choice ${opts.children.length + 1}`; i.value = val; i.setAttribute('aria-label', `Choice ${opts.children.length + 1}`); opts.append(i);
    };
    addOpt(); addOpt();
    const more = el('button', 'btn small', '+ Add a choice'); more.type = 'button'; more.addEventListener('click', () => { addOpt(); opts.lastChild.focus(); });
    const multi = el('input'); multi.type = 'checkbox'; const anon = el('input'); anon.type = 'checkbox';
    const l1 = el('label', 'check'); l1.append(multi, ' Allow more than one choice');
    const l2 = el('label', 'check'); l2.append(anon, ' Anonymous');
    const hours = el('select'); hours.setAttribute('aria-label', 'When the poll closes');
    [[0, 'Never closes (I will close it)'], [1, 'Closes in 1 hour'], [6, 'Closes in 6 hours'], [24, 'Closes in 1 day'], [72, 'Closes in 3 days'], [168, 'Closes in 1 week']].forEach(([v, t]) => { const o = el('option', '', t); o.value = String(v); hours.append(o); });
    const err = el('div', 'error small'); err.hidden = true;
    const go = el('button', 'btn primary', 'Send poll'); go.type = 'button';
    const cancel = el('button', 'btn', 'Cancel'); cancel.type = 'button'; cancel.addEventListener('click', closePops);
    go.addEventListener('click', async () => {
      go.disabled = true; err.hidden = true;
      try {
        const r = await fetch('/api/chat/poll', { method: 'POST', headers, body: JSON.stringify({ question: q.value, options: [...opts.children].map((i) => i.value), multiple: multi.checked, anonymous: anon.checked, hours: Number(hours.value), thread_root: cur === thr ? thr.root : undefined }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) { err.textContent = j.error || 'The poll was not sent.'; err.hidden = false; return; }
        closePops(); apply([j.message], { fromPoll: false }); poll();
      } finally { go.disabled = false; }
    });
    const row = el('div', 'row'); row.append(go, cancel);
    pollPop.append(el('b', '', '📊 New poll'), q, opts, more, l1, l2, hours, err, row);
    q.focus();
  }
  document.getElementById('btn-poll').addEventListener('click', (e) => openPoll(e.currentTarget));

  document.addEventListener('mousedown', (e) => {
    if (!gifPop.hidden && !gifPop.contains(e.target) && !e.target.closest('#btn-gif')) { gifPop.hidden = true; document.getElementById('btn-gif').classList.remove('on'); }
    if (!mentionPop.hidden && !mentionPop.contains(e.target) && e.target !== input) { mentionPop.hidden = true; popItems = []; }
  });

  // ----- scrolling, tab title, polling rhythm -----
  for (const L of [main, thr]) L.box.addEventListener('scroll', () => { L.pinned = nearBottom(L); if (L === main && L.pinned) jump.hidden = true; }, { passive: true });
  jump.addEventListener('click', () => toBottom(main));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { unread = 0; document.title = baseTitle; poll(); markRead(); if (thr.root) markThreadRead(thr.root); } });

  fetch('/api/members').then((r) => r.json()).then((d) => {
    members = d.members || []; groups = d.groups || [];
    myUser = (members.find((u) => u.id === ME)?.username || '').toLowerCase();
    if (rev) { for (const L of [main, thr]) for (const o of L.msgs.values()) rebuild(o, L); }
  }).catch(() => {});

  poll();
  const tick = () => { poll(); setTimeout(tick, document.hidden ? 15000 : 2000); };
  setTimeout(tick, 2000);
})();
