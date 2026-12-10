// Small HTML helpers. Every value from users goes through esc() before it reaches a page.
export const SITE_NAME = process.env.SITE_NAME || 'Smackdown Smiths';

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
      `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)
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

export function avatar(name, size = '') {
  return `<span class="avatar ${size}" style="--h:${hue(name)}" title="${esc(name)}">${initials(name)}</span>`;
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
      <a href="/media" class="${active === 'media' ? 'on' : ''}">Photos &amp; files</a>
      <a href="/chat" class="${active === 'chat' ? 'on' : ''}">Chat <span id="chat-dot" class="dot" hidden></span></a>
      ${user.is_admin ? `<a href="/admin" class="${active === 'admin' ? 'on' : ''}">Members</a>` : ''}
    </nav>
    <div class="me">
      <a href="/account" class="me-link" title="Your account">${avatar(user.display_name, 'sm')}<span class="me-name">${esc(user.display_name)}</span></a>
      <form method="post" action="/logout"><input type="hidden" name="_csrf" value="${esc(csrf)}"><button class="link">Sign out</button></form>
    </div>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)} · ${esc(SITE_NAME)}</title>
<link rel="stylesheet" href="/static/css/style.css">
${user ? `<meta name="csrf" content="${esc(csrf)}"><meta name="me" content="${esc(user.id)}">` : ''}
<link rel="icon" type="image/png" href="/static/img/favicon.png">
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
${user ? '<script src="/static/js/app.js" defer></script>' : ''}
</body>
</html>`;
}
