// The notification settings page: this device's alert switch, quiet hours, and the two on-this-device options.
(() => {
  const N = window.SmithsNotify;
  const status = document.getElementById('push-status');
  if (!N) { status.textContent = 'The alert code did not load. Reload the page, or try again in a moment.'; return; }
  const msg = document.getElementById('push-msg');
  const onBtn = document.getElementById('push-on');
  const offBtn = document.getElementById('push-off');
  const testBtn = document.getElementById('push-test');
  const ios = document.getElementById('push-ios');
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
  };

  // The time zone goes along with the quiet hours, so "10 pm" means 10 pm where you are.
  const tz = document.getElementById('tz');
  try { const z = Intl.DateTimeFormat().resolvedOptions().timeZone; if (z) { tz.value = z; document.getElementById('tz-note').textContent = `Time zone: ${z}`; } } catch { /* keep what is saved */ }
  const quietOn = document.getElementById('quiet-on');
  quietOn.addEventListener('change', () => { document.getElementById('quiet-times').hidden = !quietOn.checked; });

  // Options that belong to this device only
  const sound = document.getElementById('pref-sound'); sound.checked = store.get('notifSound') !== '0';
  sound.addEventListener('change', () => store.set('notifSound', sound.checked ? '1' : '0'));
  const still = document.getElementById('pref-still'); still.checked = window.SmithsPrefs?.isPaused() || false;
  still.addEventListener('change', () => { window.SmithsPrefs?.setPause(still.checked); location.reload(); });

  const SAYS = {
    unsupported: 'This browser cannot receive alerts. Alerts still collect in the bell on the site.',
    'needs-home-screen': 'On an iPhone or iPad, alerts only work for the Home Screen app. Follow the steps below, then open this page from there.',
    denied: 'Alerts are blocked for this site in your browser settings. Allow notifications for this site there, then come back and reload this page.',
    off: 'Alerts are off on this device. Turn them on to get mentions, replies and new posts even when the site is closed.',
    on: 'Alerts are on for this device ✓',
  };
  async function refresh(note = '') {
    const st = await N.state();
    status.textContent = SAYS[st];
    ios.hidden = st !== 'needs-home-screen';
    onBtn.hidden = st !== 'off';
    offBtn.hidden = st !== 'on';
    testBtn.hidden = st !== 'on';
    document.querySelectorAll('.this-device').forEach((t) => { t.hidden = true; });
    const mine = store.get('pushDevice');
    if (st === 'on' && mine) { const li = document.querySelector(`[data-device="${mine}"] .this-device`); if (li) li.hidden = false; }
    msg.textContent = note;
  }
  const busy = async (btn, fn, done) => {
    btn.disabled = true; msg.textContent = '';
    try { await fn(); await refresh(done); } catch (e) {
      const m = e.message === 'denied' ? 'Alerts were blocked. You can allow them in your browser settings for this site.' : e.message === 'dismissed' ? 'You closed the permission question, so alerts were not turned on.' : e.message;
      await refresh(m);
    } finally { btn.disabled = false; }
  };
  onBtn.addEventListener('click', () => busy(onBtn, () => N.enable(), 'Alerts are on. Sending a test is a good idea.'));
  offBtn.addEventListener('click', () => busy(offBtn, () => N.disable(), 'Alerts are off on this device.'));
  testBtn.addEventListener('click', () => busy(testBtn, () => N.sendTest(), 'Test sent. It should pop up in a moment.'));
  refresh();
})();
