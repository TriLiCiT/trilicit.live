// The full-screen viewer. Tap a photo or video tile ([data-lb]) and it fills the screen: swipe or use the arrow keys
// for the next one, pinch or double-tap (double-click, mouse wheel) to zoom, drag to look around, swipe down or press
// Esc to close. Live Photos play while you press LIVE. Trimmed videos only play the chosen part.
(() => {
  const member = !!document.querySelector('meta[name=me]');
  const canDownload = member || !!document.querySelector('meta[name=lb-download]');
  const list = () => [...document.querySelectorAll('[data-lb]')].filter((a) => a.offsetParent !== null || a.closest('.potw-hero'));

  let box = null; let items = []; let i = 0; let pushed = false;
  let z = { s: 1, x: 0, y: 0 };
  const pointers = new Map();
  let gesture = null; let lastTap = 0; let lastTapXY = [0, 0];

  function build() {
    box = document.createElement('div');
    box.className = 'lb'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', 'Photo viewer'); box.tabIndex = -1;
    box.innerHTML = `<div class="lb-top"><span class="lb-count"></span><span class="lb-tools">
        <button type="button" class="lb-zoom" data-a="zoom" aria-label="Zoom">🔍</button>
        ${canDownload ? '<a class="lb-dl" aria-label="Download" title="Download">⬇</a>' : ''}
        ${member ? '<a class="lb-details" title="Comments, reactions and more">Details</a>' : ''}
        <button type="button" data-a="close" aria-label="Close">✕</button></span></div>
      <div class="lb-stage"></div>
      <button type="button" class="lb-nav lb-prev" data-a="prev" aria-label="Previous">‹</button>
      <button type="button" class="lb-nav lb-next" data-a="next" aria-label="Next">›</button>
      <div class="lb-bottom"><div class="lb-cap"></div><button type="button" class="lb-live" hidden>◉ LIVE</button></div>`;
    document.body.appendChild(box);
    box.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'close') close();
      else if (a === 'prev') go(-1);
      else if (a === 'next') go(1);
      else if (a === 'zoom') zoomTo(z.s > 1 ? 1 : 2.5, 0, 0);
    });
    const stage = box.querySelector('.lb-stage');
    stage.addEventListener('pointerdown', down);
    stage.addEventListener('pointermove', move);
    stage.addEventListener('pointerup', up);
    stage.addEventListener('pointercancel', up);
    stage.addEventListener('wheel', (e) => {
      if (!media() || media().tagName !== 'IMG') return;
      e.preventDefault();
      const [cx, cy] = rel(e);
      zoomTo(z.s * (e.deltaY < 0 ? 1.2 : 1 / 1.2), cx, cy);
    }, { passive: false });
    const live = box.querySelector('.lb-live');
    const play = (on) => {
      const clip = box.querySelector('.lb-clip'); if (!clip) return;
      clip.hidden = !on;
      if (on) { clip.currentTime = 0; clip.play().catch(() => {}); } else clip.pause();
    };
    live.addEventListener('pointerdown', (e) => { e.preventDefault(); play(true); });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => live.addEventListener(ev, () => play(false)));
  }

  const media = () => box?.querySelector('.lb-stage .lb-media');
  const rel = (e) => { const r = box.querySelector('.lb-stage').getBoundingClientRect(); return [e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2]; };
  function apply(animate = false) {
    const m = media(); if (!m) return;
    // Keep the picture from sliding off the screen.
    const w = m.offsetWidth; const h = m.offsetHeight;
    const mx = Math.max(0, (w * z.s - w) / 2); const my = Math.max(0, (h * z.s - h) / 2);
    z.x = Math.max(-mx, Math.min(mx, z.x)); z.y = Math.max(-my, Math.min(my, z.y));
    m.style.transition = animate ? 'transform .2s ease' : 'none';
    m.style.transform = `translate(${z.x}px, ${z.y}px) scale(${z.s})`;
    box.classList.toggle('zoomed', z.s > 1.01);
  }
  function zoomTo(s, cx, cy) {
    s = Math.max(1, Math.min(6, s));
    z.x = cx - (cx - z.x) * (s / z.s); z.y = cy - (cy - z.y) * (s / z.s); z.s = s;
    if (s === 1) { z.x = 0; z.y = 0; }
    apply(true);
  }

  // ---------- touch and mouse ----------
  function down(e) {
    if (!media() || e.target.closest('video[controls]') && e.pointerType === 'mouse') return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      gesture = { type: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y), s: z.s, mid: rel({ clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 }), x: z.x, y: z.y };
    } else if (pointers.size === 1) {
      gesture = { type: z.s > 1 ? 'pan' : 'swipe', x0: e.clientX, y0: e.clientY, zx: z.x, zy: z.y, t: Date.now() };
    }
  }
  function move(e) {
    if (!pointers.has(e.pointerId) || !gesture) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const m = media();
    if (gesture.type === 'pinch' && pointers.size === 2 && m.tagName === 'IMG') {
      const [a, b] = [...pointers.values()];
      const s = Math.max(1, Math.min(6, gesture.s * (Math.hypot(a.x - b.x, a.y - b.y) / gesture.d)));
      const [cx, cy] = gesture.mid;
      z.x = cx - (cx - gesture.x) * (s / gesture.s); z.y = cy - (cy - gesture.y) * (s / gesture.s); z.s = s;
      apply();
    } else if (gesture.type === 'pan') {
      z.x = gesture.zx + (e.clientX - gesture.x0); z.y = gesture.zy + (e.clientY - gesture.y0); apply();
    } else if (gesture.type === 'swipe') {
      const dx = e.clientX - gesture.x0; const dy = e.clientY - gesture.y0;
      m.style.transition = 'none';
      if (Math.abs(dy) > Math.abs(dx) && dy > 0) { m.style.transform = `translateY(${dy}px) scale(${1 - Math.min(dy, 300) / 1500})`; box.style.background = `rgba(0,0,0,${0.97 - Math.min(dy, 300) / 600})`; }
      else m.style.transform = `translateX(${dx}px)`;
    }
  }
  function up(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    const g = gesture;
    if (pointers.size === 1 && g?.type === 'pinch') { const [p] = [...pointers.values()]; gesture = { type: z.s > 1 ? 'pan' : 'swipe', x0: p.x, y0: p.y, zx: z.x, zy: z.y, t: Date.now() }; return; }
    if (pointers.size) return;
    gesture = null;
    if (!g) return;
    const m = media();
    if (g.type === 'swipe') {
      const dx = e.clientX - g.x0; const dy = e.clientY - g.y0;
      box.style.background = '';
      if (dy > 110 && Math.abs(dy) > Math.abs(dx)) { close(); return; }
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) { go(dx < 0 ? 1 : -1); return; }
      m.style.transition = 'transform .2s ease'; m.style.transform = '';
      // A quick tap: two in a row zooms in (or back out).
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10 && Date.now() - g.t < 300 && m.tagName === 'IMG') {
        const t = Date.now();
        if (t - lastTap < 320 && Math.hypot(e.clientX - lastTapXY[0], e.clientY - lastTapXY[1]) < 30) { const [cx, cy] = rel(e); zoomTo(z.s > 1 ? 1 : 2.5, cx, cy); lastTap = 0; } else { lastTap = t; lastTapXY = [e.clientX, e.clientY]; }
      }
    } else if (g.type === 'pan' && Math.abs(e.clientX - g.x0) < 10 && Math.abs(e.clientY - g.y0) < 10) {
      const t = Date.now();
      if (t - lastTap < 320) { zoomTo(1, 0, 0); lastTap = 0; } else { lastTap = t; lastTapXY = [e.clientX, e.clientY]; }
    }
  }

  // ---------- showing one ----------
  function trimmed(v, spec) {
    const [a, b] = String(spec || '').split(',').map(Number);
    if (!a && !b) return;
    v.addEventListener('loadedmetadata', () => { if (a) v.currentTime = a; });
    v.addEventListener('timeupdate', () => { if (b && v.currentTime >= b) { v.pause(); v.currentTime = a || 0; } if (a && v.currentTime < a - 0.3) v.currentTime = a; });
  }
  function show() {
    const a = items[i];
    const stage = box.querySelector('.lb-stage');
    stage.querySelectorAll('video').forEach((v) => v.pause());
    stage.innerHTML = '';
    z = { s: 1, x: 0, y: 0 }; box.classList.remove('zoomed');
    let m;
    if (a.dataset.kind === 'video') {
      m = document.createElement('video'); m.src = a.dataset.lb; m.controls = true; m.playsInline = true; m.autoplay = true; m.preload = 'metadata';
      trimmed(m, a.dataset.trim);
    } else {
      m = document.createElement('img'); m.src = a.dataset.lb; m.alt = a.dataset.cap || a.dataset.name || ''; m.draggable = false;
      // While the bigger copy loads, show the thumbnail that is already on the page.
      const thumb = a.querySelector('img')?.src; if (thumb && thumb !== m.src) { m.style.backgroundImage = `url("${thumb}")`; m.addEventListener('load', () => { m.style.backgroundImage = ''; }, { once: true }); }
    }
    m.className = 'lb-media';
    stage.appendChild(m);
    const liveBtn = box.querySelector('.lb-live');
    liveBtn.hidden = !a.dataset.live;
    if (a.dataset.live) {
      const clip = document.createElement('video'); clip.className = 'lb-clip'; clip.src = a.dataset.live; clip.playsInline = true; clip.preload = 'auto'; clip.hidden = true; clip.loop = true;
      stage.appendChild(clip);
    }
    box.querySelector('.lb-cap').textContent = a.dataset.cap || '';
    box.querySelector('.lb-count').textContent = items.length > 1 ? `${i + 1} / ${items.length}` : '';
    const dl = box.querySelector('.lb-dl'); if (dl) dl.href = `${a.dataset.orig}${a.dataset.orig.includes('?') ? '&' : '?'}dl=1`;
    const det = box.querySelector('.lb-details'); if (det) { det.href = a.dataset.href || a.getAttribute('href'); det.hidden = !det.href || det.href.includes('/s/'); }
    box.querySelector('.lb-prev').hidden = items.length < 2; box.querySelector('.lb-next').hidden = items.length < 2;
    box.querySelector('.lb-zoom').hidden = a.dataset.kind !== 'photo';
    // Load the next and previous photos early so swiping feels instant.
    for (const d of [1, -1]) { const n = items[(i + d + items.length) % items.length]; if (n && n.dataset.kind === 'photo') { const pre = new Image(); pre.src = n.dataset.lb; } }
  }
  function go(d) { if (items.length < 2) return; i = (i + d + items.length) % items.length; show(); }
  function key(e) {
    if (!box || box.hidden) return;
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowRight') go(1);
    else if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === '+' || e.key === '=') zoomTo(z.s * 1.4, 0, 0);
    else if (e.key === '-') zoomTo(z.s / 1.4, 0, 0);
    else return;
    e.preventDefault();
  }
  function open(at) {
    items = list(); i = Math.max(0, items.indexOf(at));
    if (!box) build();
    box.hidden = false; document.body.classList.add('no-scroll');
    document.addEventListener('keydown', key);
    // The phone's Back button closes the viewer instead of leaving the page.
    if (!pushed) { history.pushState({ lb: 1 }, ''); pushed = true; }
    show(); box.focus();
  }
  function close(fromHistory = false) {
    if (!box || box.hidden) return;
    box.querySelectorAll('video').forEach((v) => v.pause());
    if (document.fullscreenElement && box.contains(document.fullscreenElement)) document.exitFullscreen().catch(() => {});
    box.hidden = true; box.style.background = ''; document.body.classList.remove('no-scroll');
    document.removeEventListener('keydown', key);
    if (pushed && !fromHistory) { pushed = false; history.back(); } else pushed = false;
  }
  window.addEventListener('popstate', () => { if (box && !box.hidden) close(true); });

  document.addEventListener('click', (e) => {
    const a = e.target.closest('[data-lb]');
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (document.body.classList.contains('selecting')) return;
    e.preventDefault();
    open(a);
  });
  window.openViewer = open;
})();
