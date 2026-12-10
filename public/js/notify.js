// Alerts in the browser: the bell count, pop-up alerts, the phone/browser alert switch, and the Ping buttons.
// Text from other people is only ever put on the page with textContent.
(() => {
  const CSRF = document.querySelector('meta[name=csrf]')?.content || '';
  const JSON_HEADERS = { 'Content-Type': 'application/json', 'X-CSRF': CSRF };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };
  const onChat = location.pathname === '/chat';

  // ----- push support -----
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  const b64ToBytes = (s) => {
    const pad = '='.repeat((4 - (s.length % 4)) % 4);
    const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  };
  const sameBytes = (a, b) => a && b && a.byteLength === b.byteLength && new Uint8Array(a).every((v, i) => v === new Uint8Array(b)[i]);
  const register = () => navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(() => navigator.serviceWorker.ready);

  async function currentSub() {
    if (!supported) return null;
    const reg = await register();
    return reg.pushManager.getSubscription();
  }
  async function enable() {
    if (!supported) throw new Error('unsupported');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error(perm === 'denied' ? 'denied' : 'dismissed');
    const reg = await register();
    const { key } = await (await fetch('/api/push/key')).json();
    let sub = await reg.pushManager.getSubscription();
    // A subscription made with different site keys can no longer be used, so it is replaced.
    if (sub && !sameBytes(sub.options?.applicationServerKey, b64ToBytes(key).buffer)) { await sub.unsubscribe(); sub = null; }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
    const r = await fetch('/api/push/subscribe', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(sub.toJSON()) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'The site could not save this device.');
    store.set('pushOn', '1'); store.set('pushDevice', String(j.id || '')); store.set('pushSyncedAt', String(Date.now()));
    return sub;
  }
  async function disable() {
    const sub = await currentSub();
    if (sub) {
      await fetch('/api/push/unsubscribe', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
    store.del('pushOn'); store.del('pushDevice');
  }
  async function sendTest() {
    const sub = await currentSub();
    const r = await fetch('/api/push/test', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ endpoint: sub?.endpoint || '' }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'The test alert did not arrive.');
    return j;
  }
  // What this device can do right now: unsupported | needs-home-screen | denied | off | on
  async function state() {
    if (isIOS && !standalone) return 'needs-home-screen';
    if (!supported) return 'unsupported';
    if (Notification.permission === 'denied') return 'denied';
    if (Notification.permission !== 'granted') return 'off';
    try { return (await currentSub()) ? 'on' : 'off'; } catch { return 'off'; }
  }
  window.SmithsNotify = { supported, isIOS, standalone, state, enable, disable, sendTest, currentSub };

  // If this device had alerts on, quietly make sure the site still knows about it (twice a day at most).
  if (supported && Notification.permission === 'granted' && store.get('pushOn') === '1' && Date.now() - Number(store.get('pushSyncedAt') || 0) > 12 * 3600 * 1000) {
    enable().catch(() => {});
  }

  // ----- the bell, the tab title and the app icon badge -----
  const bellCount = document.getElementById('bell-count');
  const baseTitle = document.title.replace(/^\(\d+\+?\)\s*/, '');
  function showUnread(n) {
    if (bellCount) { bellCount.hidden = !n; bellCount.textContent = n > 9 ? '9+' : String(n || ''); }
    if (!onChat) document.title = n ? `(${n > 9 ? '9+' : n}) ${baseTitle}` : baseTitle;
    try { if (navigator.setAppBadge) { if (n) navigator.setAppBadge(n); else navigator.clearAppBadge(); } } catch { /* not supported here */ }
  }

  // ----- pop-up alerts -----
  let toasts = null; let audio = null;
  const ICON = { mention: '📣', reply: '↩️', poll: '📊', forum: '🗂️', files: '🖼️', chat: '💬' };
  function beep() {
    if (store.get('notifSound') === '0') return;
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === 'suspended') audio.resume();
      const o = audio.createOscillator(); const g = audio.createGain();
      o.type = 'sine'; o.frequency.setValueAtTime(880, audio.currentTime); o.frequency.exponentialRampToValueAtTime(1320, audio.currentTime + 0.12);
      g.gain.setValueAtTime(0.0001, audio.currentTime); g.gain.exponentialRampToValueAtTime(0.08, audio.currentTime + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.25);
      o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.27);
    } catch { /* no sound: fine */ }
  }
  function toast(n) {
    if (!toasts) { toasts = el('div', 'toasts'); toasts.setAttribute('role', 'status'); toasts.setAttribute('aria-live', 'polite'); document.body.append(toasts); }
    const t = el('a', 'toast'); t.href = `/notifications/${n.id}/open`;
    t.append(el('span', 'ico', ICON[n.type] || '🔔'));
    const txt = el('span', 'grow'); txt.append(el('b', '', n.title)); if (n.body) txt.append(el('span', 'muted', n.body));
    t.append(txt);
    const x = el('button', 'link', '✕'); x.type = 'button'; x.setAttribute('aria-label', 'Dismiss');
    x.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); t.remove(); });
    t.append(x);
    while (toasts.children.length >= 3) toasts.firstChild.remove();
    toasts.append(t);
    setTimeout(() => t.remove(), 9000);
  }

  let since = 0; // server time of the last alert check (kept per tab)
  try { since = Number(sessionStorage.getItem('notifSince') || 0); } catch { /* ignore */ }
  const saveSince = () => { try { sessionStorage.setItem('notifSince', String(since)); } catch { /* ignore */ } };
  let fetching = false;
  async function fetchNew() {
    if (fetching) return; fetching = true;
    try {
      const r = await fetch(`/api/notifications?since=${since}`, { cache: 'no-store' });
      if (!r.ok) return;
      const j = await r.json();
      since = j.now; saveSince();
      showUnread(j.unread);
      const fresh = j.items.filter((n) => !(onChat && /^\/chat(\?|$)/.test(n.url)));
      fresh.slice(0, 3).reverse().forEach(toast);
      if (fresh.length && !document.hidden) beep();
    } catch { /* offline */ } finally { fetching = false; }
  }

  // app.js asks the server for status every few seconds and hands the answer to us.
  document.addEventListener('smiths:status', (e) => {
    const s = e.detail?.notif; if (!s) return;
    showUnread(s.unread);
    if (!since) { since = e.detail.now; saveSince(); return; } // first look: nothing to pop up
    if (s.latest > since && !document.hidden) fetchNew();
  });

  // ----- the "turn on alerts" nudge -----
  async function nudge() {
    if (!supported && !(isIOS && !standalone)) return;
    const st = await state();
    if (st === 'on' || st === 'denied' || st === 'unsupported') return;
    if (Date.now() - Number(store.get('alertNudgeAt') || 0) < 14 * 86400 * 1000) return;
    const page = document.getElementById('alert-prompt');
    const text = st === 'needs-home-screen'
      ? 'To get alerts on an iPhone or iPad, add this site to your Home Screen first. Here is how.'
      : 'Turn on alerts to hear about mentions, replies and new posts, even when the site is closed.';
    if (page) { // the Notifications page has its own box
      page.hidden = false;
      page.querySelector('#alert-prompt-text').textContent = text;
      const btn = page.querySelector('#alert-prompt-on');
      if (st === 'needs-home-screen') { btn.textContent = 'Show me how'; btn.addEventListener('click', () => { location.href = '/notifications/settings'; }); }
      else btn.addEventListener('click', async () => { try { await enable(); page.hidden = true; } catch (err) { page.querySelector('#alert-prompt-text').textContent = err.message === 'denied' ? 'Alerts are blocked for this site in your browser settings.' : 'Alerts were not turned on.'; } });
      return;
    }
    if (location.pathname !== '/') return; // the banner only shows on the home page
    const main = document.querySelector('main.wrap'); if (!main) return;
    const bar = el('div', 'card nudge');
    bar.append(el('span', 'grow', text));
    const go = el('a', 'btn small primary', st === 'needs-home-screen' ? 'Show me how' : 'Set up alerts'); go.href = '/notifications/settings';
    const later = el('button', 'link', 'Not now'); later.type = 'button';
    later.addEventListener('click', () => { store.set('alertNudgeAt', String(Date.now())); bar.remove(); });
    bar.append(go, later);
    main.prepend(bar);
  }
  nudge();

  // ----- Ping buttons on the Family pages -----
  async function ping(id, note) {
    const r = await fetch(`/api/ping/${id}`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ note: note || '' }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'The ping did not go through.');
    return j;
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ping]'); if (!b) return;
    e.preventDefault();
    const note = document.getElementById('ping-note');
    b.disabled = true;
    try { await ping(b.dataset.ping); b.textContent = 'Pinged ✓'; if (note) note.textContent = `${b.dataset.name} got your ping.`; setTimeout(() => { b.textContent = '👋 Ping'; b.disabled = false; }, 6000); }
    catch (err) { if (note) note.textContent = err.message; else alert(err.message); b.disabled = false; }
  });
  document.addEventListener('submit', async (e) => {
    const f = e.target.closest('form[data-ping-form]'); if (!f) return;
    e.preventDefault();
    const out = f.querySelector('.ping-result'); const btn = f.querySelector('button');
    btn.disabled = true; out.textContent = '';
    try { await ping(f.dataset.pingForm, f.elements.note.value); f.elements.note.value = ''; out.textContent = `${f.dataset.name} got your ping.`; }
    catch (err) { out.textContent = err.message; }
    setTimeout(() => { btn.disabled = false; }, 3000);
  });
})();
