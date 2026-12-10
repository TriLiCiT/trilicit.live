// Small page helpers: show/hide forms, confirm deletes, upload progress, unread chat dot.
const CSRF = document.querySelector('meta[name=csrf]')?.content || '';
window.CSRF = CSRF;
window.ME = document.querySelector('meta[name=me]')?.content || '';

document.querySelectorAll('[data-toggle]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const el = document.querySelector(btn.dataset.toggle);
    el.hidden = !el.hidden;
    if (!el.hidden) el.querySelector('input,textarea')?.focus();
  });
});

document.querySelectorAll('form[data-confirm]').forEach((f) => {
  f.addEventListener('submit', (e) => { if (!confirm(f.dataset.confirm)) e.preventDefault(); });
});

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

// Red dot on "Chat" when there are messages you have not seen.
const dot = document.getElementById('chat-dot');
async function checkChat() {
  if (!dot || location.pathname === '/chat') return;
  try {
    const r = await fetch('/api/status');
    if (!r.ok) return;
    const { latestChat } = await r.json();
    dot.hidden = !(latestChat > Number(localStorage.getItem('chatSeen') || 0));
  } catch {}
}
checkChat();
setInterval(checkChat, 20000);

// Copy buttons on the Members page.
document.querySelectorAll('[data-copy]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const input = document.querySelector(btn.dataset.copy);
    input.select();
    try { await navigator.clipboard.writeText(input.value); } catch { document.execCommand('copy'); }
    btn.textContent = 'Copied ✓';
  });
});
