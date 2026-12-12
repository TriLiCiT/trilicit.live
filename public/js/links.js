// Links in chat and watch-party messages (the same rules as links.js on the server):
//  - web links with or without http(s):// open in a new tab;
//  - links to this site (https://trilicit.live/forum/12, or /forum/12) become a chip with the real name of the
//    thread, photo, person, album, event or recipe, and open in the same tab.
// Everything is built with DOM calls and textContent, never innerHTML.
(() => {
  const TLDS = 'com|net|org|edu|gov|io|co|us|uk|ca|au|de|fr|tv|me|app|dev|live|ly|gg|info|biz|shop|store|news|blog|xyz|ai|fm|to|be|it|nl|es|mx|jp';
  const END = "[^\\s<>\"'`]*[^\\s<>\"'`.,;:!?)\\]]";
  const PATHS = 'forum|media|family|albums|calendar|recipes|watch|chat|notifications|members';
  // No lookbehind here (older iPhones can't run it); what may come before a link is checked in find().
  const SOURCE = [
    `(https?:\\/\\/${END})`,
    `(www\\.[a-z0-9-]+(?:\\.[a-z0-9-]+)+(?:\\/${END})?)`,
    `([a-z0-9][a-z0-9-]*(?:\\.[a-z0-9-]+)*\\.(?:${TLDS})(?![\\w-])(?:\\/${END})?)`,
    `(\\/(?:${PATHS})(?:[/?#]${END})?(?![\\w]))`,
  ].join('|');
  const BAD_BEFORE = { 2: /[\w@./-]/, 3: /[\w@./:-]/, 4: /[\w/.:]/ };
  const HOSTS = new Set([location.hostname.toLowerCase(), 'trilicit.live', 'www.trilicit.live']);

  const cache = new Map(); // path -> { icon, label } | null
  const waiting = new Map(); // path -> [callbacks]
  let timer = 0;
  function lookup(path, cb) {
    if (cache.has(path)) { cb(cache.get(path)); return; }
    if (!waiting.has(path)) waiting.set(path, []);
    waiting.get(path).push(cb);
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const paths = [...waiting.keys()].slice(0, 25);
      const cbs = paths.map((p) => [p, waiting.get(p)]);
      paths.forEach((p) => waiting.delete(p));
      let data = {};
      try {
        const r = await fetch(`/api/link-info?${paths.map((p) => `p=${encodeURIComponent(p)}`).join('&')}`, { headers: { accept: 'application/json' } });
        if (r.ok) data = (await r.json()).links || {};
      } catch { /* show the plain path */ }
      for (const [p, list] of cbs) { cache.set(p, data[p] || null); list.forEach((f) => f(data[p] || null)); }
      if (waiting.size) lookup([...waiting.keys()][0], () => {});
    }, 60);
  }

  function classify(raw, kind) {
    if (kind === 4) return { href: raw, internal: true };
    let u;
    try { u = new URL(kind === 1 ? raw : `https://${raw}`); } catch { return null; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (HOSTS.has(u.hostname.toLowerCase())) return { href: `${u.pathname}${u.search}${u.hash}` || '/', internal: true };
    return { href: u.href, internal: false };
  }
  const shortUrl = (t) => { const s = String(t).replace(/^https?:\/\//i, '').replace(/^www\./i, ''); return s.length > 48 ? `${s.slice(0, 45)}…` : s; };

  function make(raw, kind) {
    const c = classify(raw, kind);
    if (!c) return document.createTextNode(raw);
    const a = document.createElement('a');
    a.href = c.href;
    if (!c.internal) {
      a.className = 'ext-link'; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow'; a.title = c.href;
      a.textContent = shortUrl(raw);
      return a;
    }
    a.className = 'in-link';
    const ic = document.createElement('span'); ic.className = 'il-ic'; ic.setAttribute('aria-hidden', 'true'); ic.textContent = '🔗';
    const label = document.createElement('span'); label.textContent = c.href;
    a.append(ic, label);
    lookup(c.href, (info) => { if (info) { ic.textContent = info.icon || '🔗'; label.textContent = info.label || c.href; } });
    return a;
  }

  // Every link in text: [{ index, length, raw, kind }], skipping matches glued to a word or an email address.
  function find(text) {
    const re = new RegExp(SOURCE, 'gi');
    const out = []; let m;
    while ((m = re.exec(text))) {
      const kind = m[1] ? 1 : m[2] ? 2 : m[3] ? 3 : 4;
      const before = m.index ? text[m.index - 1] : '';
      if (before && BAD_BEFORE[kind] && BAD_BEFORE[kind].test(before)) continue;
      out.push({ index: m.index, length: m[0].length, raw: m[0], kind });
    }
    return out;
  }
  // Plain text into target, with links.
  function append(target, text) {
    const s = String(text ?? ''); let i = 0;
    for (const l of find(s)) { target.append(s.slice(i, l.index), make(l.raw, l.kind)); i = l.index + l.length; }
    target.append(s.slice(i));
  }
  window.SiteLinks = { find, make, append };
})();
