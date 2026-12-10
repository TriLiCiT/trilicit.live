// Live chat: asks the server for new messages every 2 seconds.
window.ME = document.querySelector('meta[name=me]')?.content || '';
window.CSRF = document.querySelector('meta[name=csrf]')?.content || '';
const box = document.getElementById('messages');
const form = document.getElementById('chat-form');
const input = document.getElementById('chat-input');
const online = document.getElementById('online');
let lastId = 0;
let first = true;
let lastDay = '';

function hue(name) { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
function initials(name) { return name.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase(); }

function linkify(el, text) {
  const re = /https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g;
  let i = 0; let m;
  while ((m = re.exec(text))) {
    el.append(text.slice(i, m.index));
    const a = document.createElement('a');
    a.href = m[0]; a.textContent = m[0]; a.target = '_blank'; a.rel = 'noopener noreferrer';
    el.append(a);
    i = m.index + m[0].length;
  }
  el.append(text.slice(i));
}

function render(m) {
  const d = new Date(m.created_at);
  const day = d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  if (day !== lastDay) {
    lastDay = day;
    const sep = document.createElement('div');
    sep.className = 'day'; sep.textContent = day;
    box.append(sep);
  }
  const mine = String(m.user_id) === window.ME;
  const canDel = mine || box.dataset.admin === '1';
  const row = document.createElement('div');
  row.className = `msg${mine ? ' mine' : ''}`;
  row.dataset.id = m.id;
  const av = document.createElement('span');
  av.className = 'avatar sm'; av.style.setProperty('--h', hue(m.author)); av.textContent = initials(m.author); av.title = m.author;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = `${mine ? 'You' : m.author} · ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  const text = document.createElement('div');
  linkify(text, m.body);
  bubble.append(meta, text);
  if (canDel) {
    const del = document.createElement('button');
    del.className = 'link danger del'; del.textContent = 'Delete'; del.type = 'button';
    del.onclick = async () => {
      if (!confirm(mine ? 'Delete this message?' : `Delete this message from ${m.author}?`)) return;
      const r = await fetch(`/api/chat/${m.id}/delete`, { method: 'POST', headers: { 'X-CSRF': window.CSRF } });
      if (r.ok) row.remove();
    };
    bubble.append(del);
  }
  row.append(av, bubble);
  box.append(row);
}

async function poll() {
  try {
    const r = await fetch(`/api/chat?after=${lastId}`);
    if (r.status === 401) { location.href = '/login'; return; }
    const data = await r.json();
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    if (first) { box.textContent = ''; if (!data.messages.length) box.innerHTML = '<p class="muted center empty">No messages yet. Say hi!</p>'; }
    if (data.messages.length) box.querySelector('.empty')?.remove();
    for (const m of data.messages) { render(m); lastId = Math.max(lastId, m.id); }
    if (first || nearBottom) box.scrollTop = box.scrollHeight;
    first = false;
    localStorage.setItem('chatSeen', String(lastId));
    const myName = document.querySelector('.me-name')?.textContent;
    const others = data.online.filter((n) => n !== myName);
    online.textContent = others.length ? `Online: ${others.join(', ')}` : 'Nobody else is online';
  } catch {}
}

async function send() {
  const body = input.value.trim();
  if (!body) return;
  input.value = '';
  input.style.height = '';
  const r = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF': window.CSRF },
    body: JSON.stringify({ body }),
  });
  if (!r.ok) { input.value = body; alert('Message not sent. Please try again.'); }
  poll();
}

form.addEventListener('submit', (e) => { e.preventDefault(); send(); });
input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
input.addEventListener('input', () => { input.style.height = ''; input.style.height = `${Math.min(input.scrollHeight, 160)}px`; });

poll();
setInterval(poll, 2000);
