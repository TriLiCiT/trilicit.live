// The photo editor (rotate, flip, crop, brightness, contrast, color, warmth and filters) and the collage maker.
// Everything happens in the browser; only the finished picture is sent to the site. The site keeps the untouched
// original, so "Undo all edits" on the photo page always brings it back.
(() => {
  const CSRF = window.CSRF || document.querySelector('meta[name=csrf]')?.content || '';
  const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // ---------- color changes, done on the pixels themselves so every browser gives the same result ----------
  const PRESETS = {
    none: ['Original', {}], bw: ['B&W', { gray: 1, c: 12 }], warm: ['Warm', { w: 35, s: 10 }], cool: ['Cool', { w: -35, s: -5 }],
    vintage: ['Vintage', { sepia: 0.45, c: -10, fade: 0.45, s: -20 }], vivid: ['Vivid', { s: 45, c: 15 }], fade: ['Faded', { fade: 0.7, c: -15, s: -15 }],
    drama: ['Drama', { c: 40, s: -10, b: -8 }],
  };
  function adjust(img, p) {
    const d = img.data;
    const fb = 1 + (p.b || 0) / 100 * 0.6; const fc = 1 + (p.c || 0) / 100; const fs = 1 + (p.s || 0) / 100;
    const wm = (p.w || 0) * 0.3; const gray = p.gray || 0; const sep = p.sepia || 0; const fade = p.fade || 0;
    if (fb === 1 && fc === 1 && fs === 1 && !wm && !gray && !sep && !fade) return img;
    for (let i = 0; i < d.length; i += 4) {
      let r = d[i] * fb; let g = d[i + 1] * fb; let b = d[i + 2] * fb;
      r = (r - 128) * fc + 128; g = (g - 128) * fc + 128; b = (b - 128) * fc + 128;
      let l = 0.299 * r + 0.587 * g + 0.114 * b;
      r = l + (r - l) * fs; g = l + (g - l) * fs; b = l + (b - l) * fs;
      r += wm; b -= wm;
      if (gray) { l = 0.299 * r + 0.587 * g + 0.114 * b; r += (l - r) * gray; g += (l - g) * gray; b += (l - b) * gray; }
      if (sep) {
        const sr = 0.393 * r + 0.769 * g + 0.189 * b; const sg = 0.349 * r + 0.686 * g + 0.168 * b; const sb = 0.272 * r + 0.534 * g + 0.131 * b;
        r += (sr - r) * sep; g += (sg - g) * sep; b += (sb - b) * sep;
      }
      if (fade) { r = r * (1 - 0.25 * fade) + 40 * fade; g = g * (1 - 0.25 * fade) + 38 * fade; b = b * (1 - 0.25 * fade) + 34 * fade; }
      d[i] = r; d[i + 1] = g; d[i + 2] = b; // the array clamps to 0..255 by itself
    }
    return img;
  }
  // Draws the picture turned and flipped onto a new canvas, at `scale`.
  function turned(src, rot, flip, scale) {
    const w = src.width * scale; const h = src.height * scale;
    const c = document.createElement('canvas');
    const side = rot % 180 !== 0;
    c.width = Math.round(side ? h : w); c.height = Math.round(side ? w : h);
    const g = c.getContext('2d');
    g.translate(c.width / 2, c.height / 2);
    g.rotate((rot * Math.PI) / 180);
    if (flip) g.scale(-1, 1);
    g.drawImage(src, -w / 2, -h / 2, w, h);
    return c;
  }

  // ---------- the photo editor ----------
  window.photoEditor = async (btn) => {
    const box = el(`<div class="editor" role="dialog" aria-label="Edit photo">
      <div class="ed-top"><b>🎨 Edit photo</b><span class="muted small ed-note">Loading…</span><span class="grow"></span>
        <button type="button" class="btn small" data-a="reset">Reset</button><button type="button" class="btn small" data-a="cancel">Cancel</button>
        <button type="button" class="btn small primary" data-a="save" disabled>Save</button></div>
      <div class="ed-main"><div class="ed-stage"><canvas></canvas><div class="ed-crop" hidden><i data-h="nw"></i><i data-h="ne"></i><i data-h="sw"></i><i data-h="se"></i></div></div>
      <div class="ed-panel">
        <div class="ed-group"><span class="ed-label">Turn</span><div class="row"><button type="button" class="btn small" data-a="left" title="Turn left">⟲</button><button type="button" class="btn small" data-a="right" title="Turn right">⟳</button><button type="button" class="btn small" data-a="flip" title="Mirror">⇋ Mirror</button></div></div>
        <div class="ed-group"><span class="ed-label">Crop</span><div class="row ed-aspects">${[['off', 'Off'], ['free', 'Free'], ['1', '1:1'], ['1.333', '4:3'], ['0.75', '3:4'], ['1.778', '16:9']].map(([v, l]) => `<button type="button" class="chip${v === 'off' ? ' on' : ''}" data-crop="${v}">${l}</button>`).join('')}</div></div>
        <div class="ed-group"><span class="ed-label">Filters</span><div class="row ed-presets">${Object.entries(PRESETS).map(([k, [l]]) => `<button type="button" class="chip${k === 'none' ? ' on' : ''}" data-preset="${k}">${l}</button>`).join('')}</div></div>
        ${[['b', 'Brightness'], ['c', 'Contrast'], ['s', 'Color'], ['w', 'Warmth']].map(([k, l]) => `<label class="ed-slider">${l} <output data-o="${k}">0</output><input type="range" min="-100" max="100" value="0" data-k="${k}"></label>`).join('')}
      </div></div></div>`);
    document.body.appendChild(box); document.body.classList.add('no-scroll');
    const canvas = box.querySelector('canvas'); const g = canvas.getContext('2d', { willReadFrequently: true });
    const note = box.querySelector('.ed-note'); const cropEl = box.querySelector('.ed-crop');
    const close = () => { box.remove(); document.body.classList.remove('no-scroll'); };
    let src;
    try { src = await createImageBitmap(await (await fetch(btn.dataset.photoEditor)).blob(), { imageOrientation: 'from-image' }); } catch { note.textContent = 'This photo could not be opened in the editor.'; return; }
    note.textContent = `${src.width} × ${src.height}`;
    box.querySelector('[data-a=save]').disabled = false;
    const st = { rot: 0, flip: false, p: {}, preset: 'none', crop: null, aspect: 0 };
    const previewScale = () => Math.min(1, 1400 / Math.max(src.width, src.height));
    let base = null;
    const redraw = () => {
      base = base || turned(src, st.rot, st.flip, previewScale());
      canvas.width = base.width; canvas.height = base.height;
      g.drawImage(base, 0, 0);
      g.putImageData(adjust(g.getImageData(0, 0, canvas.width, canvas.height), { ...PRESETS[st.preset][1], ...sum(st.p, PRESETS[st.preset][1]) }), 0, 0);
      placeCrop();
    };
    // The sliders add to whatever the filter already does.
    const sum = (p, pre) => Object.fromEntries(['b', 'c', 's', 'w'].map((k) => [k, (pre[k] || 0) + (p[k] || 0)]));
    let pending = false;
    const later = () => { if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; redraw(); }); } };

    // Crop box, kept as fractions of the turned picture.
    function placeCrop() {
      if (!st.crop) { cropEl.hidden = true; return; }
      cropEl.hidden = false;
      const r = canvas.getBoundingClientRect(); const pr = canvas.parentElement.getBoundingClientRect();
      Object.assign(cropEl.style, { left: `${r.left - pr.left + st.crop.x * r.width}px`, top: `${r.top - pr.top + st.crop.y * r.height}px`, width: `${st.crop.w * r.width}px`, height: `${st.crop.h * r.height}px` });
    }
    function setAspect(v) {
      box.querySelectorAll('[data-crop]').forEach((b) => b.classList.toggle('on', b.dataset.crop === v));
      if (v === 'off') { st.crop = null; placeCrop(); return; }
      st.aspect = v === 'free' ? 0 : Number(v);
      const ratio = canvas.width / canvas.height;
      let w = 0.9; let h = 0.9;
      if (st.aspect) { h = (w * ratio) / st.aspect; if (h > 0.9) { h = 0.9; w = (h * st.aspect) / ratio; } }
      st.crop = { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
      placeCrop();
    }
    let drag = null;
    cropEl.addEventListener('pointerdown', (e) => {
      e.preventDefault(); cropEl.setPointerCapture(e.pointerId);
      drag = { h: e.target.dataset.h || 'move', x: e.clientX, y: e.clientY, c: { ...st.crop } };
    });
    cropEl.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const r = canvas.getBoundingClientRect();
      const dx = (e.clientX - drag.x) / r.width; const dy = (e.clientY - drag.y) / r.height;
      const c = { ...drag.c }; const ratio = r.width / r.height;
      if (drag.h === 'move') { c.x = clamp(c.x + dx, 0, 1 - c.w); c.y = clamp(c.y + dy, 0, 1 - c.h); }
      else {
        let { x, y } = c; let x2 = c.x + c.w; let y2 = c.y + c.h;
        if (drag.h.includes('w')) x = clamp(x + dx, 0, x2 - 0.05); else x2 = clamp(x2 + dx, x + 0.05, 1);
        if (drag.h.includes('n')) y = clamp(y + dy, 0, y2 - 0.05); else y2 = clamp(y2 + dy, y + 0.05, 1);
        c.x = x; c.y = y; c.w = x2 - x; c.h = y2 - y;
        if (st.aspect) { // keep the shape: follow the width, then fit
          c.h = (c.w * ratio) / st.aspect;
          if (drag.h.includes('n')) c.y = y2 - c.h;
          if (c.y < 0 || c.y + c.h > 1) { c.h = drag.h.includes('n') ? y2 : 1 - c.y; if (c.y < 0) c.y = 0; c.w = (c.h * st.aspect) / ratio; if (drag.h.includes('w')) c.x = x2 - c.w; }
        }
      }
      st.crop = c; placeCrop();
    });
    cropEl.addEventListener('pointerup', () => { drag = null; });
    window.addEventListener('resize', placeCrop);

    box.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'cancel') close();
      if (a === 'left' || a === 'right') { st.rot = (st.rot + (a === 'left' ? 270 : 90)) % 360; base = null; st.crop = null; setAspect('off'); later(); }
      if (a === 'flip') { st.flip = !st.flip; base = null; later(); }
      if (a === 'reset') { Object.assign(st, { rot: 0, flip: false, p: {}, preset: 'none', crop: null }); base = null; box.querySelectorAll('[data-k]').forEach((i) => { i.value = 0; box.querySelector(`[data-o=${i.dataset.k}]`).textContent = '0'; }); box.querySelectorAll('[data-preset]').forEach((b) => b.classList.toggle('on', b.dataset.preset === 'none')); setAspect('off'); later(); }
      if (a === 'save') save();
      const pr = e.target.closest('[data-preset]');
      if (pr) { st.preset = pr.dataset.preset; box.querySelectorAll('[data-preset]').forEach((b) => b.classList.toggle('on', b === pr)); later(); }
      const cr = e.target.closest('[data-crop]');
      if (cr) setAspect(cr.dataset.crop);
    });
    box.querySelectorAll('[data-k]').forEach((i) => i.addEventListener('input', () => { st.p[i.dataset.k] = Number(i.value); box.querySelector(`[data-o=${i.dataset.k}]`).textContent = i.value; later(); }));
    document.addEventListener('keydown', function esc(e) { if (e.key === 'Escape' && box.isConnected) { close(); document.removeEventListener('keydown', esc); } });

    async function save() {
      const b = box.querySelector('[data-a=save]'); b.disabled = true; b.textContent = 'Saving…';
      try {
        // The full-size result (big photos are kept under 6000 px across).
        const scale = Math.min(1, 6000 / Math.max(src.width, src.height));
        const full = turned(src, st.rot, st.flip, scale);
        const c = st.crop || { x: 0, y: 0, w: 1, h: 1 };
        const out = document.createElement('canvas');
        out.width = Math.max(1, Math.round(c.w * full.width)); out.height = Math.max(1, Math.round(c.h * full.height));
        const og = out.getContext('2d', { willReadFrequently: true });
        og.drawImage(full, Math.round(c.x * full.width), Math.round(c.y * full.height), out.width, out.height, 0, 0, out.width, out.height);
        og.putImageData(adjust(og.getImageData(0, 0, out.width, out.height), { ...PRESETS[st.preset][1], ...sum(st.p, PRESETS[st.preset][1]) }), 0, 0);
        const type = /png|webp/.test(btn.dataset.mime) ? btn.dataset.mime : 'image/jpeg';
        const blob = await new Promise((ok) => out.toBlob(ok, type, 0.92));
        const fd = new FormData(); fd.append('image', blob, 'edited');
        const r = await fetch(btn.dataset.save, { method: 'POST', headers: { 'X-CSRF': CSRF }, body: fd });
        if (!r.ok) throw new Error(await r.text());
        location.href = (await r.json()).url;
      } catch (err) { alert(String(err.message || 'The edit could not be saved.').slice(0, 300)); b.disabled = false; b.textContent = 'Save'; }
    }
    redraw();
  };

  // ---------- the collage maker ----------
  const LAYOUTS = { grid: 'Grid', hero: 'One big', row: 'Row', column: 'Column', mosaic: 'Mosaic' };
  const SHAPES = { square: ['Square', 1], wide: ['Wide', 1.5], tall: ['Tall', 0.8], story: ['Phone', 0.5625] };
  const BGS = ['#0b1711', '#ffffff', '#111111', '#2fd27a', '#ff7a1a', '#facc15', '#f2e8d5'];
  const FONTS = ['Fredoka', 'Pacifico', 'Bangers', 'Permanent Marker', 'Caveat', 'Lobster'];

  // The cells (x, y, w, h) for n pictures in a W × H area.
  function cells(layout, n, W, H, gap) {
    const out = [];
    const grid = (x, y, w, h, count, cols) => {
      const rows = Math.ceil(count / cols);
      for (let k = 0; k < count; k++) {
        const r = Math.floor(k / cols); const inRow = r === rows - 1 ? count - r * cols : cols;
        const cw = (w - gap * (inRow - 1)) / inRow; const ch = (h - gap * (rows - 1)) / rows;
        out.push({ x: x + (k - r * cols) * (cw + gap), y: y + r * (ch + gap), w: cw, h: ch });
      }
    };
    if (layout === 'row') grid(0, 0, W, H, n, n);
    else if (layout === 'column') grid(0, 0, W, H, n, 1);
    else if (layout === 'hero' && n > 1) {
      const wide = W >= H;
      const big = wide ? { x: 0, y: 0, w: W * 0.62, h: H } : { x: 0, y: 0, w: W, h: H * 0.62 };
      out.push(big);
      if (wide) grid(big.w + gap, 0, W - big.w - gap, H, n - 1, 1); else grid(0, big.h + gap, W, H - big.h - gap, n - 1, n - 1);
    } else if (layout === 'mosaic' && n > 2) {
      const half = Math.ceil(n / 2);
      const topH = (H - gap) * 0.55;
      grid(0, 0, W, topH, half, half);
      grid(0, topH + gap, W, H - topH - gap, n - half, n - half);
    } else grid(0, 0, W, H, n, Math.ceil(Math.sqrt(n)));
    return out;
  }
  function cover(g, img, c, radius) {
    g.save();
    g.beginPath();
    if (g.roundRect) g.roundRect(c.x, c.y, c.w, c.h, radius); else g.rect(c.x, c.y, c.w, c.h);
    g.clip();
    const s = Math.max(c.w / img.width, c.h / img.height);
    const w = img.width * s; const h = img.height * s;
    g.drawImage(img, c.x + (c.w - w) / 2, c.y + (c.h - h) / 2, w, h);
    g.restore();
  }

  window.collageMaker = async ({ photos, folderId = '', albumId = '' }) => {
    const box = el(`<div class="editor collage" role="dialog" aria-label="Make a collage">
      <div class="ed-top"><b>🧩 Collage</b><span class="muted small ed-note">Loading ${photos.length} photos…</span><span class="grow"></span>
        <button type="button" class="btn small" data-a="cancel">Close</button>
        <button type="button" class="btn small" data-a="download" disabled>⬇ Download</button>
        <button type="button" class="btn small primary" data-a="save" disabled>⬆ Save to the site</button></div>
      <div class="ed-main"><div class="ed-stage"><canvas></canvas></div>
      <div class="ed-panel">
        <div class="ed-group"><span class="ed-label">Layout</span><div class="row">${Object.entries(LAYOUTS).map(([k, l]) => `<button type="button" class="chip${k === 'grid' ? ' on' : ''}" data-layout="${k}">${l}</button>`).join('')}</div></div>
        <div class="ed-group"><span class="ed-label">Shape</span><div class="row">${Object.entries(SHAPES).map(([k, [l]]) => `<button type="button" class="chip${k === 'square' ? ' on' : ''}" data-shape="${k}">${l}</button>`).join('')}</div></div>
        <div class="ed-group"><span class="ed-label">Background</span><div class="row">${BGS.map((c, n) => `<button type="button" class="swatch${n === 0 ? ' on' : ''}" data-bg="${c}" style="background:${c}" aria-label="Background ${c}"></button>`).join('')}</div></div>
        <label class="ed-slider">Space between <output data-o="gap">16</output><input type="range" min="0" max="60" value="16" data-k="gap"></label>
        <label class="ed-slider">Round corners <output data-o="radius">12</output><input type="range" min="0" max="80" value="12" data-k="radius"></label>
        <label class="ed-text">Title (optional)<input maxlength="60" data-k="title" placeholder="e.g. Christmas 2026"></label>
        <div class="ed-group"><span class="ed-label">Title font</span><div class="row">${FONTS.map((f, n) => `<button type="button" class="chip${n === 0 ? ' on' : ''}" data-font="${f}" style="font-family:'${f}'">${f}</button>`).join('')}</div></div>
        <button type="button" class="btn small" data-a="shuffle">🔀 Mix up the order</button>
      </div></div></div>`);
    document.body.appendChild(box); document.body.classList.add('no-scroll');
    const canvas = box.querySelector('canvas'); const g = canvas.getContext('2d');
    const close = () => { box.remove(); document.body.classList.remove('no-scroll'); };
    const st = { layout: 'grid', shape: 'square', bg: BGS[0], gap: 16, radius: 12, title: '', font: FONTS[0] };
    const imgs = (await Promise.all(photos.map((p) => new Promise((ok) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ok(null); i.src = p.src; })))).filter(Boolean);
    box.querySelector('.ed-note').textContent = `${imgs.length} photos`;
    if (imgs.length < 2) { box.querySelector('.ed-note').textContent = 'These photos could not be loaded.'; return; }
    box.querySelectorAll('[data-a=download],[data-a=save]').forEach((b) => { b.disabled = false; });
    const draw = async () => {
      const W = 2400; const H = Math.round(W / SHAPES[st.shape][1]);
      const band = st.title ? Math.round(W * 0.09) : 0;
      canvas.width = W; canvas.height = H;
      g.fillStyle = st.bg; g.fillRect(0, 0, W, H);
      const pad = st.gap * 2;
      const cs = cells(st.layout, imgs.length, W - pad * 2, H - pad * 2 - band, st.gap * 2);
      cs.forEach((c, k) => cover(g, imgs[k], { x: c.x + pad, y: c.y + pad, w: c.w, h: c.h }, st.radius * 2));
      if (st.title) {
        try { await document.fonts.load(`64px "${st.font}"`); } catch { /* the fallback font is fine */ }
        const light = ['#ffffff', '#facc15', '#f2e8d5', '#2fd27a'].includes(st.bg);
        g.fillStyle = light ? '#111111' : '#ffffff';
        g.font = `${Math.round(band * 0.55)}px "${st.font}", system-ui, sans-serif`;
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(st.title, W / 2, H - pad / 2 - band / 2, W - pad * 2);
      }
    };
    box.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-layout],[data-shape],[data-bg],[data-font],[data-a]');
      if (!t) return;
      if (t.dataset.a === 'cancel') return close();
      if (t.dataset.a === 'shuffle') { for (let k = imgs.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [imgs[k], imgs[j]] = [imgs[j], imgs[k]]; } }
      if (t.dataset.a === 'download' || t.dataset.a === 'save') {
        const blob = await new Promise((ok) => canvas.toBlob(ok, 'image/jpeg', 0.9));
        const name = `collage-${new Date().toISOString().slice(0, 10)}.jpg`;
        if (t.dataset.a === 'download') { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); return; }
        t.disabled = true; t.textContent = 'Saving…';
        const fd = new FormData();
        fd.append('_csrf', CSRF);
        if (albumId) fd.append('album_id', albumId); else fd.append('folder_id', folderId);
        fd.append('caption', st.title || 'Collage'); fd.append('has_options', '1'); fd.append('strip_location', '1');
        fd.append('files', blob, name);
        const r = await fetch('/media/upload', { method: 'POST', headers: { 'X-CSRF': CSRF }, body: fd });
        if (r.ok) { location.href = r.url; return; }
        alert((await r.text()).slice(0, 300) || 'The collage could not be saved.'); t.disabled = false; t.textContent = '⬆ Save to the site';
        return;
      }
      for (const k of ['layout', 'shape', 'bg', 'font']) {
        if (t.dataset[k] !== undefined) { st[k] = t.dataset[k]; box.querySelectorAll(`[data-${k}]`).forEach((b) => b.classList.toggle('on', b === t)); }
      }
      draw();
    });
    box.querySelectorAll('[data-k]').forEach((i) => i.addEventListener('input', () => {
      st[i.dataset.k] = i.dataset.k === 'title' ? i.value.trim() : Number(i.value);
      const o = box.querySelector(`[data-o=${i.dataset.k}]`); if (o) o.textContent = i.value;
      draw();
    }));
    draw();
  };
})();
