// Profile page: live preview, name colors, status emoji, and shrinking the photo before it uploads.
(() => {
  const form = document.getElementById('profile-form');
  if (!form) return;
  const CSRF = document.querySelector('meta[name=csrf]')?.content || '';
  const fileIn = document.getElementById('avatar-file');
  const preview = document.getElementById('avatar-preview');
  const colorField = document.getElementById('name-color');
  const custom = document.getElementById('color-custom');
  const swatches = document.getElementById('swatches');
  const namePrev = document.getElementById('name-preview');
  const statusPrev = document.getElementById('status-preview');
  const emojiField = document.getElementById('status-emoji');
  const emojiBtn = document.getElementById('status-emoji-btn');
  const statusText = document.getElementById('status-text');
  const saveBtn = document.getElementById('save-profile');

  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  function setColor(hex, from) {
    if (hex && lum(hex) < 0.23) { alert('That color is too dark to read on this site. Pick a lighter one.'); return; }
    colorField.value = hex;
    namePrev.style.color = hex || '';
    swatches.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('on', s === from || (!from && (s.dataset.color || '') === hex)));
  }
  swatches.addEventListener('click', (e) => {
    const s = e.target.closest('button.swatch'); if (!s) return;
    setColor(s.dataset.color || '', s);
  });
  custom.addEventListener('change', () => { setColor(custom.value, custom.closest('.swatch')); });

  const showStatus = () => { statusPrev.textContent = `${emojiField.value} ${statusText.value}`.trim(); };
  statusText.addEventListener('input', showStatus);
  emojiBtn.addEventListener('click', () => EmojiPicker.open({ anchor: emojiBtn, onPick: (ch) => { emojiField.value = ch; emojiBtn.textContent = ch; showStatus(); } }));
  document.getElementById('status-clear')?.addEventListener('click', () => { emojiField.value = ''; emojiBtn.textContent = '🙂'; showStatus(); });

  fileIn.addEventListener('change', () => {
    const f = fileIn.files[0]; if (!f) return;
    const span = document.createElement('span'); span.className = 'avatar xl has-img';
    const img = document.createElement('img'); img.alt = ''; img.src = URL.createObjectURL(f); span.append(img);
    preview.replaceChildren(span);
  });

  // Square crop, at most 512 px, so a 12 MB phone photo becomes a small file.
  async function shrink(file) {
    if (file.type === 'image/gif' && file.size < 1000000) return { blob: file, name: 'avatar.gif' };
    const bmp = await createImageBitmap(file);
    const side = Math.min(bmp.width, bmp.height); const out = Math.min(512, side);
    const c = document.createElement('canvas'); c.width = c.height = out;
    c.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, out, out);
    let blob = await new Promise((r) => c.toBlob(r, 'image/webp', 0.9));
    if (blob && blob.type === 'image/webp') return { blob, name: 'avatar.webp' };
    blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
    return { blob, name: 'avatar.jpg' };
  }

  form.addEventListener('submit', async (e) => {
    if (!fileIn.files[0]) return; // nothing to shrink: normal form post
    e.preventDefault();
    saveBtn.disabled = true; saveBtn.textContent = 'Saving…';
    const fd = new FormData(form); fd.delete('avatar');
    try { const s = await shrink(fileIn.files[0]); fd.append('avatar', s.blob, s.name); } catch { fd.append('avatar', fileIn.files[0]); }
    try {
      const r = await fetch(form.action, { method: 'POST', headers: { 'X-CSRF': CSRF }, body: fd });
      if (r.ok) { location.href = r.url; return; }
      const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
      alert(doc.querySelector('.error')?.textContent || 'Your profile did not save. Please try again.');
    } catch { alert('Your profile did not save. Check your connection and try again.'); }
    saveBtn.disabled = false; saveBtn.textContent = 'Save profile';
  });
})();
