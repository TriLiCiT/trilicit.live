// The Texts pages: pick up the visitor's time zone, count characters, and show only the parts of the form that apply.
(() => {
  let zone = '';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* keep the default */ }
  document.querySelectorAll('input.js-tz').forEach((i) => { if (zone && !i.value) i.value = zone; });
  document.querySelectorAll('select[data-tz-auto]').forEach((sel) => {
    if (!zone) return;
    if (![...sel.options].some((o) => o.value === zone)) sel.add(new Option(zone.replace(/_/g, ' '), zone), 0);
    sel.value = zone;
  });
  const $ = (id) => document.getElementById(id);

  const quietOn = $('sms-quiet-on');
  if (quietOn) quietOn.addEventListener('change', () => { $('sms-quiet-times').hidden = !quietOn.checked; });

  const form = $('sms-form');
  if (!form) return;

  // How many text messages this will be: 160 characters each, or 70 once there is an emoji (same rule as the server).
  const GSM = new Set([...`@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà`]);
  const EXT = new Set([...'^{}\\[~]|€']);
  function parts(text) {
    let units = 0; let gsm = true;
    for (const ch of text) { if (GSM.has(ch)) units += 1; else if (EXT.has(ch)) units += 2; else { gsm = false; break; } }
    if (gsm) return { unicode: false, n: units <= 160 ? 1 : Math.ceil(units / 153) };
    const u = text.length;
    return { unicode: true, n: u <= 70 ? 1 : Math.ceil(u / 67) };
  }
  const ta = $('sms-text'); const out = $('sms-count');
  function count() {
    const max = Number(ta.dataset.max) || 300; const prefix = Number(ta.dataset.prefix) || 0;
    const t = ta.value.replace(/\r\n?/g, '\n').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, '...').replace(/[–—]/g, '-');
    const p = parts(' '.repeat(prefix) + t);
    const over = t.trim().length > max;
    out.textContent = `${t.trim().length} of ${max} characters · each person gets ${p.n} text${p.n === 1 ? '' : 's'}${p.unicode ? ' (emoji or special letters make each part shorter)' : ''}${over ? ' · too long' : ''}`;
    out.style.color = over ? 'var(--danger)' : '';
  }
  ta.addEventListener('input', count); count();

  const val = (n) => form.querySelector(`input[name=${n}]:checked`)?.value;
  function sync() {
    const aud = val('aud');
    $('aud-group').hidden = aud !== 'group'; $('aud-people').hidden = aud !== 'people'; $('aud-me').hidden = aud === 'people';
    const w = val('when') || 'later';
    $('when-later').hidden = w === 'now';
    const rep = $('sms-repeat').value;
    $('rep-weekly').hidden = rep !== 'weekly'; $('rep-ends').hidden = rep === 'once';
    const sub = $('sms-submit');
    if (!sub.dataset.edit) sub.textContent = w === 'now' ? 'Send now' : 'Schedule it';
  }
  form.addEventListener('change', sync); sync();
})();
