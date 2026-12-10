// Emoji picker shared by chat, reactions and profile status. The emoji list (emoji-data.js, about 110 KB)
// is only downloaded the first time someone opens the picker or types ":smi".
(() => {
  const RECENT_KEY = 'emojiRecent';
  let data = null; let loading = null; let index = null; let codes = null;
  let current = null; // the panel that is open right now

  function load() {
    if (data) return Promise.resolve(data);
    loading ||= new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/static/js/emoji-data.js';
      s.onload = () => { data = window.EMOJI_DATA || []; build(); resolve(data); };
      s.onerror = () => { loading = null; reject(new Error('emoji list did not load')); };
      document.head.append(s);
    });
    return loading;
  }
  function build() {
    index = []; codes = new Map();
    for (const g of data) {
      for (const [ch, label, tags, sc] of g.e) {
        index.push({ ch, label, hay: `${label} ${tags} ${sc.replaceAll('_', ' ')}`.toLowerCase() });
        for (const c of sc.split(' ').filter(Boolean)) if (!codes.has(c)) codes.set(c, ch);
      }
    }
  }
  const recent = () => { try { const r = JSON.parse(localStorage.getItem(RECENT_KEY)); return Array.isArray(r) ? r.filter((x) => typeof x === 'string').slice(0, 24) : []; } catch { return []; } };
  function remember(ch) {
    try { localStorage.setItem(RECENT_KEY, JSON.stringify([ch, ...recent().filter((x) => x !== ch)].slice(0, 24))); } catch {}
  }
  function search(text, limit = 120) {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length || !index) return [];
    return index.filter((e) => words.every((w) => e.hay.includes(w))).slice(0, limit);
  }

  // :shortcode suggestions while typing, and :shortcode: -> emoji when a message is sent
  function suggest(prefix, limit = 8) {
    if (!codes) return [];
    const p = prefix.toLowerCase(); const starts = []; const has = [];
    for (const [c, ch] of codes) { if (c.startsWith(p)) starts.push({ code: c, ch }); else if (c.includes(p)) has.push({ code: c, ch }); }
    starts.sort((a, b) => a.code.length - b.code.length);
    return [...starts, ...has].slice(0, limit);
  }
  function replaceShortcodes(text) {
    if (!codes) return text;
    return text.replace(/(^|[^\w:]):([a-z0-9_+-]{2,}):(?!\w)/gi, (m, pre, c) => (codes.has(c.toLowerCase()) ? pre + codes.get(c.toLowerCase()) : m));
  }

  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }
  function button(ch, label, pick) {
    const b = el('button', 'ep-btn', ch); b.type = 'button'; b.title = label; b.setAttribute('aria-label', label);
    b.addEventListener('click', () => pick(ch));
    return b;
  }

  function close() {
    if (!current) return;
    current.panel.hidden = true;
    if (current.floating) current.panel.remove();
    document.removeEventListener('mousedown', current.outside, true);
    document.removeEventListener('keydown', current.keys, true);
    current.anchor?.classList.remove('on');
    current = null;
  }

  // host: an existing hidden .pop element to fill, or omit it for a floating panel next to anchor.
  async function open({ host = null, anchor = null, onPick, keepOpen = false }) {
    if (current && current.anchor === anchor && anchor) { close(); return; } // second click on the button closes it
    close();
    const floating = !host;
    const panel = host || el('div', 'pop float');
    panel.replaceChildren();
    panel.hidden = false;
    if (floating) document.body.append(panel);
    anchor?.classList.add('on');
    const wrap = el('div', 'ep');
    const searchBox = el('input', 'ep-search'); searchBox.type = 'search'; searchBox.placeholder = 'Search emoji'; searchBox.setAttribute('aria-label', 'Search emoji');
    const tabs = el('div', 'ep-tabs'); const body = el('div', 'ep-body');
    wrap.append(searchBox, tabs, body); panel.append(wrap);
    body.append(el('div', 'ep-empty', 'Loading…'));
    const outside = (e) => { if (!panel.contains(e.target) && !(anchor && anchor.contains(e.target))) close(); };
    const keys = (e) => { if (e.key === 'Escape') { close(); anchor?.focus(); } };
    current = { panel, anchor, floating, outside, keys };
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('keydown', keys, true);

    try { await load(); } catch { body.replaceChildren(el('div', 'ep-empty', 'The emoji list could not load. Try again.')); return; }
    if (!current || current.panel !== panel) return;
    const pick = (ch) => { remember(ch); onPick(ch); if (!keepOpen) close(); else renderAll(); };
    const sections = [];
    function renderAll() {
      tabs.replaceChildren(); body.replaceChildren(); sections.length = 0;
      const rec = recent();
      const addSection = (name, icon, list) => {
        const label = el('div', 'ep-label', name); const grid = el('div', 'ep-grid');
        list.forEach(([ch, l]) => grid.append(button(ch, l, pick)));
        body.append(label, grid);
        const t = el('button', '', icon); t.type = 'button'; t.title = name; t.setAttribute('aria-label', name);
        t.addEventListener('click', () => { body.scrollTop = label.offsetTop - body.offsetTop - 4; });
        tabs.append(t); sections.push({ label, t });
      };
      if (rec.length) addSection('Recent', '🕘', rec.map((ch) => [ch, 'recent emoji']));
      for (const g of data) addSection(g.n, g.i, g.e);
    }
    renderAll();
    searchBox.addEventListener('input', () => {
      const text = searchBox.value.trim();
      if (!text) { renderAll(); return; }
      const hits = search(text);
      tabs.replaceChildren(); body.replaceChildren();
      if (!hits.length) { body.append(el('div', 'ep-empty', 'No emoji match that.')); return; }
      const grid = el('div', 'ep-grid'); hits.forEach((h) => grid.append(button(h.ch, h.label, pick))); body.append(grid);
    });
    searchBox.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); body.querySelector('.ep-btn')?.click(); } });

    if (floating && anchor) {
      const r = anchor.getBoundingClientRect(); const w = Math.min(400, window.innerWidth - 16);
      panel.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
      const below = window.innerHeight - r.bottom; const h = Math.min(380, window.innerHeight * 0.7);
      panel.style.top = `${below > h + 12 || below > r.top ? r.bottom + 6 : Math.max(8, r.top - h - 6)}px`;
    }
    searchBox.focus({ preventScroll: true });
  }

  window.EmojiPicker = { load, open, close, suggest, replaceShortcodes, search, remember, ready: () => !!codes };
})();
