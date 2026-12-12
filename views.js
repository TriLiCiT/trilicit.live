// Small HTML helpers. Every value from users goes through esc() before it reaches a page.
import { lookOf } from './looks.js';

export const SITE_NAME = process.env.SITE_NAME || 'Smackdown Smiths';
// Used where a full address is needed (links in the Discord feed).
export const SITE_URL = String(process.env.SITE_URL || 'https://trilicit.live').replace(/\/+$/, '');

export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Escape, then turn links into <a> and line breaks into <br>.
export function richText(s) {
  return esc(s)
    .replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, (url) =>
      `<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${url}</a>`)
    .replace(/\r?\n/g, '<br>');
}

export function when(ms) {
  const diff = Date.now() - ms;
  const min = Math.round(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} hr ago`;
  const day = Math.round(hr / 24);
  if (day < 7) return `${day} day${day === 1 ? '' : 's'} ago`;
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function initials(name) {
  return esc(String(name).trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase());
}

// A stable color per name, so each family member gets their own avatar color.
export function hue(name) {
  let h = 0;
  for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

// Profile photos and name colors live in the database. views.js only needs a way to look a member up by
// display name, so server.js hands it one (see setDirectory). Until then everyone gets initials.
let directory = () => null;
export function setDirectory(fn) { directory = fn; }
const lookup = (name) => directory()?.get(String(name).toLowerCase()) || null;

// size: '', 'sm', 'lg' or 'xl'
export function avatar(name, size = '') {
  const u = lookup(name);
  if (u && u.avatar_file) {
    // An animated picture also has a still copy; "pause animated pictures" swaps it in (see public/js/prefs.js).
    const still = u.avatar_anim && u.avatar_still ? ` data-still="/avatar/${u.id}?v=${u.avatar_ver}&amp;still=1"` : '';
    return `<span class="avatar has-img ${size}" title="${esc(name)}"><img src="/avatar/${u.id}?v=${u.avatar_ver}" alt="" loading="lazy"${still}></span>`;
  }
  return `<span class="avatar ${size}" style="--h:${hue(name)}" title="${esc(name)}">${initials(name)}</span>`;
}

// A member's name in the color, font and effect they picked.
// label: what to show (e.g. the short name); the look is found by the full name.
export function nameTag(name, label) {
  // Also used as names.map(nameTag), which passes the list position second: only a string counts as a label.
  if (typeof label !== 'string') label = name;
  const u = lookup(name);
  if (!u) return esc(label);
  const l = lookOf(u);
  return l.plain ? esc(label) : `<span class="${l.cls}"${l.style ? ` style="${l.style}"` : ''}>${esc(label)}</span>`;
}

// The short, friendly form of a name: the first word, but "Aunt May" stays "Aunt May" and "Big Mike" stays "Big Mike".
const TITLES = /^(aunt|auntie|aunty|tia|tía|uncle|unc|tio|tío|grandma|grandpa|granny|grammy|gramma|grampa|gran|nana|nanna|papa|pop|pops|poppy|mama|momma|mom|mommy|dad|daddy|abuela|abuelo|cousin|cuz|big|lil|little|sister|sis|brother|bro|mr|mrs|ms|miss|dr|baby|uncle's|auntie's)\.?$/i;
export function shortName(name) {
  const w = String(name || '').trim().split(/\s+/);
  return w.length > 1 && TITLES.test(w[0]) ? `${w[0]} ${w[1]}` : w[0] || '';
}

// An exact date and time. The server only knows UTC, so the page script (app.js) swaps in the viewer's
// own time zone. fmt: 'full' (Wed, Dec 9, 2026, 10:15 PM) or 'short' (Dec 9, 10:15 PM).
export function fullTime(ms, fmt = 'full') {
  const d = new Date(Number(ms));
  const fallback = `${d.toISOString().replace('T', ' ').slice(0, 16)} UTC`;
  return `<time class="ts" data-ts="${Number(ms)}" data-fmt="${fmt}" datetime="${d.toISOString()}">${fallback}</time>`;
}

export function brand() {
  const words = SITE_NAME.split(' ');
  const last = words.pop();
  return `<span class="brand-a">${esc(words.join(' '))}</span>${words.length ? '<span class="brand-sep">//</span>' : ''}<span class="brand-b">${esc(last)}</span>`;
}

export function layout({ title, user, active = '', body, csrf = '' }) {
  const nav = user ? `
    <nav class="nav">
      <a href="/" class="${active === 'home' ? 'on' : ''}">Home</a>
      <a href="/forum" class="${active === 'forum' ? 'on' : ''}">Forum</a>
      <a href="/media" class="${active === 'media' ? 'on' : ''}">Photo/Vid &amp; Files</a>
      <a href="/chat" class="${active === 'chat' ? 'on' : ''}">Chat <span id="chat-dot" class="dot" hidden></span><span id="mention-badge" class="count-badge" title="Messages that mention you" hidden></span></a>
      <a href="/texts" class="${active === 'texts' ? 'on' : ''}">Texts</a>
      <a href="/calendar" class="${active === 'calendar' ? 'on' : ''}">Calendar</a>
      <a href="/recipes" class="${active === 'recipes' ? 'on' : ''}">Recipes</a>
      <a href="/family" class="${active === 'family' ? 'on' : ''}">Family</a>
      ${user.is_admin ? `<a href="/admin" class="${active === 'admin' ? 'on' : ''}">Members</a>` : ''}
    </nav>
    <div class="me">
      <a href="/notifications" class="bell${active === 'notifications' ? ' on' : ''}" id="bell" title="Notifications" aria-label="Notifications"><span aria-hidden="true">🔔</span><span id="bell-count" class="count-badge" ${user.unread ? '' : 'hidden'}>${user.unread > 9 ? '9+' : user.unread || ''}</span></a>
      <a href="/account" class="me-link" title="Your account">${avatar(user.display_name, 'sm')}<span class="me-name">${esc(user.display_name)}</span></a>
      <form method="post" action="/logout"><input type="hidden" name="_csrf" value="${esc(csrf)}"><button class="link">Sign out</button></form>
    </div>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#040a07">
<title>${esc(title)} · ${esc(SITE_NAME)}</title>
<link rel="stylesheet" href="/static/css/style.css">
<link rel="stylesheet" href="/static/css/fonts.css">
${user ? `<meta name="csrf" content="${esc(csrf)}"><meta name="me" content="${esc(user.id)}">${user.is_admin ? '<meta name="admin" content="1">' : ''}` : ''}
<link rel="icon" type="image/png" href="/static/img/favicon.png">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/static/img/apple-touch-icon.png">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Smiths">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<script src="/static/js/prefs.js"></script>
${user ? '<script src="/static/js/notify.js" defer></script>' : ''}
</head>
<body>
<header class="top">
  <a href="/" class="brand"><img src="/static/img/trililogo.webp" alt="TriLiCiT.Live" class="brand-logo"><span>${brand()}</span></a>
  ${nav}
</header>
<main class="wrap">
${body}
</main>
<footer class="site-foot">&copy; ${new Date().getFullYear()} TriLiCiT.Live · ${esc(SITE_NAME)}</footer>
${user ? '<script src="/static/js/app.js" defer></script><script src="/static/js/lightbox.js" defer></script>' : ''}
</body>
</html>`;
}
