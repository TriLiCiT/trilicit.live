// Profile page: live preview of your name look, status emoji, and getting the picture ready to upload.
// Animated pictures (GIF, animated WebP or PNG) are sent exactly as they are, together with a still copy.
// Every other picture is cropped square and shrunk first, so a 12 MB phone photo becomes a small file.
(() => {
  const form = document.getElementById('profile-form');
  if (!form) return;
  const CSRF = document.querySelector('meta[name=csrf]')?.content || '';
  const MAX_BYTES = 4 * 1024 * 1024;
  const MAX_ANIMATED_SIDE = 1024;
  const fileIn = document.getElementById('avatar-file');
  const preview = document.getElementById('avatar-preview');
  const note = document.getElementById('avatar-note');
  const namePrev = document.getElementById('name-preview');
  const statusPrev = document.getElementById('status-preview');
  const emojiField = document.getElementById('status-emoji');
  const emojiBtn = document.getElementById('status-emoji-btn');
  const statusText = document.getElementById('status-text');
  const saveBtn = document.getElementById('save-profile');
  const fontSel = document.getElementById('name-font');
  const effectSel = document.getElementById('name-effect');
  const color2Set = document.getElementById('color2-set');
  const fields = { 1: document.getElementById('name-color'), 2: document.getElementById('name-color2') };
  const rows = { 1: document.getElementById('swatches'), 2: document.getElementById('swatches2') };

  // ----- name look -----
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  function paintName() {
    const font = fontSel.value; const effect = effectSel.value;
    const c1 = fields[1].value; const c2 = fields[2].value || c1;
    namePrev.className = 'uname-prev uname';
    if (font) namePrev.classList.add(`nf-${font}`);
    if (effect) namePrev.classList.add(`ne-${effect}`);
    if (c1) { namePrev.style.color = c1; namePrev.style.setProperty('--nc', c1); } else { namePrev.style.removeProperty('color'); namePrev.style.removeProperty('--nc'); }
    if (c2) namePrev.style.setProperty('--nc2', c2); else namePrev.style.removeProperty('--nc2');
    color2Set.hidden = !(effect === 'gradient' || effect === 'shimmer');
  }
  function setColor(which, hex, from) {
    if (hex && lum(hex) < 0.23) { alert('That color is too dark to read on this site. Pick a lighter one.'); return; }
    fields[which].value = hex;
    rows[which].querySelectorAll('.swatch').forEach((s) => s.classList.toggle('on', s === from || (!from && (s.dataset.color || '') === hex)));
    paintName();
  }
  for (const which of [1, 2]) {
    const row = rows[which];
    row.addEventListener('click', (e) => { const s = e.target.closest('button.swatch'); if (s) setColor(which, s.dataset.color || '', s); });
    row.querySelector('.color-custom').addEventListener('change', (e) => setColor(which, e.target.value, e.target.closest('.swatch')));
  }
  fontSel.addEventListener('change', paintName);
  effectSel.addEventListener('change', paintName);
  paintName();

  // ----- status -----
  const showStatus = () => { statusPrev.textContent = `${emojiField.value} ${statusText.value}`.trim(); };
  statusText.addEventListener('input', showStatus);
  emojiBtn.addEventListener('click', () => EmojiPicker.open({ anchor: emojiBtn, onPick: (ch) => { emojiField.value = ch; emojiBtn.textContent = ch; showStatus(); } }));
  document.getElementById('status-clear')?.addEventListener('click', () => { emojiField.value = ''; emojiBtn.textContent = '🙂'; showStatus(); });

  // ----- the picture -----
  const ascii = (b, from, len) => String.fromCharCode(...b.subarray(from, from + len));
  // Reads the first bytes to learn whether a picture is animated (the site checks again on its own).
  async function isAnimated(file) {
    const b = new Uint8Array(await file.slice(0, MAX_BYTES + 1).arrayBuffer());
    if (b.length > 12 && ascii(b, 0, 4) === 'GIF8') { // count frames
      let p = 13; const flags = b[10];
      if (flags & 0x80) p += 3 * (1 << ((flags & 7) + 1));
      let frames = 0;
      const skipBlocks = () => { while (p < b.length && b[p] !== 0) p += b[p] + 1; p += 1; };
      while (p < b.length) {
        const t = b[p];
        if (t === 0x21) { p += 2; skipBlocks(); }
        else if (t === 0x2c) {
          const lf = b[p + 9]; p += 10; if (lf & 0x80) p += 3 * (1 << ((lf & 7) + 1));
          p += 1; skipBlocks(); frames += 1; if (frames > 1) return true;
        } else break;
      }
      return false;
    }
    if (b.length > 30 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return ascii(b, 12, 4) === 'VP8X' && (b[20] & 0x02) !== 0;
    if (b.length > 8 && b[0] === 0x89 && ascii(b, 1, 3) === 'PNG') { // an "acTL" chunk before the picture data means animation
      let p = 8;
      while (p + 8 < b.length) {
        const len = ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0; const type = ascii(b, p + 4, 4);
        if (type === 'acTL') return true;
        if (type === 'IDAT' || type === 'IEND') return false;
        p += 12 + len;
      }
    }
    return false;
  }
  const toBlob = (c, type, q) => new Promise((r) => c.toBlob(r, type, q));
  // Square crop of the picture (its first frame, for animations), at most `max` px wide.
  async function squareBlob(bmp, max, q) {
    const side = Math.min(bmp.width, bmp.height); const out = Math.min(max, side);
    const c = document.createElement('canvas'); c.width = c.height = out;
    c.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, out, out);
    let blob = await toBlob(c, 'image/webp', q);
    if (blob && blob.type === 'image/webp') return { blob, name: 'avatar.webp' };
    blob = await toBlob(c, 'image/jpeg', q);
    return { blob, name: 'avatar.jpg' };
  }
  const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

  // Decides what to upload. Returns { main: {blob,name}, still?: {blob,name} } or null to cancel.
  async function prepare(file) {
    let bmp;
    try { bmp = await createImageBitmap(file); } catch { return { main: { blob: file, name: file.name } }; } // let the site decide
    const animated = await isAnimated(file).catch(() => false);
    if (animated) {
      const fits = file.size <= MAX_BYTES && bmp.width <= MAX_ANIMATED_SIDE && bmp.height <= MAX_ANIMATED_SIDE;
      const still = await squareBlob(bmp, 512, 0.85);
      if (fits) return { main: { blob: file, name: file.name }, still };
      const why = file.size > MAX_BYTES ? `${mb(file.size)} (the limit is 4 MB)` : `${bmp.width} × ${bmp.height} px (the limit is ${MAX_ANIMATED_SIDE} × ${MAX_ANIMATED_SIDE})`;
      if (!confirm(`This animation is too large: ${why}.\n\nSave it as a still picture instead? Choose Cancel to pick a smaller animation.`)) return null;
      return { main: await squareBlob(bmp, 512, 0.9) };
    }
    return { main: await squareBlob(bmp, 512, 0.9) };
  }

  let prepared = null; // the result for the picture that is currently chosen
  fileIn.addEventListener('change', async () => {
    prepared = null; note.textContent = '';
    const f = fileIn.files[0]; if (!f) return;
    const span = document.createElement('span'); span.className = 'avatar xl has-img';
    const img = document.createElement('img'); img.alt = ''; img.src = URL.createObjectURL(f); span.append(img);
    preview.replaceChildren(span);
    try {
      if (await isAnimated(f)) note.textContent = f.size <= MAX_BYTES ? 'Animated picture: it will keep moving. (You can pause animations for this device in Notification settings.)' : `This animation is ${mb(f.size)}, bigger than the 4 MB limit.`;
    } catch { /* the site checks it again */ }
  });

  form.addEventListener('submit', async (e) => {
    if (!fileIn.files[0]) return; // no new picture: normal form post
    e.preventDefault();
    saveBtn.disabled = true; saveBtn.textContent = 'Saving…';
    const reset = () => { saveBtn.disabled = false; saveBtn.textContent = 'Save profile'; };
    const fd = new FormData(form); fd.delete('avatar');
    try {
      prepared = prepared || await prepare(fileIn.files[0]);
      if (!prepared) { prepared = null; reset(); return; }
      fd.append('avatar', prepared.main.blob, prepared.main.name);
      if (prepared.still) fd.append('avatar_still', prepared.still.blob, prepared.still.name);
    } catch { fd.append('avatar', fileIn.files[0]); }
    try {
      const r = await fetch(form.action, { method: 'POST', headers: { 'X-CSRF': CSRF }, body: fd });
      if (r.ok) { location.href = r.url; return; }
      const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
      alert(doc.querySelector('.error')?.textContent || 'Your profile did not save. Please try again.');
    } catch { alert('Your profile did not save. Check your connection and try again.'); }
    reset();
  });
})();

// "Your profile page": the accent color swatches.
document.querySelectorAll('#page .swatches[data-target]').forEach((row) => {
  const input = document.getElementById(row.dataset.target);
  row.addEventListener('click', (e) => {
    const s = e.target.closest('button.swatch'); if (!s) return;
    input.value = s.dataset.color || '';
    row.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('on', x === s));
  });
});
