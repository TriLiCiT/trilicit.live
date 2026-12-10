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
  return n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}

document.querySelectorAll('form[data-upload]').forEach((form) => {
  const input = form.querySelector('input[type=file]');
  const picked = form.querySelector('.picked');
  const bar = form.querySelector('.up-progress');
  // Drag and drop files onto the form (carried over from the old trilicit.live upload page).
  ['dragenter', 'dragover'].forEach((ev) => form.addEventListener(ev, (e) => { e.preventDefault(); form.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach((ev) => form.addEventListener(ev, (e) => { e.preventDefault(); if (ev === 'drop' || !form.contains(e.relatedTarget)) form.classList.remove('dragover'); }));
  form.addEventListener('drop', (e) => {
    if (!input || !e.dataTransfer?.files.length) return;
    input.files = e.dataTransfer.files;
    input.dispatchEvent(new Event('change'));
  });
  input?.addEventListener('change', () => {
    picked.textContent = [...input.files].map((f) => `${f.name} (${size(f.size)})`).join(', ');
  });
  form.addEventListener('submit', (e) => {
    if (!input || !input.files.length) return; // plain post, no files
    // Catch password mistakes here, before a big file is sent
    if (privateBox?.checked) {
      const [a, b] = privateFields.querySelectorAll('input');
      if (a.value.length < 8) { e.preventDefault(); alert('A private file needs a password of at least 8 characters.'); return; }
      if (a.value !== b.value) { e.preventDefault(); alert('The two passwords do not match.'); return; }
    }
    e.preventDefault();
    const btn = form.querySelector('button.primary');
    btn.disabled = true;
    btn.textContent = 'Uploading…';
    bar.hidden = false;
    const xhr = new XMLHttpRequest();
    xhr.open('POST', form.action);
    xhr.setRequestHeader('X-CSRF', CSRF);
    xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) bar.value = (ev.loaded / ev.total) * 100; };
    xhr.onload = () => {
      if (xhr.status < 400) { location.href = xhr.responseURL || location.href; return; }
      alert(xhr.responseText || 'The upload failed.');
      btn.disabled = false; btn.textContent = 'Try again'; bar.hidden = true;
    };
    xhr.onerror = () => {
      alert('The upload failed. Check your connection and try again.');
      btn.disabled = false; btn.textContent = 'Try again'; bar.hidden = true;
    };
    xhr.send(new FormData(form));
  });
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
