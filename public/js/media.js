// Photo/Vid & Files: the slideshow, video lengths on tiles, and on a single file: arrow keys / swipe for newer
// and older, Favorite and the picture size. (Picking several things at once lives in app.js.)
(() => {
  // ---------- video lengths on tiles ----------
  const fmt = (s) => { s = Math.round(s); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`; };
  document.querySelectorAll('.tile-video video').forEach((v) => {
    const set = () => { if (Number.isFinite(v.duration) && v.duration > 0) { const b = v.parentElement.querySelector('.vid-badge'); if (b) b.textContent = `▶ ${fmt(v.duration)}`; } };
    if (v.readyState >= 1) set(); else v.addEventListener('loadedmetadata', set, { once: true });
  });

  // ---------- slideshow ----------
  function slideshow(startAt = 0) {
    const slides = [...document.querySelectorAll('[data-slide]')].map((a) => ({ src: a.dataset.slide, kind: a.dataset.kind, cap: a.dataset.cap, href: a.getAttribute('href') }));
    if (!slides.length) return;
    let i = Math.max(0, Math.min(startAt, slides.length - 1));
    let playing = true; let timer = null; let delay = Number(localStorage.getItem('slideDelay')) || 5000; let shuffle = false;
    let order = slides.map((_, n) => n);
    const box = document.createElement('div');
    box.className = 'slideshow'; box.tabIndex = -1; box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', 'Slideshow');
    box.innerHTML = `<div class="ss-stage"></div>
      <div class="ss-cap"></div>
      <div class="ss-bar">
        <button type="button" data-a="prev" aria-label="Previous">⏮</button>
        <button type="button" data-a="play" aria-label="Pause">⏸</button>
        <button type="button" data-a="next" aria-label="Next">⏭</button>
        <span class="ss-count"></span>
        <select data-a="speed" aria-label="Seconds per picture">${[3, 5, 8, 12].map((s) => `<option value="${s * 1000}"${s * 1000 === delay ? ' selected' : ''}>${s}s</option>`).join('')}</select>
        <button type="button" data-a="shuffle" aria-pressed="false" title="Shuffle">🔀</button>
        <button type="button" data-a="full" title="Full screen">⛶</button>
        <a class="ss-open" title="Open this one">Open</a>
        <button type="button" data-a="close" aria-label="Close slideshow">✕</button>
      </div>`;
    document.body.appendChild(box);
    document.body.classList.add('no-scroll');
    const stage = box.querySelector('.ss-stage');
    const playBtn = box.querySelector('[data-a=play]');
    const show = () => {
      clearTimeout(timer);
      const s = slides[order[i]];
      stage.innerHTML = '';
      let el;
      if (s.kind === 'video') {
        el = document.createElement('video'); el.src = s.src; el.controls = true; el.playsInline = true; el.autoplay = playing;
        el.addEventListener('ended', () => { if (playing) go(1); });
      } else {
        el = document.createElement('img'); el.src = s.src; el.alt = s.cap || '';
        if (playing) timer = setTimeout(() => go(1), delay);
      }
      stage.appendChild(el);
      box.querySelector('.ss-cap').textContent = s.cap || '';
      box.querySelector('.ss-count').textContent = `${i + 1} / ${slides.length}`;
      box.querySelector('.ss-open').href = s.href;
      // Load the next picture early so it shows straight away.
      const nx = slides[order[(i + 1) % slides.length]];
      if (nx && nx.kind === 'photo') { const pre = new Image(); pre.src = nx.src; }
    };
    const go = (d) => { i = (i + d + slides.length) % slides.length; show(); };
    const setPlay = (on) => { playing = on; playBtn.textContent = on ? '⏸' : '▶'; playBtn.setAttribute('aria-label', on ? 'Pause' : 'Play'); const v = stage.querySelector('video'); if (v) { if (on) v.play().catch(() => {}); else v.pause(); } show(); };
    const close = () => { clearTimeout(timer); document.removeEventListener('keydown', key); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); box.remove(); document.body.classList.remove('no-scroll'); };
    const key = (e) => {
      if (e.key === 'Escape') close();
      else if (e.key === 'ArrowRight') go(1);
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === ' ') { e.preventDefault(); setPlay(!playing); }
    };
    box.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'prev') go(-1);
      else if (a === 'next') go(1);
      else if (a === 'play') setPlay(!playing);
      else if (a === 'close') close();
      else if (a === 'full') { if (document.fullscreenElement) document.exitFullscreen(); else box.requestFullscreen?.().catch(() => {}); }
      else if (a === 'shuffle') {
        shuffle = !shuffle; e.target.setAttribute('aria-pressed', String(shuffle));
        const cur = order[i];
        order = slides.map((_, n) => n);
        if (shuffle) for (let k = order.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [order[k], order[j]] = [order[j], order[k]]; }
        i = order.indexOf(cur); show();
      } else if (e.target === stage || e.target.closest('.ss-stage img')) go(1);
    });
    box.querySelector('[data-a=speed]').addEventListener('change', (e) => { delay = Number(e.target.value); try { localStorage.setItem('slideDelay', String(delay)); } catch { /* private mode */ } show(); });
    swipe(stage, (d) => go(d));
    document.addEventListener('keydown', key);
    box.focus();
    show();
  }
  document.querySelectorAll('[data-slideshow]').forEach((b) => b.addEventListener('click', () => slideshow(0)));

  // ---------- swipe helper ----------
  function swipe(el, cb) {
    let x0 = null; let y0 = null;
    el.addEventListener('touchstart', (e) => { if (e.touches.length === 1) { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; } }, { passive: true });
    el.addEventListener('touchend', (e) => {
      if (x0 == null) return;
      const dx = e.changedTouches[0].clientX - x0; const dy = e.changedTouches[0].clientY - y0;
      x0 = null;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) cb(dx < 0 ? 1 : -1);
    }, { passive: true });
  }

  // ---------- one file ----------
  const prev = document.querySelector('[data-nav=prev]');
  const next = document.querySelector('[data-nav=next]');
  if (prev || next) {
    document.addEventListener('keydown', (e) => {
      if (e.target.closest('input, textarea, select, [contenteditable]') || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === 'ArrowLeft' && prev) location.href = prev.href;
      if (e.key === 'ArrowRight' && next) location.href = next.href;
    });
    const fig = document.querySelector('[data-swipe]');
    if (fig) swipe(fig, (d) => { const to = d > 0 ? next : prev; if (to) location.href = to.href; });
  }
  // The picture's size in pixels, once it has loaded.
  const img = document.querySelector('.viewer img'); const dims = document.querySelector('[data-dims]');
  if (img && dims) { const set = () => { if (img.naturalWidth) dims.textContent = ` · ${img.naturalWidth} × ${img.naturalHeight}`; }; if (img.complete) set(); else img.addEventListener('load', set, { once: true }); }
  const vid = document.querySelector('.viewer video');
  if (vid && dims) vid.addEventListener('loadedmetadata', () => { if (vid.videoWidth) dims.textContent = ` · ${vid.videoWidth} × ${vid.videoHeight} · ${fmt(vid.duration)}`; }, { once: true });

  // Favorite without reloading the page.
  document.querySelectorAll('form[data-fav]').forEach((f) => f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = f.querySelector('button');
    try {
      const r = await fetch(f.action, { method: 'POST', headers: { 'X-CSRF': window.CSRF, Accept: 'application/json' } });
      if (!r.ok) throw new Error();
      const { fav } = await r.json();
      btn.textContent = fav ? '★ Favorite' : '☆ Favorite'; btn.classList.toggle('on', fav); btn.setAttribute('aria-pressed', String(fav));
    } catch { f.submit(); }
  }));

  // A zip can take a moment to start: say so.
  document.querySelectorAll('[data-zip-link]').forEach((a) => a.addEventListener('click', () => { const t = a.textContent; a.textContent = 'Getting the zip ready…'; setTimeout(() => { a.textContent = t; }, 4000); }));
})();
