// Small page helpers: show/hide forms, confirm deletes, local times, private-file fields, upload progress,
// and the unread chat dot / mention badge.
const CSRF = document.querySelector('meta[name=csrf]')?.content || '';
window.CSRF = CSRF;
window.ME = document.querySelector('meta[name=me]')?.content || '';

document.querySelectorAll('[data-toggle]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const el = document.querySelector(btn.dataset.toggle);
    el.hidden = !el.hidden;
    // Put the cursor in the first box you can type in (the hidden security field that starts most forms can't hold it).
    if (!el.hidden) (el.querySelector('[data-focus]') || el.querySelector('input:not([type=hidden]):not([type=file]):not([type=checkbox]),textarea'))?.focus();
  });
});

document.querySelectorAll('form[data-confirm]').forEach((f) => {
  f.addEventListener('submit', (e) => { if (!confirm(f.dataset.confirm)) e.preventDefault(); });
});

document.querySelectorAll('select[data-autosubmit]').forEach((s) => s.addEventListener('change', () => s.form.submit()));

// Some videos (often iPhone HEVC .mov files) cannot play in every browser. A thumbnail shows a 🎬 icon instead of a
// blank square, and the main player says how to get the file.
function videoCannotPlay(v) {
  if (v.dataset.broken) return;
  v.dataset.broken = '1';
  if (v.id === 'main-video') {
    const note = document.createElement('p');
    note.className = 'muted small';
    note.textContent = 'This browser cannot play this video. Download it to watch, or try it on a phone (iPhone videos play best in Safari).';
    v.after(note);
    return;
  }
  const box = document.createElement('span');
  box.className = 'vid-broken';
  box.innerHTML = '<span>🎬<small>Video</small></span>';
  v.replaceWith(box);
}
document.addEventListener('error', (e) => { if (e.target instanceof HTMLVideoElement) videoCannotPlay(e.target); }, true);
document.addEventListener('loadedmetadata', (e) => {
  const v = e.target;
  // Sound but no picture usually means the browser cannot decode the video track.
  if (v instanceof HTMLVideoElement && !v.videoWidth && !v.closest('.chat, .voice')) setTimeout(() => { if (!v.videoWidth) videoCannotPlay(v); }, 400);
}, true);
// Videos that already failed before this script ran.
document.querySelectorAll('video').forEach((v) => { if (v.error || (v.readyState >= 1 && !v.videoWidth && !v.closest('.chat, .voice'))) videoCannotPlay(v); });

// Times come from the server in UTC. Show them in the viewer's own time zone.
const TIME_FORMATS = {
  full: { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' },
  short: { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
  date: { year: 'numeric', month: 'long', day: 'numeric' },
};
document.querySelectorAll('time.ts[data-ts]').forEach((t) => {
  const ms = Number(t.dataset.ts);
  if (!ms) return;
  const d = new Date(ms);
  t.textContent = d.toLocaleString(undefined, TIME_FORMATS[t.dataset.fmt] || TIME_FORMATS.full);
  t.title = d.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' });
});

// "Private: needs a password" box on the upload form
const privateBox = document.getElementById('private-toggle');
const privateFields = document.getElementById('private-fields');
if (privateBox && privateFields) {
  const sync = () => { privateFields.hidden = !privateBox.checked; privateFields.querySelectorAll('input').forEach((i) => { i.required = privateBox.checked; }); };
  privateBox.addEventListener('change', sync);
  sync();
}

function size(n) {
  return n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const secs = (s) => (s < 60 ? `${Math.max(1, Math.round(s))} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

// Upload forms: pick files (as many times as you like), drop them, paste pictures, or pick a whole folder.
// Each file gets a little preview with an ✕. Big uploads on the files page go up in parts (data-batch), with
// a progress line, time left and a Cancel button.
document.querySelectorAll('form[data-upload]').forEach((form) => {
  const input = form.querySelector('input[type=file][name=files]');
  const dirInput = form.querySelector('input[data-dir-pick]');
  const picked = form.querySelector('.picked');
  const bar = form.querySelector('.up-progress');
  const status = form.querySelector('.up-status');
  const cancelBtn = form.querySelector('.up-cancel');
  const maxBytes = (Number(input?.dataset.maxMb) || 500) * 1048576;
  const batching = form.hasAttribute('data-batch');
  let queue = []; // { file, rel, url, meta }
  let xhr = null; let cancelled = false; let shrunk = false;
  // Remember the "make photos smaller" choice for next time.
  const shrinkBox = form.querySelector('[data-shrink]');
  if (shrinkBox) {
    try { shrinkBox.checked = localStorage.getItem('shrinkUploads') === '1'; } catch { /* private mode */ }
    shrinkBox.addEventListener('change', () => { try { localStorage.setItem('shrinkUploads', shrinkBox.checked ? '1' : '0'); } catch { /* private mode */ } });
  }

  const sync = () => {
    // Keep the real input in step, so the form still works the old way if anything below fails.
    try { const dt = new DataTransfer(); queue.forEach((q) => dt.items.add(q.file)); input.files = dt.files; } catch { /* old browser */ }
  };
  function render() {
    if (!picked) return;
    if (!queue.length) { picked.innerHTML = ''; return; }
    const total = queue.reduce((a, q) => a + q.file.size, 0);
    const tooBig = queue.filter((q) => q.file.size > maxBytes).length;
    picked.innerHTML = `<div class="pick-sum">${queue.length} file${queue.length === 1 ? '' : 's'} · ${size(total)}${tooBig ? ` · <span class="warn">${tooBig} too big (over ${size(maxBytes)})</span>` : ''} <button type="button" class="link small" data-clear>Clear all</button></div>
      <ul class="pick-list">${queue.map((q, i) => `<li class="${q.file.size > maxBytes ? 'too-big' : ''}">
        <span class="pick-thumb">${q.url && q.file.type.startsWith('image/') ? `<img src="${q.url}" alt="">` : q.url && q.file.type.startsWith('video/') ? `<video src="${q.url}#t=0.5" muted preload="metadata"></video>` : q.file.type.startsWith('audio/') ? '🎵' : '📄'}</span>
        <span class="pick-name" title="${esc(q.rel || q.file.name)}">${esc(q.rel || q.file.name)}<span class="muted"> ${size(q.file.size)}</span></span>
        <button type="button" class="pick-x" data-rm="${i}" aria-label="Remove ${esc(q.file.name)}">✕</button></li>`).join('')}</ul>`;
  }
  function add(files, fromDir = false) {
    for (const file of files) {
      if (queue.some((q) => q.file.name === file.name && q.file.size === file.size && q.file.lastModified === file.lastModified && (q.rel || '') === (fromDir ? file.webkitRelativePath : ''))) continue;
      const showable = /^(image|video)\//.test(file.type) && queue.length < 200;
      queue.push({ file, rel: fromDir ? file.webkitRelativePath || '' : '', url: showable ? URL.createObjectURL(file) : '' });
    }
    sync(); render();
  }
  picked?.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-rm]');
    if (rm) { const [q] = queue.splice(Number(rm.dataset.rm), 1); if (q?.url) URL.revokeObjectURL(q.url); sync(); render(); }
    if (e.target.closest('[data-clear]')) { queue.forEach((q) => q.url && URL.revokeObjectURL(q.url)); queue = []; sync(); render(); }
  });

  // Drag and drop files onto the form (carried over from the old trilicit.live upload page).
  ['dragenter', 'dragover'].forEach((ev) => form.addEventListener(ev, (e) => { e.preventDefault(); form.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach((ev) => form.addEventListener(ev, (e) => { e.preventDefault(); if (ev === 'drop' || !form.contains(e.relatedTarget)) form.classList.remove('dragover'); }));
  form.addEventListener('drop', (e) => { if (input && e.dataTransfer?.files.length) add(e.dataTransfer.files); });
  input?.addEventListener('change', () => { const fresh = [...input.files].filter((f) => !queue.some((q) => q.file === f)); add(fresh); });
  dirInput?.addEventListener('change', () => { add(dirInput.files, true); dirInput.value = ''; });
  // Paste a screenshot or copied picture straight into the form (while it is open).
  document.addEventListener('paste', (e) => {
    if (form.hidden || !input || !e.clipboardData?.files.length) return;
    if (e.target.closest?.('form') && e.target.closest('form') !== form) return;
    const files = [...e.clipboardData.files].map((f, i) => (f.name && f.name !== 'image.png' ? f : new File([f], `pasted-${new Date().toISOString().replace(/[:.]/g, '-')}-${i + 1}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`, { type: f.type })));
    add(files);
    e.preventDefault();
  });

  const done = (btn, label) => { btn.disabled = false; btn.textContent = label; bar.hidden = true; if (cancelBtn) cancelBtn.hidden = true; };
  cancelBtn?.addEventListener('click', () => { cancelled = true; xhr?.abort(); });

  form.addEventListener('submit', (e) => {
    if (!input || !queue.length) return; // plain post, no files
    // Catch password mistakes here, before a big file is sent
    if (privateBox?.checked) {
      const [a, b] = privateFields.querySelectorAll('input');
      if (a.value.length < 8) { e.preventDefault(); alert('A private file needs a password of at least 8 characters.'); return; }
      if (a.value !== b.value) { e.preventDefault(); alert('The two passwords do not match.'); return; }
    }
    e.preventDefault();
    const big = queue.filter((q) => q.file.size > maxBytes);
    if (big.length) { alert(`${big.length === 1 ? `"${big[0].file.name}" is` : `${big.length} files are`} bigger than the ${size(maxBytes)} limit. Remove ${big.length === 1 ? 'it' : 'them'} (✕) and try again.`); return; }
    if (!batching && queue.length > 30) { alert('You can attach up to 30 files here. For more, use Photo/Vid & Files.'); return; }

    // Parts of at most 30 files and about 1 GB each (one big file is a part by itself).
    const parts = [];
    if (batching) {
      let cur = []; let bytes = 0;
      for (const q of queue) {
        if (cur.length && (cur.length >= 30 || bytes + q.file.size > 1073741824)) { parts.push(cur); cur = []; bytes = 0; }
        cur.push(q); bytes += q.file.size;
      }
      if (cur.length) parts.push(cur);
    } else parts.push(queue.slice());

    const btn = form.querySelector('button.primary');
    btn.disabled = true; btn.textContent = 'Uploading…';
    const shrinkBox = form.querySelector('[data-shrink]');
    if (shrinkBox?.checked && !shrunk) {
      btn.textContent = 'Making photos smaller…';
      const again = () => { shrunk = true; sync(); render(); btn.disabled = false; form.requestSubmit(btn); };
      shrinkAll(queue, status).then(again, again);
      return;
    }
    shrunk = false;
    bar.hidden = false; bar.value = 0;
    if (cancelBtn) cancelBtn.hidden = false;
    if (status) status.hidden = false;
    cancelled = false;
    const totalBytes = queue.reduce((a, q) => a + q.file.size, 0);
    const totalFiles = queue.length;
    const started = Date.now();
    let sentBefore = 0; let filesBefore = 0; let publicBefore = 0; let folderId = '';
    const isPrivate = !!privateBox?.checked && form.contains(privateBox);

    const sendPart = (n) => {
      const part = parts[n];
      const fd = new FormData(form);
      fd.delete('files');
      if (folderId) { fd.set('folder_id', folderId); fd.delete('new_folder'); }
      if (batching) {
        if (n < parts.length - 1) fd.set('batch', 'more');
        fd.set('earlier_public', String(publicBefore));
      }
      if (part.some((q) => q.rel)) fd.set('relpaths', JSON.stringify(part.map((q) => q.rel || q.file.name)));
      if (part.some((q) => q.meta)) fd.set('clientmeta', JSON.stringify(part.map((q) => q.meta || null)));
      part.forEach((q) => fd.append('files', q.file, q.file.name));
      xhr = new XMLHttpRequest();
      xhr.open('POST', form.action);
      xhr.setRequestHeader('X-CSRF', CSRF);
      xhr.upload.onprogress = (ev) => {
        if (!ev.lengthComputable) return;
        const partBytes = part.reduce((a, q) => a + q.file.size, 0);
        const sent = sentBefore + Math.min(partBytes, ev.loaded * (partBytes / ev.total));
        bar.value = (sent / totalBytes) * 100;
        const rate = sent / Math.max(1, (Date.now() - started) / 1000);
        if (status) status.textContent = `${parts.length > 1 ? `Part ${n + 1} of ${parts.length} · ` : ''}${Math.floor(bar.value)}% · ${size(sent)} of ${size(totalBytes)}${rate > 0 && sent < totalBytes ? ` · about ${secs((totalBytes - sent) / rate)} left` : ''}`;
      };
      xhr.onload = () => {
        if (xhr.status >= 400) {
          const left = totalFiles - filesBefore;
          alert(`${xhr.responseText || 'The upload failed.'}${filesBefore ? `\n\n${filesBefore} file${filesBefore === 1 ? ' was' : 's were'} uploaded; the other ${left} ${left === 1 ? 'is' : 'are'} still here to try again.` : ''}`);
          done(btn, 'Try again');
          if (status) status.textContent = '';
          return;
        }
        // Done with this part: take its files off the list so a retry only sends what is left.
        sentBefore += part.reduce((a, q) => a + q.file.size, 0);
        filesBefore += part.length;
        if (!isPrivate) publicBefore += part.length;
        part.forEach((q) => { const i = queue.indexOf(q); if (i >= 0) queue.splice(i, 1); if (q.url) URL.revokeObjectURL(q.url); });
        sync(); render();
        const m = /[?&]folder=(\d+)/.exec(xhr.responseURL || '');
        if (m) folderId = m[1];
        if (n + 1 < parts.length) { sendPart(n + 1); return; }
        if (status) status.textContent = 'Done!';
        location.href = xhr.responseURL || location.href;
      };
      xhr.onerror = () => { alert('The upload failed. Check your connection and try again.'); done(btn, 'Try again'); };
      xhr.onabort = () => {
        done(btn, 'Upload');
        if (status) status.textContent = cancelled ? `Cancelled.${filesBefore ? ` ${filesBefore} file${filesBefore === 1 ? ' was' : 's were'} already uploaded.` : ''}` : '';
      };
      xhr.send(fd);
    };
    sendPart(0);
  });
});

// Makes big photos (JPEG, PNG, WebP; not animations) at most 2560 px before they are sent. The date and place inside
// the photo would be lost when it is redrawn, so they are read first and sent along (the site still removes the place
// unless it was asked to keep it for the map).
const MAX_PX = 2560;
async function shrinkAll(queue, status) {
  const { readPhotoInfo } = await import('/static/js/exif.js');
  const todo = queue.filter((q) => /^image\/(jpeg|png|webp)$/.test(q.file.type) && !q.shrunk);
  let n = 0;
  for (const q of todo) {
    n++;
    if (status) { status.hidden = false; status.textContent = `Making photos smaller: ${n} of ${todo.length}…`; }
    try {
      const bmp = await createImageBitmap(q.file, { imageOrientation: 'from-image' });
      const scale = Math.min(1, MAX_PX / Math.max(bmp.width, bmp.height));
      if (scale >= 1 && q.file.size < 2.5 * 1048576) { bmp.close?.(); q.shrunk = true; continue; }
      const info = q.file.type === 'image/jpeg' ? readPhotoInfo(new Uint8Array(await q.file.slice(0, 256 * 1024).arrayBuffer())) : {};
      const c = document.createElement('canvas');
      c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
      const g = c.getContext('2d');
      if (q.file.type !== 'image/png') { g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); }
      g.drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
      const keepPng = q.file.type === 'image/png' && q.file.size < 3 * 1048576;
      const blob = await new Promise((ok) => c.toBlob(ok, keepPng ? 'image/png' : 'image/jpeg', 0.88));
      if (!blob || blob.size >= q.file.size) { q.shrunk = true; continue; }
      const name = keepPng ? q.file.name : q.file.name.replace(/\.[^.]+$/, '') + '.jpg';
      q.file = new File([blob], name, { type: blob.type, lastModified: q.file.lastModified });
      q.meta = { taken: info.taken || '', offset: info.offset || '', lat: info.lat ?? null, lng: info.lng ?? null };
      q.shrunk = true;
    } catch { q.shrunk = true; /* leave this one as it is */ }
  }
}

// Reaction buttons (photos, files and forum posts): toggle without reloading. "☺＋" shows the rest.
document.addEventListener('click', (e) => {
  const more = e.target.closest('[data-react-more]');
  if (more) { const pick = more.parentElement.querySelector('.react-pick'); pick.hidden = !pick.hidden; }
});
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-react]');
  if (!form) return;
  e.preventDefault();
  const emoji = e.submitter?.value;
  if (!emoji) return;
  try {
    const r = await fetch(form.action, { method: 'POST', headers: { 'X-CSRF': CSRF, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ emoji }) });
    if (!r.ok) throw new Error();
    const { reactions } = await r.json();
    const keep = form.querySelector('input[name=_csrf]')?.outerHTML || '';
    const given = reactions.filter((x) => x.n); const rest = reactions.filter((x) => !x.n);
    const btn = (x) => `<button class="react-btn${x.mine ? ' on' : ''}" name="emoji" value="${esc(x.emoji)}" title="${esc(x.who || 'React')}" aria-pressed="${x.mine}">${esc(x.emoji)}${x.n ? ` <span>${x.n}</span>` : ''}</button>`;
    form.innerHTML = `${keep}${given.map(btn).join('')}${rest.length ? `<span class="react-more"><button type="button" class="react-btn add" data-react-more aria-label="Add a reaction" title="Add a reaction">☺＋</button><span class="react-pick" hidden>${rest.map(btn).join('')}</span></span>` : ''}`;
  } catch {
    const h = document.createElement('input'); h.type = 'hidden'; h.name = 'emoji'; h.value = emoji; form.appendChild(h); form.submit();
  }
});

// Asks the site what is new every few seconds: a red dot on "Chat" for messages you have not seen, a count for
// messages that mention you, and the bell. notify.js listens for the answer ("smiths:status") to pop up alerts.
const dot = document.getElementById('chat-dot');
const badge = document.getElementById('mention-badge');
async function checkStatus() {
  try {
    const r = await fetch(document.hidden ? '/api/status' : '/api/status?f=1', { cache: 'no-store' });
    if (!r.ok) return;
    const st = await r.json();
    document.dispatchEvent(new CustomEvent('smiths:status', { detail: st }));
    if (!dot || location.pathname === '/chat') return;
    if (badge) { badge.hidden = !st.mentions; badge.textContent = st.mentions > 9 ? '9+' : String(st.mentions); }
    dot.hidden = st.mentions > 0 || !(st.latestChat > Number(localStorage.getItem('chatSeen') || 0));
  } catch { /* offline: try again next time */ }
}
checkStatus();
(function loop() { setTimeout(() => { checkStatus(); loop(); }, document.hidden ? 30000 : 10000); })();
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkStatus(); });

// Copy buttons on the Members page.
document.querySelectorAll('[data-copy]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const input = document.querySelector(btn.dataset.copy);
    input.select();
    try { await navigator.clipboard.writeText(input.value); } catch { document.execCommand('copy'); }
    btn.textContent = 'Copied ✓';
  });
});

// ---------- picking several things at once (Photo/Vid & Files and forum boards) ----------
// A page has one form.bulk-bar; checkboxes anywhere on the page join it with form="<its id>". "☑ Select" (or
// ticking any box) turns on select mode: the bar shows, and tapping a tile or row ticks it instead of opening it.
document.querySelectorAll('form.bulk-bar').forEach((bulk) => {
  const NOUN = { ids: ['file', 'files'], fids: ['folder', 'folders'], tids: ['thread', 'threads'] };
  const boxes = () => [...document.querySelectorAll(`input[form="${bulk.id}"][type=checkbox]`)];
  const picked = () => boxes().filter((b) => b.checked);
  let selecting = false;
  let last = null;
  function refresh() {
    const sel = picked();
    const counts = {};
    sel.forEach((b) => { counts[b.name] = (counts[b.name] || 0) + 1; });
    const parts = Object.entries(counts).map(([k, n]) => `${n} ${(NOUN[k] || ['item', 'items'])[n === 1 ? 0 : 1]}`);
    bulk.querySelector('.bulk-count').textContent = parts.length ? `${parts.join(' and ')} selected` : 'Nothing selected yet';
    const notMine = sel.filter((b) => b.dataset.mine !== '1').length;
    const hint = bulk.querySelector('.bulk-mine');
    if (hint) {
      hint.hidden = !notMine;
      hint.textContent = !notMine ? '' : bulk.id === 'thread-bulk'
        ? `${notMine} of these ${notMine === 1 ? 'was' : 'were'} started by someone else: only they (or an admin) can delete ${notMine === 1 ? 'it' : 'them'}.`
        : `${notMine} of these ${notMine === 1 ? 'was' : 'were'} uploaded by someone else: you can star and download ${notMine === 1 ? 'it' : 'them'}, but only the uploader (or the admin) can move, re-caption or delete ${notMine === 1 ? 'it' : 'them'}.`;
    }
    bulk.querySelectorAll('button[name=action], [data-bulk-zip]').forEach((b) => { b.disabled = !sel.length; });
    document.querySelectorAll('[data-sel-item]').forEach((el) => { const cb = el.querySelector(`input[form="${bulk.id}"]`); el.classList.toggle('is-picked', !!cb?.checked); });
    const all = document.querySelector('[data-select-all]');
    if (all) { const bs = boxes().filter((b) => b.name === 'ids'); all.checked = bs.length > 0 && bs.every((b) => b.checked); }
  }
  function setMode(on) {
    selecting = on;
    document.body.classList.toggle('selecting', on);
    bulk.hidden = !on;
    document.querySelectorAll('[data-select-mode]').forEach((b) => b.setAttribute('aria-pressed', String(on)));
    if (!on) { boxes().forEach((b) => { b.checked = false; }); last = null; }
    refresh();
  }
  // Ticks (or unticks) one box; with Shift, everything between it and the last one ticked too.
  function pick(cb, on, shift) {
    if (shift && last && last !== cb) {
      const list = boxes(); const a = list.indexOf(last); const z = list.indexOf(cb);
      list.slice(Math.min(a, z), Math.max(a, z) + 1).forEach((x) => { x.checked = on; });
    } else cb.checked = on;
    last = cb;
    if (!selecting) setMode(true);
    refresh();
  }
  document.querySelectorAll('[data-select-mode]').forEach((b) => b.addEventListener('click', () => setMode(!selecting)));
  boxes().forEach((b) => b.addEventListener('click', (e) => pick(b, b.checked, e.shiftKey)));
  document.addEventListener('click', (e) => {
    if (!selecting) return;
    const item = e.target.closest('[data-sel-item]');
    if (!item || e.target.closest('input, label.sel-box, .new-tag')) return;
    const cb = item.querySelector(`input[form="${bulk.id}"]`);
    if (!cb) return;
    e.preventDefault();
    pick(cb, !cb.checked, e.shiftKey);
  }, true);
  document.querySelector('[data-select-all]')?.addEventListener('change', (e) => {
    if (!selecting) setMode(true);
    boxes().filter((b) => b.name === 'ids').forEach((b) => { b.checked = e.target.checked; });
    refresh();
  });
  bulk.querySelector('[data-select-all-btn]')?.addEventListener('click', () => { boxes().forEach((b) => { b.checked = true; }); refresh(); });
  bulk.querySelector('[data-select-none]')?.addEventListener('click', () => { boxes().forEach((b) => { b.checked = false; }); refresh(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && selecting && !document.querySelector('.slideshow')) setMode(false); });

  bulk.addEventListener('submit', (e) => {
    const btn = e.submitter;
    const sel = picked();
    if (!sel.length) { e.preventDefault(); return; }
    if (btn?.value === 'delete') {
      const mine = sel.filter((b) => b.dataset.mine === '1');
      if (!mine.length) { e.preventDefault(); alert(`None of the selected ${bulk.id === 'thread-bulk' ? 'threads are yours' : 'files are yours'}, so they cannot be deleted.`); return; }
      const n = (k) => mine.filter((b) => b.name === k).length;
      const what = [
        n('ids') && `${n('ids')} file${n('ids') === 1 ? '' : 's'}`,
        n('fids') && `${n('fids')} folder${n('fids') === 1 ? '' : 's'} (what is inside a folder is kept and moves up a level)`,
        n('tids') && `${n('tids')} thread${n('tids') === 1 ? '' : 's'} with all ${n('tids') === 1 ? 'its' : 'their'} replies`,
      ].filter(Boolean).join(' and ');
      const priv = mine.filter((b) => b.dataset.private === '1').length;
      if (!confirm(`Delete ${what} for everyone?${priv ? ' Private files cannot be recovered.' : ''} This cannot be undone.`)) e.preventDefault();
    }
    const cap = bulk.querySelector('.bulk-caption');
    if (btn?.value === 'caption' && cap && !cap.value.trim() && !confirm('Remove the caption from the selected files?')) e.preventDefault();
  });
  // Zip download of what is picked (private files are left out by the site).
  bulk.querySelectorAll('[data-bulk-zip]').forEach((btn) => btn.addEventListener('click', () => {
    const p = new URLSearchParams();
    picked().forEach((b) => p.append(b.name, b.value));
    if (!p.toString()) return;
    if (btn.dataset.bulkZip) p.set('size', btn.dataset.bulkZip);
    if (picked().some((b) => b.dataset.private === '1')) alert('Private (🔒) files are left out of zip downloads.');
    location.href = `/media/zip?${p}`;
  }));
  // Collage: the picked photos (2 to 9) go to the collage maker (editor.js).
  bulk.querySelector('[data-collage]')?.addEventListener('click', async () => {
    const photos = picked().filter((b) => b.name === 'ids').map((b) => b.closest('[data-sel-item]')?.querySelector('.tile[data-kind=photo]')).filter(Boolean)
      .map((t) => ({ src: t.dataset.slide, cap: t.dataset.cap || '' }));
    if (photos.length < 2 || photos.length > 9) { alert(`Pick 2 to 9 photos for a collage (you have ${photos.length} photo${photos.length === 1 ? '' : 's'} picked).`); return; }
    await window.loadEditor();
    window.collageMaker({ photos, folderId: new URLSearchParams(location.search).get('folder') || '', albumId: bulk.querySelector('[name=album_id]')?.value || '' });
  });
  // "Album cover" needs exactly one photo.
  bulk.addEventListener('submit', (e) => { if (e.submitter?.hasAttribute('data-one') && picked().length !== 1) { e.preventDefault(); alert('Pick just one photo for the cover.'); } }, true);
  refresh();
});

// Share: the phone's share sheet where there is one, otherwise copy the link.
document.querySelectorAll('[data-share]').forEach((b) => b.addEventListener('click', async () => {
  const url = new URL(b.dataset.share, location.origin).href;
  const label = b.textContent;
  if (navigator.share) { try { await navigator.share({ title: b.dataset.shareTitle || document.title, url }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  try { await navigator.clipboard.writeText(url); b.textContent = 'Link copied ✓'; } catch { prompt('Copy this link:', url); }
  setTimeout(() => { b.textContent = label; }, 2500);
}));
