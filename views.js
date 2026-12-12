// Small HTML helpers. Every value from users goes through esc() before it reaches a page.
import { linkify } from './links.js';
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

// Escape, then turn links into <a> (see links.js) and line breaks into <br>.
export function richText(s) {
  return linkify(s).replace(/\r?\n/g, '<br>');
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

// Each start of the server (every deploy) gets a new version on the site's own CSS and JS links, so browsers fetch
// the new files at once instead of mixing new pages with yesterday's cached scripts.
const ASSET_V = Date.now().toString(36);
const versioned = (html) => html.replace(/((?:src|href)="\/static\/(?:js|css)\/[^"?#]+\.(?:js|css))"/g, `$1?v=${ASSET_V}"`);

export function layout({ title, user, active = '', body, csrf = '' }) {
  // The bar keeps the everyday places; the rest sit under "More". Your picture opens your own menu.
  const MAIN = [['home', '/', 'Home'], ['forum', '/forum', 'Forum'], ['media', '/media', '<span class="lbl-long">Photo/Vid &amp; Files</span><span class="lbl-short">Photos</span>'], ['chat', '/chat', 'Chat'], ['calendar', '/calendar', 'Calendar'], ['family', '/family', 'Family']];
  const MORE = [['recipes', '/recipes', '🍳 Recipes'], ['watch', '/watch', '🍿 Watch party'], ['tree', '/family/tree', '🌳 Family tree'], ['texts', '/texts', '📱 Texts'],
    ...(user?.is_admin ? [['admin', '/admin', '👥 Members']] : [])];
  const inMore = MORE.some(([k]) => k === active);
  const nav = user ? `
    <nav class="nav" aria-label="Main">
      ${MAIN.map(([k, href, label]) => `<a href="${href}" class="${active === k ? 'on' : ''}">${label}${k === 'chat' ? ' <span id="chat-dot" class="dot" hidden></span><span id="mention-badge" class="count-badge" title="Messages that mention you" hidden></span>' : ''}</a>`).join('')}
    </nav>
    <details class="nav-more">
        <summary class="${inMore ? 'on' : ''}" aria-label="More places">More <span class="caret" aria-hidden="true">▾</span></summary>
        <div class="menu">${MORE.map(([k, href, label]) => `<a href="${href}" class="${active === k ? 'on' : ''}">${label}</a>`).join('')}</div>
    </details>
    <div class="me">
      <a href="/notifications" class="bell${active === 'notifications' ? ' on' : ''}" id="bell" title="Notifications" aria-label="Notifications"><span aria-hidden="true">🔔</span><span id="bell-count" class="count-badge" ${user.unread ? '' : 'hidden'}>${user.unread > 9 ? '9+' : user.unread || ''}</span></a>
      <details class="me-menu">
        <summary class="me-link" title="Your menu" aria-label="Your menu">${avatar(user.display_name, 'sm')}<span class="me-name">${esc(user.display_name)}</span><span class="caret" aria-hidden="true">▾</span></summary>
        <div class="menu">
          <a href="/family/${user.id}">🧑 My page</a>
          <a href="/account">⚙️ Account &amp; profile</a>
          <a href="/notifications/settings">🔔 Alert settings</a>
          <form method="post" action="/logout"><input type="hidden" name="_csrf" value="${esc(csrf)}"><button class="menu-btn">🚪 Sign out</button></form>
        </div>
      </details>
    </div>` : '';
  return versioned(`<!doctype html>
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
<script src="/static/js/fx.js" defer></script>
<script src="/static/js/starfield.js" defer></script>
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
</html>`);
}
