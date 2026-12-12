// Small touches on every page:
//  - a flash and a ripple from the spot you clicked or tapped, on buttons, menu items and chips;
//  - the header's "More" and your-picture menus close when you tap elsewhere, press Escape, or open the other one.
(() => {
  const FX = [
    'button:not(:disabled)', '.btn', '.tool', '.chip', '.nav a', '.nav-more > summary', '.me-menu > summary', '.menu a',
    '.media-nav a', '.tabs a', '.react-btn', '.thread-chip', '.in-link', '.write-here', '.sheet-item', 'summary.btn',
    '.bell', '.folder-card', '.album-card', '.watch-card', '.story-person', '.swatch',
  ].join(',');

  function flash(t, x, y) {
    if (!t || !t.isConnected) return;
    const r = t.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const cs = getComputedStyle(t);
    if (cs.display === 'contents') return;
    if (cs.position === 'static') t.style.position = 'relative';
    const ripple = document.createElement('span');
    ripple.className = 'fx-ripple';
    ripple.setAttribute('aria-hidden', 'true');
    const px = (x == null ? r.left + r.width / 2 : x) - r.left;
    const py = (y == null ? r.top + r.height / 2 : y) - r.top;
    // big enough to cover the whole button from wherever it started
    const reach = Math.hypot(Math.max(px, r.width - px), Math.max(py, r.height - py));
    ripple.style.setProperty('--x', `${px}px`);
    ripple.style.setProperty('--y', `${py}px`);
    ripple.style.setProperty('--s', String(Math.max(2, (reach * 2) / 10)));
    t.append(ripple);
    setTimeout(() => ripple.remove(), 700);
    t.classList.remove('fx-press');
    void t.offsetWidth; // restart the flash if it is tapped again quickly
    t.classList.add('fx-press');
    clearTimeout(t._fxTimer);
    t._fxTimer = setTimeout(() => t.classList.remove('fx-press'), 480);
  }

  // Mouse: flash straight away. Touch: wait a moment, so scrolling past a button doesn't light it up.
  let touchTimer = 0; let touchStart = null; let lastType = 'mouse';
  document.addEventListener('pointerdown', (e) => {
    lastType = e.pointerType;
    const t = e.target.closest?.(FX);
    if (!t) return;
    if (e.pointerType === 'mouse') { if (e.button === 0) flash(t, e.clientX, e.clientY); return; }
    clearTimeout(touchTimer);
    touchStart = { x: e.clientX, y: e.clientY };
    touchTimer = setTimeout(() => { touchStart = null; flash(t, e.clientX, e.clientY); }, 70);
  }, { passive: true, capture: true });
  const cancel = () => { clearTimeout(touchTimer); touchStart = null; };
  document.addEventListener('pointercancel', cancel, { passive: true, capture: true });
  document.addEventListener('pointermove', (e) => { if (touchStart && Math.hypot(e.clientX - touchStart.x, e.clientY - touchStart.y) > 10) cancel(); }, { passive: true, capture: true });
  // A very quick tap can finish before the wait is over: flash on release instead.
  document.addEventListener('pointerup', (e) => {
    if (!touchStart || e.pointerType === 'mouse') return;
    cancel();
    flash(e.target.closest?.(FX), e.clientX, e.clientY);
  }, { passive: true, capture: true });
  // Keyboard (Enter or Space on a focused button) arrives as a click with no pointer.
  document.addEventListener('click', (e) => { if (e.detail === 0 && lastType !== 'touch') flash(e.target.closest?.(FX)); }, true);

  // Header menus.
  const menus = () => document.querySelectorAll('details.nav-more[open], details.me-menu[open]');
  document.addEventListener('click', (e) => {
    for (const d of menus()) if (!d.contains(e.target)) d.open = false;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    for (const d of menus()) { d.open = false; d.querySelector('summary')?.focus(); }
  });
  document.querySelectorAll('details.nav-more, details.me-menu').forEach((d) => d.addEventListener('toggle', () => {
    if (d.open) for (const o of menus()) if (o !== d) o.open = false;
  }));
})();
