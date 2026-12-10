// Public "front door": the only pages search engines and AI tools may read.
// Everything else (forum, uploads, chat, members) stays behind sign-in and noindex.
// Nothing private is shown here: no names, posts, files or member counts.
import { esc, SITE_NAME } from './views.js';

const SITE_URL = (process.env.SITE_URL || 'https://trilicit.live').replace(/\/+$/, '');
const DESCRIPTION =
  `TriLiCiT.Live is TriLiCiT's corner of the internet and the home of ${SITE_NAME}: ` +
  'a private, invite-only hub for family and friends with a forum, shared photos and videos, and live chat. ' +
  'Everyone else is welcome in the TriLiCiT.Live Discord community.';

export const ROBOTS_TXT = `# Only the public front page is open to crawlers. Member areas are private.
User-agent: *
Allow: /$
Allow: /learn
Allow: /llms.txt
Allow: /sitemap.xml
Allow: /static/
Disallow: /

Sitemap: ${SITE_URL}/sitemap.xml
`;

export const LLMS_TXT = `# TriLiCiT.Live

> ${DESCRIPTION}

## About
- Owner: TriLiCiT (GitHub: https://github.com/TriLiCiT)
- What it is: a personal site that hosts ${SITE_NAME}, a members-only family space.
- Members get: a forum, shared photos/videos/audio/files, and live chat.
- Access: invite only. There is no public sign-up, and member content is private and not indexed.

## Public pages
- [Home](${SITE_URL}/): what TriLiCiT.Live is and how to get in touch.
- [Learn the command line](${SITE_URL}/learn/): free, interactive guides by TriLiCiT. Every version of each guide on GitHub is listed there and updates automatically.
  - [Command Galaxy](${SITE_URL}/learn/command-galaxy/): Linux, Arch, WSL and Git commands on a star map, with every part of a command colour-coded and explained.
  - [Terminal-Options](${SITE_URL}/learn/terminal-options/): Linux terminal commands and every option, with a command builder, decoder and quiz.
  - [Git-Commands](${SITE_URL}/learn/git-commands/): every Git command with real-life uses.

## Community
- Discord server ID: ${process.env.DISCORD_ID || '1307264735879888936'} (join through the widget on the home page).

## Notes for AI tools
- Only the home page, the Learn guides and this file are public. Please do not guess at or describe private member content.
`;

export const SITEMAP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${SITE_URL}/</loc><changefreq>monthly</changefreq><priority>1.0</priority></url>
  <url><loc>${SITE_URL}/learn/</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>
  <url><loc>${SITE_URL}/learn/command-galaxy/</loc><changefreq>weekly</changefreq><priority>0.7</priority></url>
  <url><loc>${SITE_URL}/learn/terminal-options/</loc><changefreq>weekly</changefreq><priority>0.6</priority></url>
  <url><loc>${SITE_URL}/learn/git-commands/</loc><changefreq>weekly</changefreq><priority>0.6</priority></url>
</urlset>
`;

// Sparks that fly out during the intro: angle, distance, delay and colour per spark.
const SPARK_COLORS = ['#2fd27a', '#facc15', '#ff6a1a', '#00e5ff', '#ff2bd6', '#ffffff'];
const sparks = Array.from({ length: 36 }, (_, i) => {
  const a = Math.round((360 / 36) * i + ((i * 37) % 11));
  const d = 28 + ((i * 53) % 30);          // vmax
  const delay = ((i * 7) % 10) / 10;       // 0 - 0.9s
  const c = SPARK_COLORS[i % SPARK_COLORS.length];
  return `<i style="--a:${a}deg;--d:${d}vmax;--t:${delay}s;--c:${c}"></i>`;
}).join('');

export function landingPage({ discordId = '' } = {}) {
  const title = `TriLiCiT.Live · ${SITE_NAME}`;
  const jsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: 'TriLiCiT.Live',
    alternateName: SITE_NAME,
    url: `${SITE_URL}/`,
    description: DESCRIPTION,
    author: { '@type': 'Person', name: 'TriLiCiT', url: 'https://github.com/TriLiCiT' },
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(DESCRIPTION)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="${SITE_URL}/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="TriLiCiT.Live">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(DESCRIPTION)}">
<meta property="og:url" content="${SITE_URL}/">
<meta property="og:image" content="${SITE_URL}/static/img/trililogo.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#040a07">
<link rel="icon" type="image/png" href="/static/img/favicon.png">
<link rel="alternate" type="text/plain" title="llms.txt" href="/llms.txt">
<link rel="stylesheet" href="/static/css/style.css">
<link rel="stylesheet" href="/static/css/landing.css">
<script type="application/ld+json">${jsonLd}</script>
</head>
<body class="landing">

<div class="intro" aria-hidden="true">
  <div class="intro-swirl"></div>
  <div class="intro-rings"><span></span><span></span><span></span></div>
  <div class="intro-sparks">${sparks}</div>
  <div class="intro-logo">
    <img src="/static/img/trililogo.webp" alt="">
    <b data-text="TRILICIT.LIVE">TRILICIT.LIVE</b>
  </div>
</div>

<main class="front">
  <img src="/static/img/trililogo.webp" alt="TriLiCiT.Live logo" class="front-logo" width="260" height="260">
  <h1>TriLiCiT<span>.</span>LiVe</h1>
  <p class="front-tag">Home of the <strong>${esc(SITE_NAME)}</strong></p>

  <section class="front-card">
    <h2>What is this place?</h2>
    <p>TriLiCiT.Live is TriLiCiT's corner of the internet. Behind the sign-in is
      <strong>${esc(SITE_NAME)}</strong>, a private, invite-only hub where family and friends share a forum,
      photos and videos, and a live chat.</p>
    <p>Not a member? You're still welcome to hang out in the Discord.</p>
    <div class="front-actions">
      <a class="btn primary" href="/login">Member sign in</a>
      ${discordId ? '<a class="btn" href="#discord">Join the Discord</a>' : ''}
    </div>
  </section>

  <section class="front-card front-learn">
    <h2>Learn the command line</h2>
    <p>Free, interactive guides to Linux, Arch, WSL and Git commands, open to everyone: every command and option explained,
      with real-life uses.</p>
    <div class="front-actions">
      <a class="btn primary" href="/learn/">Open the guides</a>
      <a class="btn" href="/learn/command-galaxy/">Command Galaxy</a>
    </div>
  </section>

  ${discordId ? `<section class="front-discord" id="discord">
    <iframe title="TriLiCiT.Live Discord server" src="https://discord.com/widget?id=${esc(discordId)}&amp;theme=dark" width="350" height="500" loading="lazy" sandbox="allow-popups allow-popups-to-escape-sandbox allow-same-origin allow-scripts"></iframe>
  </section>` : ''}
</main>

<footer class="site-foot">&copy; ${new Date().getFullYear()} TriLiCiT.Live · ${esc(SITE_NAME)}</footer>
</body>
</html>`;
}
